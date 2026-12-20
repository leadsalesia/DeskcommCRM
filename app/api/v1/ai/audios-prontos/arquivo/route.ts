/**
 * PC-089 — POST /api/v1/ai/audios-prontos/arquivo
 *
 * A fala gravada FORA do CRM (ex.: no site da ElevenLabs, com efeito e ajustes
 * que a API não reproduz). Multipart: `texto` (a frase exata que a IA escreve)
 * e `arquivo` (mp3, wav, ogg, m4a…). O CRM só converte para nota de voz e
 * guarda: não chama a ElevenLabs e não desconta da franquia de tokens.
 * Substitui a fala do mesmo texto, se houver.
 *
 * Só o administrador da instalação, como a gravação. A organização é a da
 * sessão, nunca a do corpo.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";

import { ehAdminDaInstalacao } from "@/lib/ai/ajustes-pela-conversa/permissao";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";
import { MAX_CARACTERES_DA_FALA } from "@/lib/voz/frase";
import { gravarFalaDeArquivo } from "@/lib/voz/servidor";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const RECURSO = "ai_audios_prontos";
/** Nota de voz curta: 5 MB cobrem com folga um áudio de 1 minuto em mp3. */
const TAMANHO_MAXIMO = 5 * 1024 * 1024;

export async function POST(req: NextRequest): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;

  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;
  const t = (texto: string) => traduzir(texto, user.idioma);
  if (!ehAdminDaInstalacao(user)) {
    return fail("forbidden", t("Só o administrador da instalação grava as falas do áudio pronto."), 403, { requestId });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return fail("validation_failed", t("Dados inválidos."), 422, { requestId });
  }
  const textoBruto = form.get("texto");
  const arquivo = form.get("arquivo");
  const texto = typeof textoBruto === "string" ? textoBruto.trim() : "";
  if (!texto || texto.length > MAX_CARACTERES_DA_FALA) {
    return fail("validation_failed", t("Escreva a frase exata que a IA vai mandar."), 422, { requestId });
  }
  if (!(arquivo instanceof File) || arquivo.size === 0) {
    return fail("validation_failed", t("Escolha o arquivo de áudio."), 422, { requestId });
  }
  if (arquivo.size > TAMANHO_MAXIMO) {
    return fail("validation_failed", t("O arquivo passa de 5 MB."), 422, { requestId });
  }
  if (arquivo.type && !arquivo.type.startsWith("audio/") && arquivo.type !== "video/mp4") {
    return fail("validation_failed", t("O arquivo precisa ser de áudio."), 422, { requestId });
  }

  try {
    const audio = await gravarFalaDeArquivo(
      createAdminClient(),
      org.orgId,
      user.id,
      texto,
      Buffer.from(await arquivo.arrayBuffer()),
    );
    void audit({
      action: "ai.audio_pronto_enviado",
      actorUserId: user.id,
      organizationId: org.orgId,
      resourceType: RECURSO,
      resourceId: audio.id,
      requestId,
      // Sem o texto da fala.
      metadata: { bytes_do_arquivo: arquivo.size, bytes_da_nota: audio.bytes, caracteres: audio.caracteres },
    });
    return ok(audio, { requestId, status: 201 });
  } catch {
    return fail("validation_failed", t("Não consegui converter este arquivo em nota de voz."), 422, { requestId });
  }
}
