/**
 * GET  /api/v1/agenda-dos-grupos/postagens — as postagens da organização
 *      (por padrão as programadas e as dos últimos 7 dias), mais recentes primeiro.
 * POST /api/v1/agenda-dos-grupos/postagens — programa uma postagem (texto ou
 *      enquete do cadastro) em um ou mais grupos, uma vez ou repetindo por semana.
 *
 * PC-092, fase 1. Gerente ou administrador. A organização vem da sessão, nunca
 * do corpo. Tudo ou nada: se UM horário ou UM grupo for recusado, nada é gravado
 * e a resposta diz por quê (a frase vai direto para quem agendou).
 *
 * Só sai em grupo LIGADO no número de QR escolhido (Conexões › Grupos), dentro
 * da janela e do ritmo da organização, até 60 dias à frente. A chave da agenda
 * precisa estar ligada.
 *
 * `marcar_todos: true` (PC-102) marca todo mundo do grupo naquela postagem; sem
 * o campo, ninguém é marcado. Vale para texto, imagem, vídeo e documento,
 * uma postagem de cada vez (com `repetir` é recusado). O "@all" entra sozinho no
 * fim do texto ou da legenda na hora do envio (PC-103); quem já escreveu não ganha outro.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { lerConfig as lerConfigDaAbordagem } from "@/lib/channels/abordagem-de-grupo/regras";
import {
  DIAS_A_FRENTE,
  estouroDoRitmo,
  fraseDoRitmo,
  FUSO_PADRAO,
  horariosDoPedido,
  lerConfig,
  MAX_POSTAGENS_POR_PEDIDO,
  numeroPostaNaAgenda,
  ehMidia,
  pedidoSchema,
  recusaDoHorario,
  STATUS,
} from "@/lib/channels/agenda-dos-grupos/regras";
import { BUCKET, caminhoDaOrganizacao } from "@/lib/channels/agenda-dos-grupos/midia";
import { lerEnquetes } from "@/lib/channels/atendimento-externo/enquete";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { fusoValido } from "@/lib/tempo/fusos";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RECURSO = "agenda_grupos_postagens";
const COLUNAS =
  "id, channel_session_id, group_chat_id, tipo, texto, enquete_codigo, midia_mime, nome_arquivo, legenda, marcar_todos, enviar_em, status, serie_id, erro, enviada_em, created_at";

const filtroSchema = z.object({
  status: z.enum(STATUS).optional(),
  desde: z.string().datetime({ offset: true }).optional(),
});

export async function GET(req: NextRequest): Promise<NextResponse> {
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;
  const q = filtroSchema.safeParse(Object.fromEntries(req.nextUrl.searchParams));
  if (!q.success) return fail("validation_failed", "Filtro inválido.", 400, { requestId });
  const desde = q.data.desde ?? new Date(Date.now() - 7 * 86_400_000).toISOString();
  let consulta = createAdminClient()
    .from(RECURSO)
    .select(COLUNAS)
    .eq("organization_id", authz.org.orgId)
    .gte("enviar_em", desde)
    .order("enviar_em", { ascending: true })
    .limit(500);
  if (q.data.status) consulta = consulta.eq("status", q.data.status);
  const { data, error } = await consulta;
  if (error) return fail("internal_error", "Não foi possível ler a agenda.", 500, { requestId });
  return ok({ postagens: data ?? [] }, { requestId });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;

  const corpo = pedidoSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    const frase = corpo.error.issues[0]?.message ?? "Pedido inválido.";
    return fail("validation_failed", frase, 400, { requestId, details: corpo.error.flatten() });
  }
  const p = corpo.data;
  const org = authz.org.orgId;
  const admin = createAdminClient();
  const agora = new Date();

  const [{ data: linhaConfig }, { data: organizacao }, { data: sessao }] = await Promise.all([
    admin.from("agenda_grupos_config").select("*").eq("organization_id", org).maybeSingle(),
    admin.from("organizations").select("timezone").eq("id", org).maybeSingle(),
    admin
      .from("channel_sessions")
      .select("id, provider")
      .eq("organization_id", org)
      .eq("id", p.channel_session_id)
      .is("archived_at", null)
      .maybeSingle(),
  ]);
  const config = lerConfig(linhaConfig);
  if (!config.ligada) {
    return fail("validation_failed", "A agenda dos grupos está desligada nesta empresa.", 400, { requestId });
  }
  if (!sessao || !numeroPostaNaAgenda((sessao as { provider: string }).provider)) {
    return fail("validation_failed", "Escolha um número conectado por QR desta empresa.", 400, { requestId });
  }
  const fusoDaOrg = (organizacao as { timezone: string | null } | null)?.timezone ?? "";
  const fuso = fusoDaOrg && fusoValido(fusoDaOrg) ? fusoDaOrg : FUSO_PADRAO;

  // Os grupos: os pedidos + (se marcado) os da abordagem; todos LIGADOS neste número.
  let grupos = [...p.grupos];
  if (p.todos_da_abordagem) {
    const { data: abordagem } = await admin.from("abordagem_grupo_config").select("*").eq("organization_id", org).maybeSingle();
    grupos.push(...lerConfigDaAbordagem(abordagem).grupos);
  }
  grupos = [...new Set(grupos)];
  if (grupos.length === 0) return fail("validation_failed", "Nenhum grupo escolhido.", 400, { requestId });
  const { data: ligados } = await admin
    .from("channel_session_groups")
    .select("group_chat_id")
    .eq("organization_id", org)
    .eq("channel_session_id", p.channel_session_id)
    .eq("enabled", true)
    .in("group_chat_id", grupos);
  const ligadosSet = new Set(((ligados ?? []) as Array<{ group_chat_id: string }>).map((g) => g.group_chat_id));
  const foraDoNumero = grupos.filter((g) => !ligadosSet.has(g));
  if (foraDoNumero.length > 0) {
    return fail(
      "validation_failed",
      `${foraDoNumero.length} grupo(s) não estão ligados neste número (Conexões › Grupos).`,
      400,
      { requestId, details: { grupos: foraDoNumero } },
    );
  }

  // A enquete precisa estar cadastrada e ativa.
  if (p.tipo === "enquete") {
    const enquete = (await lerEnquetes(admin, org)).find((e) => e.codigo === p.enquete_codigo && e.ativa);
    if (!enquete) return fail("validation_failed", "Enquete não cadastrada ou desativada.", 400, { requestId });
  }

  // A mídia precisa ser da pasta da agenda desta organização e existir.
  if (ehMidia(p.tipo)) {
    const caminho = p.midia_path!;
    if (!caminhoDaOrganizacao(caminho, org)) {
      return fail("validation_failed", "O arquivo não é desta organização. Suba por /api/v1/agenda-dos-grupos/midias.", 400, { requestId });
    }
    const pasta = caminho.slice(0, caminho.lastIndexOf("/"));
    const nome = caminho.slice(caminho.lastIndexOf("/") + 1);
    const { data: achados } = await admin.storage.from(BUCKET).list(pasta, { search: nome, limit: 1 });
    if (!achados?.some((a) => a.name === nome)) {
      return fail("validation_failed", "Arquivo não encontrado. Suba de novo.", 400, { requestId });
    }
  }

  // Os horários e as recusas.
  const horarios = horariosDoPedido(p, agora, fuso);
  if (horarios.length === 0) {
    return fail("validation_failed", `A repetição não gera nenhum horário nos próximos ${DIAS_A_FRENTE} dias.`, 400, { requestId });
  }
  if (horarios.length * grupos.length > MAX_POSTAGENS_POR_PEDIDO) {
    return fail("validation_failed", `Pedido grande demais (mais de ${MAX_POSTAGENS_POR_PEDIDO} postagens).`, 400, { requestId });
  }
  for (const h of horarios) {
    const recusa = recusaDoHorario(h, agora, fuso, config);
    if (recusa) return fail("validation_failed", `${recusa} (${h.toISOString()})`, 400, { requestId });
  }

  // O ritmo, grupo a grupo, contando o que já está programado ou saiu.
  const menor = new Date(Math.min(...horarios.map((h) => h.getTime())) - 8 * 86_400_000).toISOString();
  const maior = new Date(Math.max(...horarios.map((h) => h.getTime())) + 8 * 86_400_000).toISOString();
  const { data: existentes, error: erroExistentes } = await admin
    .from(RECURSO)
    .select("group_chat_id, enviar_em")
    .eq("organization_id", org)
    .in("group_chat_id", grupos)
    .in("status", ["agendada", "enviando", "enviada"])
    .gte("enviar_em", menor)
    .lte("enviar_em", maior);
  if (erroExistentes) return fail("internal_error", "Não foi possível conferir o ritmo.", 500, { requestId });
  const porGrupo = new Map<string, Date[]>();
  for (const e of (existentes ?? []) as Array<{ group_chat_id: string; enviar_em: string }>) {
    porGrupo.set(e.group_chat_id, [...(porGrupo.get(e.group_chat_id) ?? []), new Date(e.enviar_em)]);
  }
  for (const g of grupos) {
    const estouro = estouroDoRitmo(porGrupo.get(g) ?? [], horarios, fuso, config);
    if (estouro) {
      return fail(
        "validation_failed",
        `Passa do ritmo da empresa (${fraseDoRitmo(config)}) em ${estouro.toISOString()}.`,
        400,
        { requestId, details: { grupo: g } },
      );
    }
  }

  const serie = horarios.length > 1 || grupos.length > 1 ? randomUUID() : null;
  const linhas = grupos.flatMap((g) =>
    horarios.map((h) => ({
      organization_id: org,
      channel_session_id: p.channel_session_id,
      group_chat_id: g,
      tipo: p.tipo,
      texto: p.tipo === "texto" ? p.texto : null,
      enquete_codigo: p.tipo === "enquete" ? p.enquete_codigo : null,
      midia_path: ehMidia(p.tipo) ? p.midia_path : null,
      midia_mime: ehMidia(p.tipo) ? p.midia_mime : null,
      nome_arquivo: ehMidia(p.tipo) ? (p.nome_arquivo ?? null) : null,
      legenda: ehMidia(p.tipo) ? (p.legenda ?? null) : null,
      marcar_todos: p.marcar_todos,
      enviar_em: h.toISOString(),
      serie_id: serie,
      criado_por: authz.user.id,
    })),
  );
  const { data: criadas, error } = await admin.from(RECURSO).insert(linhas).select(COLUNAS);
  if (error) return fail("internal_error", "Não foi possível programar.", 500, { requestId });

  const primeiraId = (criadas?.[0] as { id?: string } | undefined)?.id ?? null;
  void audit({
    action: "grupo.agenda_programada",
    actorUserId: authz.user.id,
    organizationId: org,
    resourceType: RECURSO,
    resourceId: primeiraId,
    requestId,
    metadata: {
      tipo: p.tipo,
      postagens: linhas.length,
      grupos: grupos.length,
      serie_id: serie,
      ...(p.marcar_todos ? { marcar_todos: true } : {}),
    },
  });
  return ok({ serie_id: serie, postagens: criadas ?? [] }, { requestId });
}
