"use client";
import { useMutation } from "@tanstack/react-query";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { ApiError, type ApiErrorBody } from "@/lib/api/types";

export interface UploadedMedia {
  storage_path: string;
  media_mime: string;
  media_size_bytes: number;
  kind: "image" | "video" | "audio" | "document";
}

/**
 * Onde o arquivo VAI SUBIR — e é aqui que o caminho se decide, não no render.
 *
 * `mensagem` (padrão) é a rota de sempre: bucket `whatsapp-media`, o arquivo
 * vira mensagem e vai para o cliente. `nota` é a rota nova
 * `/notes/media`, bucket `internal-media` — o arquivo vira anexo de nota
 * interna e NUNCA sai do nosso Storage. A bifurcação é uma escolha do caller
 * (o composer, que sabe em que modo está) porque é a única decisão que não dá
 * para derivar do arquivo: o mesmo PDF pode ser os dois.
 */
export type DestinoDoUpload = "mensagem" | "nota";

export function useUploadMedia() {
  return useMutation({
    mutationFn: async (args: {
      conversationId: string;
      file: File | Blob;
      filename?: string;
      destino?: DestinoDoUpload;
      /**
       * PC-074 — áudio escolhido no computador que deve chegar como nota de voz
       * "gravada na hora": o servidor converte para ogg/opus mono sempre, e
       * recusa (em vez de enviar o original) se não conseguir.
       */
      comoNotaDeVoz?: boolean;
    }) => {
      const form = new FormData();
      form.append("file", args.file, args.filename ?? (args.file instanceof File ? args.file.name : "audio"));
      if (args.comoNotaDeVoz) form.append("como", "nota_de_voz");
      const rota = args.destino === "nota" ? "notes/media" : "media";
      const res = await fetch(`/api/v1/conversations/${args.conversationId}/${rota}`, {
        method: "POST",
        body: form,
      });
      // PC-082: resposta sem corpo JSON (500 de exceção solta, 502/504 do proxy)
      // fazia o `res.json()` lançar um SyntaxError — que não é ApiError — e a
      // tela dizia só "Erro inesperado". Em 16/12/2026 era o disco da VPS cheio,
      // e a frase genérica fez a equipe procurar o problema no microfone.
      const json = (await res.json().catch(() => null)) as (Partial<ApiErrorBody> & { data?: UploadedMedia }) | null;
      if (json === null) {
        throw new ApiError(
          res.status,
          "upload_sem_resposta",
          { status: res.status },
          res.headers.get("x-request-id") ?? "",
          "O servidor não conseguiu receber o arquivo. Tente de novo; se repetir, avise o suporte.",
        );
      }
      if (!res.ok || !json.data) {
        const e = json.error;
        throw new ApiError(res.status, e?.code ?? "upload_failed", e?.details, e?.request_id ?? "", e?.message);
      }
      return json.data;
    },
    onError: (err) => showApiError(err),
  });
}
