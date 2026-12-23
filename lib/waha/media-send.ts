/**
 * Plano de envio de mídia WAHA por tipo de mensagem (Onda 2). Puro — o
 * WahaClient executa. sendVoice: WhatsApp só aceita OGG/OPUS; convert:true
 * pede conversão ao WAHA (contingência NOWEB Core registrada no plano).
 */
export interface OutboundMedia {
  url: string;
  mime: string;
  filename?: string | null;
  caption?: string | null;
  /** Marca o grupo inteiro (PC-102). Só para chat de grupo; a nota de voz não aceita menção. */
  marcarTodos?: boolean;
}

/** O valor de `mentions` que o WAHA troca por todos os participantes do grupo. */
export const MENCAO_DE_TODOS = ["all"] as const;

export interface WahaSendPlan {
  endpoint: "sendImage" | "sendVideo" | "sendVoice" | "sendFile";
  payload: Record<string, unknown>;
}

export function wahaSendPlanFor(kind: string, media: OutboundMedia): WahaSendPlan {
  const file: Record<string, unknown> = { url: media.url, mimetype: media.mime };
  if (media.filename) file.filename = media.filename;
  const extras = {
    ...(media.caption ? { caption: media.caption } : {}),
    ...(media.marcarTodos ? { mentions: [...MENCAO_DE_TODOS] } : {}),
  };

  switch (kind) {
    case "image":
      return { endpoint: "sendImage", payload: { file, ...extras } };
    case "video":
      return {
        endpoint: "sendVideo",
        payload: { file, convert: true, ...extras },
      };
    case "audio":
      return { endpoint: "sendVoice", payload: { file, convert: true } };
    default:
      return { endpoint: "sendFile", payload: { file, ...extras } };
  }
}
