import { requireSupportWrite } from "@/lib/impersonate/support";
/**
 * POST /api/v1/conversations/[id]/media — upload outbound (multipart).
 * Storage-first: sobe pro bucket whatsapp-media; o envio da mensagem
 * referencia o storage_path (o WAHA recebe signed URL, nunca base64).
 */
import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { resolveAuthDual, tetoDeEscritaDoToken } from "@/lib/api/auth-dual";
import { IDIOMA_PADRAO } from "@/lib/i18n/idiomas";
import { extFromMime, MAX_MEDIA_BYTES } from "@/lib/messaging/media/types";
import { conteudoConfere, type MessageKind, validateOutboundMedia } from "@/lib/messaging/media/upload-validation";
import { notaDeVozNoFormatoWhatsapp } from "@/lib/messaging/media/nota-de-voz-config";
import {
  converterArquivoEmNotaDeVoz,
  ehSemTipo,
  precisaTranscodificar,
  transcodificarNotaDeVoz,
} from "@/lib/messaging/media/voice-transcode";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { traduzir } from "@/lib/i18n/dicionario";

export const dynamic = "force-dynamic";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

export async function POST(req: NextRequest, ctx: RouteCtx): Promise<Response> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;

  const requestId = randomUUID();
  const { id: conversationId } = await ctx.params;

  // spec 13 §4: escrita é agent+ (viewer é read-only). Esta rota era a ÚNICA de
  // escrita em conversations/[id]/* sem o gate — e como a policy de SELECT deixa
  // o viewer enxergar toda conversa da org, o papel mais fraco do tenant tinha
  // escrita irrestrita no bucket (50 MB por arquivo, com service_role). A irmã
  // claim/route.ts:35 é o modelo literal.
  // Sessão de navegador OU token de servidor: é o primeiro passo do envio de
  // mídia, e quem envia por token precisa subir o arquivo antes de mandar.
  const authz = await resolveAuthDual(req, {
    requestId,
    resource: "conversation_media",
    role: "agent",
    scope: "mcp:write",
  });
  if (!authz.ok) return authz.response;
  // Rota que aceita Bearer (PUBLIC_PATHS): o que não for contado aqui não é
  // contado em lugar nenhum — mesmo teto das irmãs que já aplicam sobre
  // resolveAuthDual. Upstream de mídia é exatamente o tipo de escrita em laço
  // que o teto existe para conter (cada upload sobe arquivo de até 50 MB).
  const teto = await tetoDeEscritaDoToken(authz, "conversation_media", requestId);
  if (teto) return teto;
  // O ramo do token não carrega idioma de usuário: cai no padrão do produto.
  const t = (texto: string) => traduzir(texto, authz.idioma ?? IDIOMA_PADRAO);
  const activeOrg = { orgId: authz.organizationId };
  // O client vem de `authz`, não de `createClient()`: no ramo do token NÃO HÁ
  // cookie de sessão, então um client de sessão seria anônimo e a RLS devolveria
  // zero linha — a conversa existente viraria 404 e o upload por token, que é a
  // capacidade que este PR entrega, nunca funcionaria. Quem protege aqui é o
  // filtro explícito de `organization_id` logo abaixo, que vale nos dois ramos.
  const supabase = authz.supabase;

  // RLS (no ramo da sessão) + filtro explícito: a conversa precisa ser da org ativa.
  const { data: conv, error: convErr } = await supabase
    .from("conversations")
    .select("id")
    .eq("id", conversationId)
    .eq("organization_id", activeOrg.orgId)
    .maybeSingle();
  if (convErr) return fail("internal_error", t("Erro ao validar conversa."), 500, { requestId });
  if (!conv) return fail("not_found", t("Conversa não encontrada."), 404, { requestId });

  // Guard de DoS: rejeita pelo Content-Length declarado ANTES de bufferizar
  // o corpo inteiro. 1MB de slack pro overhead de multipart; o check
  // autoritativo continua o file.size pós-parse (Content-Length pode mentir).
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_MEDIA_BYTES + 1_048_576) {
    return fail("payload_too_large", t("Arquivo acima de 50MB."), 413, { requestId });
  }

  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) {
    return fail("validation_failed", t("Campo 'file' (multipart) obrigatório."), 422, { requestId });
  }

  const mime = file.type || "application/octet-stream";
  // PC-074: no caminho "áudio como gravado", arquivo sem tipo (o Windows manda
  // .amr e .opus assim) não é recusado aqui — o ffmpeg decide pelos bytes
  // logo abaixo, e o que não for áudio falha com aviso. O teto de tamanho vale igual.
  const comoNotaDeVoz = form?.get("como") === "nota_de_voz";
  const verdict = validateOutboundMedia(comoNotaDeVoz && ehSemTipo(mime) ? "audio/ogg" : mime, file.size);
  if (!verdict.ok) {
    const status = verdict.code === "payload_too_large" ? 413 : verdict.code === "unsupported_media_type" ? 415 : 422;
    return fail(verdict.code, verdict.message, status, { requestId });
  }

  const bruto = Buffer.from(await file.arrayBuffer());
  if (!comoNotaDeVoz && !conteudoConfere(mime, bruto)) {
    return fail("unsupported_media_type", t("O conteúdo do arquivo não é do tipo informado."), 415, { requestId });
  }

  // PC-074: áudio escolhido no computador e enviado "como gravado na hora".
  // Sempre convertido para nota de voz (ogg/opus mono), sem depender da chave
  // do PC-043: sem a conversão, mp3/m4a/wav chegariam como música ou seriam
  // recusados pelo canal. Falha aqui é erro dito ao operador, nunca o original
  // enviado em silêncio.
  if (comoNotaDeVoz) {
    const convertido = await converterArquivoEmNotaDeVoz({ buffer: bruto, mime });
    if (!convertido.ok) {
      if (convertido.motivo === "nao_e_audio") {
        return fail("unsupported_media_type", t("Escolha um arquivo de áudio."), 415, { requestId });
      }
      if (convertido.motivo === "sem_espaco") return semEspacoNoServidor(requestId, t);
      if (convertido.motivo === "longo_demais") {
        return fail("validation_failed", t("Áudio acima de 15 minutos. Escolha um áudio mais curto."), 422, {
          requestId,
        });
      }
      return fail(
        "validation_failed",
        t("Não consegui transformar este arquivo em áudio de voz. Tente outro arquivo."),
        422,
        { requestId },
      );
    }
    return guardar({
      orgId: activeOrg.orgId,
      conversationId,
      buffer: convertido.buffer,
      mimeFinal: convertido.mime,
      kind: "audio",
      requestId,
      t,
    });
  }

  // Nota de voz gravada no browser sai em `webm` (o Chrome não grava ogg), e o
  // canal oficial recusa depois de aceitar — `131053 Media upload error`, que
  // culpa a URL quando o problema é o container. Converter AQUI faz todo canal
  // receber um arquivo válido, e o mesmo áudio poder ser reenviado depois sem
  // repetir o trabalho. Falha devolve o original: o canal que converte sozinho
  // continua funcionando como sempre.
  //
  // PC-043: com a chave da organização ligada, a nota de voz é reencodada no
  // formato do WhatsApp (mono, 32 kbps, quadros de 20 ms). O canal oficial não
  // converte nada, e a gravação do browser (128 kbps, quadros de 60 ms) chegava
  // "picotada" ao cliente. A org vem da sessão ou do token, nunca do corpo; ler
  // a chave que falhou = desligada (o comportamento de antes).
  // Só áudio que a chave alcança paga a leitura: imagem e documento seguem direto.
  const formatoWhatsapp = precisaTranscodificar(mime, { formatoWhatsapp: true })
    ? await lerChaveDaNotaDeVoz(activeOrg.orgId)
    : false;
  const audio = await transcodificarNotaDeVoz({ buffer: bruto, mime }, {}, { formatoWhatsapp });
  // PC-082: sem disco a conversão nem começa. Mandar o original seria entregar
  // ao número oficial um `webm` que ele recusa depois de aceitar — o operador
  // veria "enviado" e o cliente não receberia nada. Recusar com aviso é melhor.
  if (audio.semEspaco) return semEspacoNoServidor(requestId, t);
  return guardar({
    orgId: activeOrg.orgId,
    conversationId,
    buffer: audio.buffer,
    mimeFinal: audio.mime,
    kind: verdict.kind,
    requestId,
    t,
  });
}

