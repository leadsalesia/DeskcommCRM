import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import { fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

import { configGastoSoDaAgencia, type ConfigGastoSoDaAgencia } from "./config";

export type LeituraDoGasto =
  | { ok: true; config: ConfigGastoSoDaAgencia; settings: Record<string, unknown> }
  | { ok: false; mensagem: string };

export async function lerConfigDoGasto(admin: SupabaseClient, orgId: string): Promise<LeituraDoGasto> {
  const { data, error } = await admin.from("organizations").select("settings").eq("id", orgId).maybeSingle();
  if (error) return { ok: false, mensagem: error.message };
  const settings = (data as { settings?: Record<string, unknown> | null } | null)?.settings ?? {};
  return { ok: true, config: configGastoSoDaAgencia(settings), settings };
}

/**
 * A chave está ligada nesta empresa? Leitura que falha responde `true`: a dúvida
 * custa um teste negado por um instante; errar para o outro lado gasta o crédito
 * que a chave existe para guardar. O atendimento não passa por aqui.
 */
export async function gastoSoDaAgenciaLigado(orgId: string): Promise<boolean> {
  try {
    const lido = await lerConfigDoGasto(createAdminClient(), orgId);
    if (lido.ok) return lido.config.ligado;
    logger.warn("ia.gasto_so_da_agencia_ilegivel", { organization_id: orgId, erro: lido.mensagem });
  } catch (e) {
    logger.warn("ia.gasto_so_da_agencia_ilegivel", {
      organization_id: orgId,
      erro: e instanceof Error ? e.message : String(e),
    });
  }
  return true;
}

/**
 * A guarda das rotas que gastam IA sem cliente do outro lado. Chame DEPOIS da
 * autenticação e ANTES de qualquer chamada ao modelo.
 *
 * `adminDaInstalacao` sai de `podeGastarForaDoAtendimento(user)` na sessão; quem
 * entra por chave de API nunca é administrador da instalação.
 */
export async function recusaDeGastoForaDoAtendimento(p: {
  organizationId: string;
  adminDaInstalacao: boolean;
  /** Quem pediu, para a auditoria: a pessoa ou a chave de API. */
  actorUserId?: string | null;
  actorApiTokenId?: string | null;
  requestId: string;
  t: (texto: string) => string;
}): Promise<Response | null> {
  if (p.adminDaInstalacao) return null;
  if (!(await gastoSoDaAgenciaLigado(p.organizationId))) return null;
  void audit({
    action: "authz.denied",
    actorUserId: p.actorUserId ?? null,
    actorApiTokenId: p.actorApiTokenId ?? null,
    organizationId: p.organizationId,
    resourceType: "ia_fora_do_atendimento",
    requestId: p.requestId,
    metadata: { reason: "gasto_de_ia_so_da_agencia" },
  });
  return fail(
    "forbidden",
    p.t(
      "Nesta empresa, testes e consultas de IA fora do atendimento são feitos por quem administra a instalação. O atendimento aos clientes segue normal.",
    ),
    403,
    { requestId: p.requestId },
  );
}
