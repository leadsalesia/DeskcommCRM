import { requireSupportWrite } from "@/lib/impersonate/support";
/**
 * POST /api/v1/ai/followups/media — sobe o ÁUDIO DE VOZ de um passo do fluxo (PC-075).
 *
 * O passo de mensagem aponta a mídia por URL (`media_url`). Para um áudio da equipe
 * não existe URL pública — e não deve existir: o bucket `whatsapp-media` é PRIVADO
 * (guarda também a mídia das conversas). Esta rota guarda o arquivo na pasta da
 * organização e devolve um link ASSINADO, que o canal consegue baixar e o mundo não
 * lista. Mesmo desenho da imagem do cabeçalho de modelo
 * (`app/api/v1/channels/partner/templates/media/route.ts`).
 *
 * Só OGG, conferido pelos bytes (`ehArquivoOgg`): é o formato que todo canal entrega
 * como nota de voz (ver `lib/messaging/media/midia-do-passo.ts`).
 *
 * O link vale 30 dias, e o vencimento NÃO é tratado com elegância: depois dele o
 * canal não baixa o arquivo, o envio FALHA, a fila tenta de novo até esgotar e a
 * inscrição morre sem mandar os passos seguintes. Quem usa o link anota a data de
 * vencimento e troca o link (subir de novo e colar no passo) antes dela. O conserto
 * de verdade é guardar o CAMINHO no passo e assinar na hora do envio (PC seguinte).
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { logger } from "@/lib/logger";
import { ehArquivoOgg } from "@/lib/messaging/media/ogg";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

/** 30 dias: um lote por dia de uma lista longa cabe, com folga. */
const VALIDADE_SEGUNDOS = 30 * 24 * 60 * 60;
/** O teto de nota de voz do canal oficial é 16 MB. */
const TAMANHO_MAX = 16 * 1024 * 1024;

export async function POST(req: NextRequest): Promise<Response> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;

  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "followup_flows" });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;
  const t = (texto: string) => traduzir(texto, user.idioma);

  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) {
    return fail("validation_failed", t("Campo 'file' (multipart) obrigatório."), 422, { requestId });
  }
  if (file.size > TAMANHO_MAX) {
    return fail("payload_too_large", t("O áudio precisa ter até 16 MB."), 413, { requestId });
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!ehArquivoOgg(bytes)) {
    return fail("unsupported_media_type", t("O passo aceita áudio de voz .ogg (o formato do áudio do WhatsApp)."), 415, {
      requestId,
    });
  }

  const caminho = `${org.orgId}/followup-media/${randomUUID()}.ogg`;
  const admin = createAdminClient();
  const { error: erroUp } = await admin.storage
    .from("whatsapp-media")
    .upload(caminho, Buffer.from(bytes), { contentType: "audio/ogg", upsert: false });
  if (erroUp) {
    logger.error("[followups/media] upload falhou", { detail: erroUp.message, requestId });
    return fail("internal_error", t("Erro ao subir o áudio."), 500, { requestId });
  }

  const { data: assinada, error: erroUrl } = await admin.storage
    .from("whatsapp-media")
    .createSignedUrl(caminho, VALIDADE_SEGUNDOS);
  if (erroUrl || !assinada?.signedUrl) {
    logger.error("[followups/media] assinatura falhou", { detail: erroUrl?.message ?? "sem url", requestId });
    return fail("internal_error", t("Erro ao preparar o link do áudio."), 500, { requestId });
  }

  void audit({
    action: "followup_media.uploaded",
    actorUserId: user.id,
    organizationId: org.orgId,
    resourceType: "followup_media",
    // `resource_id` é uuid: o caminho (chave natural) vai no metadata.
    resourceId: null,
    requestId,
    metadata: { path: caminho, bytes: bytes.length, validade_dias: 30 },
  });

  return ok({ url: assinada.signedUrl, path: caminho, expira_em_dias: 30 }, { requestId, status: 201 });
}
