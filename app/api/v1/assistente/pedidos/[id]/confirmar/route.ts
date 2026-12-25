/**
 * POST /api/v1/assistente/pedidos/[id]/confirmar — a pessoa leu a prévia e
 * confirmou: faz a mudança, com a sessão e o papel dela (PC-107).
 *
 * A prévia vale 24 h. Só quem pediu confirma, e uma vez só. Pedido sob medida
 * vai para a lista de quem administra a instalação.
 */
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import type { AcaoPronta } from "@/lib/assistente/acoes";
import { VALIDADE_DO_PEDIDO_H } from "@/lib/assistente/config";
import { COLUNAS_DO_PEDIDO } from "@/lib/assistente/servidor";
import { audit } from "@/lib/audit";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { logger } from "@/lib/logger";

import { executar, type Resultado } from "../../../_executar";
import { entrar, trocarEstado, type Entrada } from "../_comum";

export const dynamic = "force-dynamic";

const auditar = (e: Entrada, tipo: string, deuCerto: boolean) =>
  audit({
    action: "assistente.pedido_confirmado",
    actorUserId: e.quem.userId,
    organizationId: e.quem.orgId,
    resourceType: "assistente_pedido",
    resourceId: e.id,
    requestId: e.requestId,
    metadata: { tipo, deu_certo: deuCerto },
  });

export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;
  const e = await entrar(ctx.params);
  if (e instanceof Response) return e;
  const { t } = e.quem;

  const desde = new Date(Date.now() - VALIDADE_DO_PEDIDO_H * 3_600_000).toISOString();
  const pego = await trocarEstado<{ acao: AcaoPronta }>(
    e,
    "proposto",
    { status: "executando", confirmado_em: new Date().toISOString() },
    "acao",
    desde,
  );
  if (!pego) {
    return fail("conflict", t("Este pedido já foi respondido ou venceu. Peça de novo."), 409, { requestId: e.requestId });
  }

  // O pedido ao time vale desde já: o e-mail é só o aviso, e a lista em
  // Administração › Pedidos não pode depender dele.
  if (pego.acao.tipo === "chamar_o_time") {
    const enviado = await trocarEstado(e, "executando", { status: "enviado", erro: null }, COLUNAS_DO_PEDIDO);
    await executar(e.admin, pego.acao, e.quem).catch((erro: unknown) =>
      logger.error("assistente.aviso_do_pedido_falhou", { pedido_id: e.id, erro: erro instanceof Error ? erro.message : String(erro) }),
    );
    void auditar(e, "chamar_o_time", true);
    return ok({ pedido: enviado }, { requestId: e.requestId });
  }

  let r: Resultado;
  try {
    r = await executar(e.admin, pego.acao, e.quem);
  } catch (erro) {
    logger.error("assistente.execucao_falhou", { pedido_id: e.id, tipo: pego.acao.tipo, erro: erro instanceof Error ? erro.message : String(erro) });
    r = { ok: false, erro: t("Não consegui terminar. Confira na tela se algo mudou antes de tentar de novo.") };
  }
  const pedido = await trocarEstado(
    e,
    "executando",
    r.ok
      ? { status: "feito", desfazer: r.desfazer, erro: null }
      : { status: "falhou", erro: r.erro.slice(0, 500) },
    COLUNAS_DO_PEDIDO,
  );
  void auditar(e, pego.acao.tipo, r.ok);
  return ok({ pedido }, { requestId: e.requestId });
}
