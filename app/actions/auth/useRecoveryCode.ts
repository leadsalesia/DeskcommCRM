"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { safeNext } from "@/lib/auth/safe-next";
import { z } from "zod";

import { ipDoCliente, ipDoClienteParaInet } from "@/lib/http/ip-do-cliente";
import { createAdminClient } from "@/lib/supabase/admin";
import { audit, isServiceRoleConfigured } from "@/lib/audit";
import { hashRecoveryCode } from "@/lib/auth/recovery-codes";
import { authRateLimited, AUTH_LIMITS } from "@/lib/auth/rate-limit";

export type UseRecoveryCodeResult =
  | { ok: false; error: "invalid_or_used" }
  | { ok: false; error: "rate_limited" }
  | { ok: false; error: "service_unavailable" };

/** 10 mil contas: teto de segurança da varredura, não limite do produto. */
const MAX_PAGES = 50;
const PER_PAGE = 200;

const inputSchema = z.object({
  email: z.string().email(),
  code: z.string().regex(/^[A-Z0-9]{8}$/, "Código inválido"),
});

/**
 * Burns a recovery code: marks it used, deletes ALL TOTP factors of the user
 * (so they can re-enroll on next login), then redirects to /login. Generic
 * errors are returned for any failure — never leak whether email exists.
 *
 * Security:
 *  - 200ms artificial delay on miss (timing leak protection).
 *  - hashRecoveryCode = sha256 no literal hex do bytea, igual ao que o cadastro grava.
 *  - Audit emits with masked code (`AB****YZ`).
 */
export async function useRecoveryCode(
  rawInput: { email: string; code: string },
  next?: string,
): Promise<UseRecoveryCodeResult | void> {
  const hdrs = await headers();
  const requestId = hdrs.get("x-request-id");
  const ip = ipDoCliente(hdrs);
  const userAgent = hdrs.get("user-agent") ?? null;

  const parsed = inputSchema.safeParse({
    email: rawInput.email?.trim().toLowerCase(),
    code: rawInput.code?.trim().toUpperCase(),
  });
  if (!parsed.success) {
    await delay(200);
    return { ok: false, error: "invalid_or_used" };
  }

  if (!isServiceRoleConfigured()) {
    console.warn(
      "[useRecoveryCode] SUPABASE_SERVICE_ROLE_KEY not configured — recovery flow unavailable",
    );
    return { ok: false, error: "service_unavailable" };
  }

  const admin = createAdminClient();
  const { email, code } = parsed.data;

  // Mesmo teto exista ou não a conta: a resposta não revela se o e-mail existe.
  if (await authRateLimited("recovery_code", email, AUTH_LIMITS.recovery_code)) {
    return { ok: false, error: "rate_limited" };
  }

  // 1) Resolve user by email via admin API. Generic error if missing. `listUsers` não
  // filtra por e-mail, então percorre as páginas até achar.
  let targetUser: { id: string } | null = null;
  for (let page = 1; page <= MAX_PAGES && !targetUser; page++) {
    const { data: list, error: listErr } = await admin.auth.admin.listUsers({ page, perPage: PER_PAGE });
    // Página VAZIA encerra, nunca página curta: o servidor de login pode devolver
    // menos que o pedido por página, e parar ali perderia as contas seguintes.
    if (listErr || list.users.length === 0) break;
    targetUser = list.users.find((u) => u.email?.toLowerCase() === email) ?? null;
  }
  if (!targetUser) {
    await delay(200);
    return { ok: false, error: "invalid_or_used" };
  }

  // 2) Find an unused recovery code matching the sha256 hash.
  const codeHash = hashRecoveryCode(code);
  const { data: row, error: rowErr } = await admin
    .from("user_recovery_codes")
    .select("id, used_at")
    .eq("user_id", targetUser.id)
    .eq("code_hash", codeHash)
    .is("used_at", null)
    .limit(1)
    .maybeSingle();

  if (rowErr || !row) {
    await delay(200);
    return { ok: false, error: "invalid_or_used" };
  }

  // 3) Burn it. O `used_at is null` vai também no UPDATE: duas tentativas ao mesmo
  // tempo com o mesmo código leem a linha livre, e só uma pode queimá-la.
  const { data: queimado, error: updErr } = await admin
    .from("user_recovery_codes")
    .update({ used_at: new Date().toISOString(), used_ip: ipDoClienteParaInet(hdrs) })
    .eq("id", row.id)
    .is("used_at", null)
    .select("id");
  if (updErr || !queimado?.length) {
    return { ok: false, error: "invalid_or_used" };
  }

  // 4) Delete ALL factors for the user so they re-enroll on next login.
  // A API de admin devolve `{ error }`, não lança: sem olhar esse campo, a pessoa
  // perdia um código e caía no login ainda travada pelo fator que ficou.
  const falha = await apagarFatores(admin, targetUser.id);
  if (falha) {
    console.error("[useRecoveryCode] failed to delete factors:", falha);
    await admin
      .from("user_recovery_codes")
      .update({ used_at: null, used_ip: null })
      .eq("id", row.id);
    return { ok: false, error: "service_unavailable" };
  }

  // 5) Audit (masked).
  await audit({
    action: "auth.recovery_code_used",
    actorUserId: targetUser.id,
    metadata: {
      masked_code: `${code.slice(0, 2)}****${code.slice(-2)}`,
      next: next ?? null,
    },
    requestId,
    ip,
    userAgent,
  });

  // 6) Redirect to /login fresh — user logs in normally and re-enrolls MFA.
  const params = new URLSearchParams({ recovery_used: "1" });
  // Sanitiza aqui também: este `next` volta para /login e de lá alimenta o
  // redirect de signInWithPassword — carregar destino externo por este caminho
  // daria na mesma coisa, só com um salto a mais.
  const destino = safeNext(next, "");
  if (destino) params.set("next", destino);
  redirect(`/login?${params.toString()}`);
}

/** Devolve a mensagem da falha, ou `null` quando nenhum fator sobrou. */
async function apagarFatores(
  admin: ReturnType<typeof createAdminClient>,
  userId: string,
): Promise<string | null> {
  try {
    const { data, error } = await admin.auth.admin.mfa.listFactors({ userId });
    if (error) return error.message;
    for (const f of data?.factors ?? []) {
      const r = await admin.auth.admin.mfa.deleteFactor({ userId, id: f.id });
      if (r.error) return r.error.message;
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "unknown";
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
