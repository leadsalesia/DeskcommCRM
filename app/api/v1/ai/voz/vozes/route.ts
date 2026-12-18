/**
 * PC-084 — GET /api/v1/ai/voz/vozes: as vozes da conta da ElevenLabs da
 * organização, para escolher na tela. Só o administrador da instalação (a
 * chamada usa a chave da organização).
 */
import { randomUUID } from "node:crypto";

import { ehAdminDaInstalacao } from "@/lib/ai/ajustes-pela-conversa/permissao";
import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { createAdminClient } from "@/lib/supabase/admin";
import { listarVozes } from "@/lib/voz/elevenlabs";
import { chaveDaOrganizacao } from "@/lib/voz/servidor";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: "ai_audio_pronto_settings", allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);
  if (!ehAdminDaInstalacao(authz.user)) {
    return fail("forbidden", t("Só o administrador da instalação configura o áudio pronto."), 403, { requestId });
  }

  const chave = await chaveDaOrganizacao(createAdminClient(), authz.org.orgId).catch(() => null);
  if (!chave) return fail("validation_failed", t("Cadastre a chave da ElevenLabs antes de gravar."), 422, { requestId });
  try {
    return ok(await listarVozes(chave), { requestId });
  } catch {
    return fail("upstream_unavailable", t("Não consegui falar com a ElevenLabs agora. Tente de novo em instantes."), 502, {
      requestId,
    });
  }
}
