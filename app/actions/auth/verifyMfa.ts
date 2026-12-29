"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { safeNext } from "@/lib/auth/safe-next";

import { ipDoCliente } from "@/lib/http/ip-do-cliente";
import { createClient } from "@/lib/supabase/server";
import { audit } from "@/lib/audit";
import { esperaPorCodigosErrados, registrarCodigoErrado } from "@/lib/auth/rate-limit";

export type VerifyMfaResult =
  | { ok: false; error: "mfa_invalid" }
  | { ok: false; error: "mfa_locked"; retry_in_seconds: number };

/**
 * Verifies a TOTP code against the user's verified factor and (on success)
 * elevates the session to AAL2. Wrong codes are counted per user on the server
 * (`AUTH_LIMITS.mfa`); past the limit the user waits for the window to end.
 */
export async function verifyMfa(code: string, next?: string): Promise<VerifyMfaResult> {
  const supabase = await createClient();
  const hdrs = await headers();
  const requestId = hdrs.get("x-request-id");
  const ip = ipDoCliente(hdrs);
  const userAgent = hdrs.get("user-agent") ?? null;

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  // Sanity-check: must have a verified TOTP factor.
  const { data: factorsData } = await supabase.auth.mfa.listFactors();
  const totp = factorsData?.totp?.find((f) => f.status === "verified");
  if (!totp) redirect("/app");

  const espera = await esperaPorCodigosErrados(user.id);
  if (espera !== null) return { ok: false, error: "mfa_locked", retry_in_seconds: espera };

  if (!/^\d{6}$/.test(code)) {
    return { ok: false, error: "mfa_invalid" };
  }

  // Issue challenge + verify.
  const { data: challenge, error: challengeErr } = await supabase.auth.mfa.challenge({
    factorId: totp.id,
  });
  if (challengeErr || !challenge) {
    return { ok: false, error: "mfa_invalid" };
  }

  const { error: verifyErr } = await supabase.auth.mfa.verify({
    factorId: totp.id,
    challengeId: challenge.id,
    code,
  });

  if (verifyErr) {
    await registrarCodigoErrado(user.id);
    const retry = await esperaPorCodigosErrados(user.id);
    await audit({
      action: "auth.mfa_failed",
      actorUserId: user.id,
      metadata: { locked: retry !== null },
      requestId,
      ip,
      userAgent,
    });
    return retry === null
      ? { ok: false, error: "mfa_invalid" }
      : { ok: false, error: "mfa_locked", retry_in_seconds: retry };
  }

  await audit({
    action: "auth.mfa_success",
    actorUserId: user.id,
    metadata: {},
    requestId,
    ip,
    userAgent,
  });

  redirect(safeNext(next, "/app"));
}
