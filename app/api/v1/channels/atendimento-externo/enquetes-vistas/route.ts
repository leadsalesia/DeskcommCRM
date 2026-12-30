/**
 * GET /api/v1/channels/atendimento-externo/enquetes-vistas — as enquetes que o CRM
 *     leu nos grupos sem ninguém cadastrar (últimos 30 dias): pergunta, grupo,
 *     por opção se a IA chama, e quantas pessoas cada uma pôs na fila.
 * PATCH /api/v1/channels/atendimento-externo/enquetes-vistas — troca, por opção, se
 *     a IA chama. Opção que passa a chamar relê os votos já dados.
 *
 * PC-124. A tela vive no canal de atendimento externo (Conexões), junto da
 * abordagem de grupo; só admin, como o resto da conexão. Nada de pessoa aqui:
 * nem quem postou, nem quem votou.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import {
  autorVale,
  normalizarTexto,
  opcoesVistasSchema,
  TABELA_DAS_VISTAS,
  type AutorDaEnquete,
} from "@/lib/channels/abordagem-de-grupo/enquete-vista";
import { pedirRecuperacao } from "@/lib/channels/abordagem-de-grupo/pedido-de-releitura";
import { segueCadastro } from "@/lib/channels/abordagem-de-grupo/voto";
import { lerEnquetes } from "@/lib/channels/atendimento-externo/enquete";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RECURSO = "enquetes_vistas";
const DIAS_NA_TELA = 30;
const TETO = 30;

const corpoSchema = z.strictObject({ id: z.string().uuid(), opcoes: opcoesVistasSchema.min(1) });

interface Linha {
  id: string;
  group_chat_id: string;
  pergunta: string | null;
  opcoes: unknown;
  autor: AutorDaEnquete;
  vista_em: string;
}

export async function GET(): Promise<NextResponse> {
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;
  const org = authz.org.orgId;
  const admin = createAdminClient();
  try {
    const { data, error } = await admin
      .from(TABELA_DAS_VISTAS)
      .select("id, group_chat_id, pergunta, opcoes, autor, vista_em")
      .eq("organization_id", org)
      .gte("vista_em", new Date(Date.now() - DIAS_NA_TELA * 86_400_000).toISOString())
      .order("vista_em", { ascending: false })
      .limit(TETO);
    if (error) throw new Error("leitura");
    const linhas = (data ?? []) as Linha[];
    const [enquetes, nomes, chamadas] = await Promise.all([
      lerEnquetes(admin, org),
      nomesDosGrupos(admin, org, [...new Set(linhas.map((l) => l.group_chat_id))]),
      Promise.all(
        linhas.map(async (l) => {
          const { count } = await admin
            .from("abordagens_de_grupo")
            .select("id", { count: "exact", head: true })
            .eq("organization_id", org)
            .eq("enquete_vista_id", l.id);
          return count ?? 0;
        }),
      ),
    ]);
    return ok(
      {
        enquetes: linhas.map((l, i) => {
          const opcoes = opcoesVistasSchema.catch([]).parse(l.opcoes);
          return {
            id: l.id,
            grupo: nomes.get(l.group_chat_id) ?? null,
            pergunta: l.pergunta,
            opcoes,
            autor: l.autor,
            vale: autorVale(l.autor),
            segue_cadastro: segueCadastro(enquetes, opcoes.map((o) => o.valor), l.pergunta),
            vista_em: l.vista_em,
            pessoas_na_fila: chamadas[i] ?? 0,
          };
        }),
      },
      { requestId },
    );
  } catch {
    return fail("internal_error", "Não foi possível ler as enquetes dos grupos.", 500, { requestId });
  }
}

/** O nome do grupo como a conversa dele guarda; grupo que não está na Inbox fica sem nome. */
async function nomesDosGrupos(admin: ReturnType<typeof createAdminClient>, org: string, grupos: string[]): Promise<Map<string, string>> {
  const nomes = new Map<string, string>();
  if (grupos.length === 0) return nomes;
  const { data } = await admin
    .from("channel_session_groups")
    .select("group_chat_id, subject")
    .eq("organization_id", org)
    .in("group_chat_id", grupos);
  for (const g of (data ?? []) as Array<{ group_chat_id: string; subject: string | null }>) {
    if (g.subject) nomes.set(g.group_chat_id, g.subject);
  }
  return nomes;
}

export async function PATCH(req: NextRequest): Promise<NextResponse> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;

  const corpo = corpoSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_failed", "Escolha inválida.", 400, { requestId, details: corpo.error.flatten() });
  }
  const org = authz.org.orgId;
  const admin = createAdminClient();
  const { data, error } = await admin
    .from(TABELA_DAS_VISTAS)
    .select("id, opcoes")
    .eq("organization_id", org)
    .eq("id", corpo.data.id)
    .maybeSingle();
  if (error) return fail("internal_error", "Não foi possível ler a enquete.", 500, { requestId });
  if (!data) return fail("not_found", "Enquete não encontrada nesta empresa.", 404, { requestId });

  // Só a escolha muda: o texto das opções é o do WhatsApp, e opção que a tela não
  // conhecia (chegou num voto entre a leitura e o salvar) fica como está.
  const atuais = opcoesVistasSchema.catch([]).parse((data as { opcoes: unknown }).opcoes);
  const escolhas = new Map(corpo.data.opcoes.map((o) => [normalizarTexto(o.valor), o.chamar]));
  const opcoes = atuais.map((o) => ({ ...o, chamar: escolhas.get(normalizarTexto(o.valor)) ?? o.chamar }));
  const passouAChamar = opcoes.some((o, i) => o.chamar && !atuais[i]!.chamar);
  const { error: erroGravar } = await admin
    .from(TABELA_DAS_VISTAS)
    .update({ opcoes })
    .eq("organization_id", org)
    .eq("id", corpo.data.id);
  if (erroGravar) return fail("internal_error", "Não foi possível salvar a escolha.", 500, { requestId });
  const relerVotos = passouAChamar ? await pedirRecuperacao(admin, org, new Date()) : false;

  void audit({
    action: "channel.enquete_vista_ajustada",
    actorUserId: authz.user.id,
    organizationId: org,
    resourceType: RECURSO,
    resourceId: corpo.data.id,
    requestId,
    // Só a forma: o texto da enquete é do escritório e fica na tabela.
    metadata: { opcoes: opcoes.length, chamam: opcoes.filter((o) => o.chamar).length, reler_votos: relerVotos },
  });
  return ok({ salvo: true, reler_votos: relerVotos }, { requestId });
}