/**
 * Guarda o arquivo FINAL no bucket e devolve o que o envio precisa.
 * O mime e o tamanho são os do arquivo QUE FOI GUARDADO, não os que chegaram:
 * devolver o original seria mandar o canal buscar um `webm` (ou um `mp3`) que
 * já não existe — o mesmo defeito, um passo adiante.
 */
async function guardar(args: {
  orgId: string;
  conversationId: string;
  buffer: Buffer;
  mimeFinal: string;
  kind: MessageKind;
  requestId: string;
  t: (texto: string) => string;
}): Promise<Response> {
  const { orgId, conversationId, buffer, mimeFinal, kind, requestId, t } = args;
  const storagePath = `${orgId}/${conversationId}/out-${randomUUID()}.${extFromMime(mimeFinal)}`;
  const { error: upErr } = await createAdminClient()
    .storage.from("whatsapp-media")
    .upload(storagePath, buffer, { contentType: mimeFinal, upsert: false });
  if (upErr) {
    console.error("[conversations.media] upload failed", upErr.message);
    return fail("internal_error", t("Erro ao subir o arquivo."), 500, { requestId });
  }
  return ok(
    { storage_path: storagePath, media_mime: mimeFinal, media_size_bytes: buffer.length, kind },
    { requestId },
  );
}

/**
 * PC-082 — o disco do servidor encheu. Erro de INSTALAÇÃO, não do operador:
 * 507 com frase que diz o que fazer, e uma linha no log do servidor para quem
 * opera a VPS achar a causa sem adivinhar (o que faltou em 16/12/2026).
 */
function semEspacoNoServidor(requestId: string, t: (texto: string) => string): Response {
  logger.error("[conversations.media] disco do servidor cheio (ENOSPC) — áudio recusado", { requestId });
  return fail(
    "insufficient_storage",
    t("O servidor está sem espaço em disco para preparar o áudio. Avise o suporte."),
    507,
    { requestId },
  );
}

/** PC-043 — a chave da organização. Leitura que falhou = desligada. Nunca lança. */
async function lerChaveDaNotaDeVoz(orgId: string): Promise<boolean> {
  try {
    const { data } = await createAdminClient()
      .from("organizations")
      .select("settings")
      .eq("id", orgId)
      .maybeSingle();
    return notaDeVozNoFormatoWhatsapp((data as { settings?: unknown } | null)?.settings);
  } catch {
    return false;
  }
}
