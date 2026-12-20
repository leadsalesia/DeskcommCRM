/**
 * PC-084 — o pouco da ElevenLabs que o CRM usa: conferir a chave, listar as
 * vozes da conta e gerar UMA fala.
 *
 * Só a tela chama isto (ao gravar as falas). O turno da IA nunca fala com a
 * ElevenLabs: ele só manda o arquivo já guardado. A chave vai no cabeçalho
 * `xi-api-key`, nunca na URL.
 *
 * `fetch` injetável para o teste; nenhuma chamada real nos testes.
 */
const BASE = "https://api.elevenlabs.io";
const TETO_MS = 60_000;

export type Buscar = typeof fetch;

export interface VozDaConta {
  voice_id: string;
  nome: string;
  categoria: string | null;
  idioma: string | null;
  genero: string | null;
  amostra_url: string | null;
}

export class ErroDaElevenLabs extends Error {
  constructor(
    readonly status: number,
    readonly codigo: "chave_recusada" | "sem_credito" | "limite" | "indisponivel" | "recusado",
  ) {
    super(`elevenlabs_${codigo}_${status}`);
    this.name = "ErroDaElevenLabs";
  }
}

function classificar(status: number, corpo: string): ErroDaElevenLabs {
  if (status === 401 || status === 403) {
    // A conta sem crédito responde 401 com `quota_exceeded` no corpo.
    return new ErroDaElevenLabs(status, /quota/i.test(corpo) ? "sem_credito" : "chave_recusada");
  }
  if (status === 429) return new ErroDaElevenLabs(status, "limite");
  if (status >= 500) return new ErroDaElevenLabs(status, "indisponivel");
  return new ErroDaElevenLabs(status, "recusado");
}

async function chamar(buscar: Buscar, caminho: string, chave: string, init: RequestInit = {}): Promise<Response> {
  const res = await buscar(`${BASE}${caminho}`, {
    ...init,
    headers: { "xi-api-key": chave, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(TETO_MS),
  });
  if (!res.ok) throw classificar(res.status, (await res.text().catch(() => "")).slice(0, 300));
  return res;
}

/** As vozes da conta (as da biblioteca que a pessoa adicionou e as próprias). */
export async function listarVozes(chave: string, buscar: Buscar = fetch): Promise<VozDaConta[]> {
  const res = await chamar(buscar, "/v1/voices", chave);
  const corpo = (await res.json()) as {
    voices?: Array<{
      voice_id?: unknown;
      name?: unknown;
      category?: unknown;
      preview_url?: unknown;
      labels?: Record<string, unknown> | null;
    }>;
  };
  const texto = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  return (corpo.voices ?? [])
    .filter((v) => typeof v.voice_id === "string" && typeof v.name === "string")
    .map((v) => ({
      voice_id: v.voice_id as string,
      nome: v.name as string,
      categoria: texto(v.category),
      idioma: texto(v.labels?.language),
      genero: texto(v.labels?.gender),
      amostra_url: texto(v.preview_url),
    }));
}

/** Confere a chave: lista as vozes (exige só a permissão de leitura de vozes). */
export async function conferirChave(chave: string, buscar: Buscar = fetch): Promise<number> {
  return (await listarVozes(chave, buscar)).length;
}

/** PC-089 — os ajustes da voz, iguais aos do site da ElevenLabs. Nulo = padrão da voz. */
export interface AjustesDaVoz {
  estabilidade: number | null;
  similaridade: number | null;
  estilo: number | null;
  idioma: string | null;
}

export interface PedidoDeFala {
  chave: string;
  voiceId: string;
  modelId: string;
  texto: string;
  ajustes?: AjustesDaVoz;
}

/** O v3 só aceita a estabilidade em três pontos (criativo, natural, robusto). */
const PONTOS_DO_V3 = [0, 0.5, 1];

/** O corpo da gravação. Exportado para o teste. Ajuste nulo não vai: vale o padrão da voz. */
export function corpoDaFala(p: PedidoDeFala): Record<string, unknown> {
  const corpo: Record<string, unknown> = { text: p.texto, model_id: p.modelId };
  const a = p.ajustes;
  if (!a) return corpo;
  const voz: Record<string, number> = {};
  if (a.estabilidade !== null) {
    voz.stability =
      p.modelId === "eleven_v3"
        ? PONTOS_DO_V3.reduce((m, x) => (Math.abs(x - a.estabilidade!) < Math.abs(m - a.estabilidade!) ? x : m))
        : a.estabilidade;
  }
  if (a.similaridade !== null) voz.similarity_boost = a.similaridade;
  if (a.estilo !== null) voz.style = a.estilo;
  if (Object.keys(voz).length > 0) corpo.voice_settings = voz;
  // O Multilingual v2 recusa `language_code`; os outros modelos aceitam.
  if (a.idioma && p.modelId !== "eleven_multilingual_v2") corpo.language_code = a.idioma;
  return corpo;
}

/** Gera a fala em MP3. Quem guarda converte para nota de voz (`lib/voz/nota-de-voz.ts`). */
export async function gerarFala(p: PedidoDeFala, buscar: Buscar = fetch): Promise<Buffer> {
  const res = await chamar(
    buscar,
    `/v1/text-to-speech/${encodeURIComponent(p.voiceId)}?output_format=mp3_44100_128`,
    p.chave,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "audio/mpeg" },
      body: JSON.stringify(corpoDaFala(p)),
    },
  );
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0) throw new ErroDaElevenLabs(200, "recusado");
  return bytes;
}
