import "server-only";

/**
 * PC-107 — o que "Confirmar" e "Desfazer" têm em comum: a pessoa da sessão só
 * toca no pedido DELA, na organização da sessão, e a troca de estado é
 * compare-and-set: dois toques no botão fazem uma vez só.
 */
import { randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { fail } from "@/lib/api/wrappers";
import { assistenteLigado } from "@/lib/assistente/servidor";
import { requireRole } from "@/lib/auth/require-role";
import { roleAtLeast } from "@/lib/auth/types";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export interface Entrada {
  admin: SupabaseClient;
  id: string;
  requestId: string;
  quem: { orgId: string; userId: string; ehAdmin: boolean; requestId: string; t: (s: string) => string };
}

export async function entrar(params: Promise<{ id: string }>): Promise<Entrada | Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "assistente_interno" });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);
  const id = z.string().uuid().safeParse((await params).id);
  if (!id.success) return fail("not_found", t("Pedido não encontrado."), 404, { requestId });
  const admin = createAdminClient();
  if (!(await assistenteLigado(admin, authz.org.orgId))) {
    return fail("forbidden", t("O assistente não está ligado neste escritório."), 403, { requestId });
  }
  return {
    admin,
    id: id.data,
    requestId,
    quem: { orgId: authz.org.orgId, userId: authz.user.id, ehAdmin: roleAtLeast(authz.org.role, "admin"), requestId, t },
  };
}

/** Leva o pedido de um estado a outro; `null` = não estava mais nele (ou não é desta pessoa). */
export async function trocarEstado<T>(
  e: Entrada,
  de: string,
  para: Record<string, unknown> & { status: string },
  colunas: string,
  desde?: string,
): Promise<T | null> {
  let q = e.admin
    .from("assistente_pedidos")
    .update(para)
    .eq("organization_id", e.quem.orgId)
    .eq("user_id", e.quem.userId)
    .eq("id", e.id)
    .eq("status", de);
  if (desde) q = q.gte("created_at", desde);
  const { data, error } = await q.select(colunas).maybeSingle();
  if (error) throw new Error(`assistente: estado não gravado (${error.code})`);
  return (data as T | null) ?? null;
}
