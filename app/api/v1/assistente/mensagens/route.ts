/**
 * GET  /api/v1/assistente/mensagens — a conversa da pessoa com o assistente do
 *      CRM, as prévias dela, o que já mudou e quantos pedidos restam no mês.
 * POST /api/v1/assistente/mensagens — a pessoa escreveu; a IA responde, pergunta
 *      ou mostra uma prévia. NADA muda no CRM aqui: quem muda é o "Confirmar"
 *      (`pedidos/[id]/confirmar`).
 *
 * PC-107. Atendente tira dúvida; gerente e administrador também pedem mudança. A
 * organização e a pessoa vêm da sessão. A trava de gasto fora do atendimento
 * (PC-104) não vale aqui: o assistente tem franquia própria, e quem o liga é quem
 * paga a IA. O texto entra no banco só quando a resposta existe, e some em 15 dias.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";
import { z } from "zod";

import {
  LlmBudgetExceededError,
  LlmProviderUnknownError,
} from "@/lib/agent-engine/edge/llm/run-model-call";
import { llmEdgeConfigFromEnv, LlmNotConfiguredError } from "@/lib/agent-engine/edge/llm/credentials";
import { checkRateLimit } from "@/lib/ai/dispatcher/rate-limit";
import { getSkillsPool } from "@/lib/ai/skills/db";
import { fail, ok } from "@/lib/api/wrappers";
import { buscarAjuda } from "@/lib/assistente/ajuda";
import { TURNOS_POR_DIA, TURNOS_POR_MINUTO } from "@/lib/assistente/config";
import { lerContexto } from "@/lib/assistente/contexto";
import { desenhar } from "@/lib/assistente/desenho";
import {
  assistenteLigado,
  buscarCards,
  COLUNAS_DO_PEDIDO,
  historicoParaOModelo,
  lerConversa,
  lerInicio,
  lerMeuDia,
  medir,
  soltarPresos,
  usoDoCiclo,
  type ConteudoDaMensagem,
  type PedidoGuardado,
} from "@/lib/assistente/servidor";
import { rodarTurno } from "@/lib/assistente/turno";
import { requireRole } from "@/lib/auth/require-role";
import { roleAtLeast } from "@/lib/auth/types";
import { env } from "@/lib/env";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { modulosLigados } from "@/lib/instalacao/modulos";
import { logger } from "@/lib/logger";
import { permitidos } from "@/lib/navigation/interface";
import { capacidadesDaOrganizacao } from "@/lib/organizacao/capacidades";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const RECURSO = "assistente_interno";
const corpoSchema = z.strictObject({
  texto: z.string().trim().min(1).max(1500),
  /** A prévia que esta mensagem substitui ("Mudar algo" ou "Usar a sugestão"). */
  no_lugar_de: z.string().uuid().optional(),
});

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("agent", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);
  const admin = createAdminClient();
  try {
    if (!(await assistenteLigado(admin, authz.org.orgId))) return ok({ ligado: false }, { requestId });
    await soltarPresos(admin, authz.org.orgId, authz.user.id, new Date(), t);
    const [conversa, uso, inicio] = await Promise.all([
      lerConversa(admin, authz.org.orgId, authz.user.id),
      usoDoCiclo(admin, authz.org.orgId),
      lerInicio(await createClient(), admin, authz.org.orgId),
    ]);
    return ok(
      { ligado: true, nome: authz.user.full_name, pode_mudar: roleAtLeast(authz.org.role, "manager"), uso, ...inicio, ...conversa },
      { requestId },
    );
  } catch (e) {
    logger.error("assistente.leitura_falhou", { organization_id: authz.org.orgId, erro: e instanceof Error ? e.message : String(e) });
    return fail("internal_error", t("Não consegui abrir o assistente agora. Tente de novo em um minuto."), 500, { requestId });
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;
  const requestId = randomUUID();
  const authz = await requireRole("agent", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;
  const t = (texto: string) => traduzir(texto, user.idioma);

  const corpo = corpoSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) return fail("validation_failed", t("Escreva o que você precisa, em até 1.500 letras."), 422, { requestId });

  const admin = createAdminClient();
  const orgId = org.orgId;
  try {
    if (!(await assistenteLigado(admin, orgId))) {
      return fail("forbidden", t("O assistente não está ligado neste escritório."), 403, { requestId });
    }
    const minuto = await checkRateLimit(`assistente:${user.id}`, TURNOS_POR_MINUTO, 60);
    if (!minuto.allowed) return fail("rate_limited", t("Muitas mensagens seguidas. Tente em um minuto."), 429, { requestId, headers: { "Retry-After": "60" } });
    const dia = await checkRateLimit(`assistente-org:${orgId}`, TURNOS_POR_DIA, 86_400);
    if (!dia.allowed) {
      return fail("rate_limited", t("O escritório chegou ao limite de mensagens do assistente por hoje. Amanhã ele volta."), 429, { requestId });
    }

    const agora = new Date();
    const podeMudar = roleAtLeast(org.role, "manager");
    const sessao = await createClient();
    const [uso, conversa, contexto, modulos, capacidades] = await Promise.all([
      usoDoCiclo(admin, orgId),
      lerConversa(admin, orgId, user.id, 12),
      lerContexto(admin, orgId),
      modulosLigados(admin),
      capacidadesDaOrganizacao(admin, orgId),
    ]);
    if (uso.parado) {
      return fail(
        "validation_failed",
        uso.parado === "duvidas"
          ? t("O assistente chegou ao limite deste mês. Ele volta no próximo ciclo. A IA que atende os clientes continua normal.")
          : t("O assistente não funciona com limite de gasto em dinheiro: o que ele gasta poderia parar a IA que atende os clientes. Fale com quem cuida do seu CRM."),
        422,
        { requestId },
      );
    }
    const telas = permitidos(false, org.role, modulos, capacidades);

    const { fim, tokens } = await rodarTurno({
      pool: getSkillsPool(),
      cfg: llmEdgeConfigFromEnv(env),
      orgId,
      quem: { id: user.id, nome: user.full_name },
      podeMudar,
      ehAdmin: roleAtLeast(org.role, "admin"),
      semPedidos: uso.acabou,
      contexto,
      leitura: {
        ajuda: (assunto) => buscarAjuda(assunto, telas),
        cards: (nome) => buscarCards(sessao, orgId, nome),
        meuDia: () => lerMeuDia(sessao, contexto, orgId, user.id, agora),
      },
      historico: historicoParaOModelo(conversa, agora),
      texto: corpo.data.texto,
      agora,
      t,
    });

    let pedido: PedidoGuardado | null = null;
    let conteudo: ConteudoDaMensagem;
    if (fim.tipo === "pedido") {
      const { acao, medido, recusa } = await medir(admin, orgId, fim.acao, contexto, agora, t);
      if (recusa) conteudo = { tipo: "resposta", texto: recusa, link: null };
      else {
        const { data, error } = await admin
          .from("assistente_pedidos")
          .insert({ organization_id: orgId, user_id: user.id, tipo: acao.tipo, acao, desenho: desenhar(acao, t, medido) })
          .select(COLUNAS_DO_PEDIDO)
          .single();
        if (error) throw new Error(`pedido não guardado (${error.code})`);
        pedido = data as unknown as PedidoGuardado;
        conteudo = { tipo: "pedido", sugestao: fim.sugestao };
      }
    } else if (fim.tipo === "resposta") {
      // Só link de tela que esta pessoa abre: a IA pode errar o caminho.
      const caminho = fim.link;
      conteudo = { ...fim, link: caminho && telas.some((d) => d.href === caminho) ? caminho : null };
    } else conteudo = fim;

    if (corpo.data.no_lugar_de) {
      await admin
        .from("assistente_pedidos")
        .update({ status: "trocado" })
        .eq("organization_id", orgId)
        .eq("user_id", user.id)
        .eq("id", corpo.data.no_lugar_de)
        .eq("status", "proposto");
    }
    const { data: gravadas, error } = await admin
      .from("assistente_mensagens")
      .insert([
        // Um milissegundo de diferença: é o que ordena a pergunta antes da resposta.
        { organization_id: orgId, user_id: user.id, papel: "pessoa", conteudo: { tipo: "pessoa", texto: corpo.data.texto }, tokens: 0, desconta: false, pedido_id: null, created_at: agora.toISOString() },
        { organization_id: orgId, user_id: user.id, papel: "assistente", conteudo, tokens, desconta: pedido !== null, pedido_id: pedido?.id ?? null, created_at: new Date(Math.max(Date.now(), agora.getTime() + 1)).toISOString() },
      ])
      .select("id, papel, conteudo, pedido_id, created_at");
    if (error) throw new Error(`conversa não guardada (${error.code})`);
    return ok({ mensagens: gravadas, pedido, uso: pedido ? await usoDoCiclo(admin, orgId) : uso }, { requestId });
  } catch (e) {
    if (e instanceof LlmBudgetExceededError) {
      return fail("validation_failed", t("Os tokens de IA deste mês acabaram. O assistente volta com a recarga ou no próximo ciclo."), 422, { requestId });
    }
    if (e instanceof LlmNotConfiguredError || e instanceof LlmProviderUnknownError) {
      return fail("validation_failed", t("O assistente ainda não está pronto neste escritório. Fale com quem cuida do seu CRM."), 422, { requestId });
    }
    logger.error("assistente.turno_falhou", { organization_id: orgId, erro: e instanceof Error ? e.message : String(e) });
    return fail("internal_error", t("Não consegui responder agora. Nada mudou no seu CRM. Tente de novo em um minuto."), 502, { requestId });
  }
}
