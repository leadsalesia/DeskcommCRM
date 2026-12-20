/**
 * PC-084 — o lado do servidor do áudio pronto: a conta da ElevenLabs da
 * organização, a gravação das falas e a busca da fala no turno.
 *
 * Tudo com o cliente admin e SEMPRE filtrado pela organização recebida de quem
 * chama (sessão na rota, job no turno) — nunca do corpo da requisição.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { registrarChamadaDeIa } from "@/lib/ai/usage/registrar-chamada";
import { bufToBytea, byteaToBuffer, decryptKey, encryptKey } from "@/lib/crypto/aes_gcm";
import type { createAdminClient } from "@/lib/supabase/admin";
import { custoDaGravacaoCentavos, tokensDaGravacao } from "@/lib/voz/cobranca";
import { configAudioPronto } from "@/lib/voz/config";
import { gerarFala, type AjustesDaVoz, type Buscar } from "@/lib/voz/elevenlabs";
import { hashDaFrase, textoSemNome, textoSemVirgulaNoNome } from "@/lib/voz/frase";
import { MIME_DA_NOTA_DE_VOZ, mp3ParaNotaDeVoz, type RodarFfmpeg } from "@/lib/voz/nota-de-voz";

export const TABELA_DA_VOZ = "ai_voz_da_organizacao";
export const TABELA_DOS_AUDIOS = "ai_audios_prontos";
export const BUCKET_DOS_AUDIOS = "whatsapp-media";

/** O que a tela vê da conta (nunca a chave). */
export interface VozDaTela {
  tem_chave: boolean;
  api_key_last4: string | null;
  voice_id: string | null;
  voice_nome: string | null;
  model_id: string;
  validada_em: string | null;
  /** PC-089: ajustes da voz (nulo = padrão da voz) e o efeito de celular. */
  estabilidade: number | null;
  similaridade: number | null;
  estilo: number | null;
  idioma: string | null;
  efeito_celular: boolean;
}

export interface AudioProntoDaTela {
  id: string;
  texto: string;
  bytes: number;
  caracteres: number;
  voice_id: string;
  ativo: boolean;
  created_at: string;
}

export const COLUNAS_DO_AUDIO = "id, texto, bytes, caracteres, voice_id, ativo, created_at";

const MODELO_PADRAO = "eleven_multilingual_v2";

/** Onde a fala mora: uma pasta da organização que nenhuma conversa usa. */
export function caminhoDaFala(orgId: string, hash: string): string {
  return `${orgId}/_audios_prontos/${hash}.ogg`;
}

/** A cópia dentro da pasta da conversa — é o que o envio aceita (`isMediaPathOwnedBy`). */
export function caminhoNaConversa(orgId: string, conversationId: string, hash: string, versao: string): string {
  // A versão no nome: fala regravada (outra voz) não reaproveita a cópia antiga.
  return `${orgId}/${conversationId}/audio-pronto/${hash}-${versao}.ogg`;
}

interface LinhaDaVoz {
  api_key_encrypted: unknown;
  api_key_iv: unknown;
  api_key_tag: unknown;
  api_key_last4: string | null;
  voice_id: string | null;
  voice_nome: string | null;
  model_id: string | null;
  validada_em: string | null;
  estabilidade: number | string | null;
  similaridade: number | string | null;
  estilo: number | string | null;
  idioma: string | null;
  efeito_celular: boolean | null;
}

/** `numeric` volta como texto do PostgREST: vira número, ou nulo. */
function numeroOuNulo(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function ajustesDaLinha(l: LinhaDaVoz | null): AjustesDaVoz {
  return {
    estabilidade: numeroOuNulo(l?.estabilidade),
    similaridade: numeroOuNulo(l?.similaridade),
    estilo: numeroOuNulo(l?.estilo),
    idioma: l?.idioma ?? null,
  };
}

async function lerLinha(admin: SupabaseClient, orgId: string): Promise<LinhaDaVoz | null> {
  const { data, error } = await admin
    .from(TABELA_DA_VOZ)
    .select(
      "api_key_encrypted, api_key_iv, api_key_tag, api_key_last4, voice_id, voice_nome, model_id, validada_em, estabilidade, similaridade, estilo, idioma, efeito_celular",
    )
    .eq("organization_id", orgId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as LinhaDaVoz | null) ?? null;
}

export async function lerVozDaTela(admin: SupabaseClient, orgId: string): Promise<VozDaTela> {
  const l = await lerLinha(admin, orgId);
  return {
    tem_chave: Boolean(l?.api_key_encrypted),
    api_key_last4: l?.api_key_last4 ?? null,
    voice_id: l?.voice_id ?? null,
    voice_nome: l?.voice_nome ?? null,
    model_id: l?.model_id ?? MODELO_PADRAO,
    validada_em: l?.validada_em ?? null,
    ...ajustesDaLinha(l),
    efeito_celular: l?.efeito_celular === true,
  };
}

/** A chave em claro, só para chamar a ElevenLabs. `null` = não cadastrada. */
export async function chaveDaOrganizacao(admin: SupabaseClient, orgId: string): Promise<string | null> {
  const l = await lerLinha(admin, orgId);
  if (!l?.api_key_encrypted || !l.api_key_iv || !l.api_key_tag) return null;
  return decryptKey({
    ciphertext: byteaToBuffer(l.api_key_encrypted),
    iv: byteaToBuffer(l.api_key_iv),
    tag: byteaToBuffer(l.api_key_tag),
  });
}

export interface MudancaDaVoz {
  chave?: string;
  voice_id?: string | null;
  voice_nome?: string | null;
  model_id?: string;
  estabilidade?: number | null;
  similaridade?: number | null;
  estilo?: number | null;
  idioma?: string | null;
  efeito_celular?: boolean;
}

/** Grava a conta (merge: o que não veio fica como está). */
export async function gravarVoz(
  admin: SupabaseClient,
  orgId: string,
  userId: string,
  m: MudancaDaVoz,
): Promise<void> {
  const linha: Record<string, unknown> = { organization_id: orgId, created_by: userId };
  if (m.chave !== undefined) {
    const c = encryptKey(m.chave);
    linha.api_key_encrypted = bufToBytea(c.ciphertext);
    linha.api_key_iv = bufToBytea(c.iv);
    linha.api_key_tag = bufToBytea(c.tag);
    linha.api_key_last4 = c.last4;
    linha.validada_em = new Date().toISOString();
  }
  if (m.voice_id !== undefined) linha.voice_id = m.voice_id;
  if (m.voice_nome !== undefined) linha.voice_nome = m.voice_nome;
  if (m.model_id !== undefined) linha.model_id = m.model_id;
  if (m.estabilidade !== undefined) linha.estabilidade = m.estabilidade;
  if (m.similaridade !== undefined) linha.similaridade = m.similaridade;
  if (m.estilo !== undefined) linha.estilo = m.estilo;
  if (m.idioma !== undefined) linha.idioma = m.idioma;
  if (m.efeito_celular !== undefined) linha.efeito_celular = m.efeito_celular;
  const { error } = await admin.from("ai_voz_da_organizacao").upsert(linha, { onConflict: "organization_id" });
  if (error) throw new Error(error.message);
}

/**
 * Das frases pedidas, as que vão de fato à ElevenLabs (e gastam): as que ainda
 * não estão gravadas, ou todas quando `substituir`. Repetidas no mesmo pedido
 * contam uma vez.
 */
export async function frasesQueGastam(
  admin: SupabaseClient,
  orgId: string,
  textos: string[],
  substituir: boolean,
): Promise<{ textos: string[]; caracteres: number; tokens: number }> {
  const porHash = new Map<string, string>();
  for (const t of textos) porHash.set(hashDaFrase(t), t.trim());
  let novas = [...porHash.entries()];
  if (!substituir && novas.length > 0) {
    const { data, error } = await admin
      .from(TABELA_DOS_AUDIOS)
      .select("frase_hash")
      .eq("organization_id", orgId)
      .in("frase_hash", novas.map(([h]) => h));
    if (error) throw new Error(error.message);
    const ja = new Set(((data ?? []) as Array<{ frase_hash: string }>).map((r) => r.frase_hash));
    novas = novas.filter(([h]) => !ja.has(h));
  }
  const caracteres = novas.reduce((soma, [, t]) => soma + t.length, 0);
  return { textos: novas.map(([, t]) => t), caracteres, tokens: tokensDaGravacao(caracteres) };
}

export type ResultadoDaGravacao =
  | { ok: true; audio: AudioProntoDaTela; jaExistia: boolean }
  | { ok: false; motivo: "sem_chave" | "sem_voz"; };

/**
 * Grava UMA fala: gera na ElevenLabs, converte, guarda no Storage e registra.
 * Fala igual já gravada (mesmo hash) volta sem gastar crédito, a menos que
 * `substituir` peça outra gravação (ex.: trocou a voz).
 */
export async function gravarFala(
  admin: SupabaseClient,
  orgId: string,
  userId: string,
  texto: string,
  opcoes: { substituir?: boolean; buscar?: Buscar; rodarFfmpeg?: RodarFfmpeg } = {},
): Promise<ResultadoDaGravacao> {
  const hash = hashDaFrase(texto);
  if (!opcoes.substituir) {
    const { data: existente, error } = await admin
      .from(TABELA_DOS_AUDIOS)
      .select(COLUNAS_DO_AUDIO)
      .eq("organization_id", orgId)
      .eq("frase_hash", hash)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (existente) return { ok: true, audio: existente as unknown as AudioProntoDaTela, jaExistia: true };
  }

  const linha = await lerLinha(admin, orgId);
  const chave = await chaveDaOrganizacao(admin, orgId);
  if (!chave) return { ok: false, motivo: "sem_chave" };
  if (!linha?.voice_id) return { ok: false, motivo: "sem_voz" };
  const modelId = linha.model_id ?? MODELO_PADRAO;

  const inicio = Date.now();
  const mp3 = await gerarFala(
    { chave, voiceId: linha.voice_id, modelId, texto: texto.trim(), ajustes: ajustesDaLinha(linha) },
    opcoes.buscar,
  );
  // A gravação entra na conta de IA da organização (franquia de tokens, painel
  // de uso, orçamento), como uma resposta da IA. Ver `lib/voz/cobranca.ts`.
  await registrarChamadaDeIa(admin as unknown as ReturnType<typeof createAdminClient>, {
    organization_id: orgId,
    purpose: "voz_audio_pronto",
    provider: "elevenlabs",
    model: modelId,
    input_tokens: tokensDaGravacao(texto.trim().length),
    output_tokens: 0,
    cost_cents: custoDaGravacaoCentavos(texto.trim().length),
    latency_ms: Date.now() - inicio,
  });
  const ogg = await mp3ParaNotaDeVoz(mp3, opcoes.rodarFfmpeg, { efeitoCelular: linha.efeito_celular === true });
  const audio = await guardarFala(admin, orgId, userId, texto, hash, ogg, linha.voice_id, modelId);
  return { ok: true, audio, jaExistia: false };
}

/** Sobe a nota de voz e registra a fala (ativa). Usado pela gravação e pelo arquivo enviado. */
async function guardarFala(
  admin: SupabaseClient,
  orgId: string,
  userId: string,
  texto: string,
  hash: string,
  ogg: Buffer,
  voiceId: string,
  modelId: string,
): Promise<AudioProntoDaTela> {
  const caminho = caminhoDaFala(orgId, hash);
  const { error: upErr } = await admin.storage
    .from(BUCKET_DOS_AUDIOS)
    .upload(caminho, ogg, { contentType: MIME_DA_NOTA_DE_VOZ, upsert: true });
  if (upErr) throw new Error(`storage_upload_failed: ${upErr.message}`);

  // Nome da tabela escrito por extenso (e não `TABELA_DOS_AUDIOS`): o invariante
  // `on-conflict-aponta-para-constraint-real` lê a tabela do `.from("...")` literal.
  const { data, error } = await admin
    .from("ai_audios_prontos")
    .upsert(
      {
        organization_id: orgId,
        texto: texto.trim(),
        frase_hash: hash,
        storage_path: caminho,
        mime: MIME_DA_NOTA_DE_VOZ,
        bytes: ogg.length,
        caracteres: texto.trim().length,
        voice_id: voiceId,
        model_id: modelId,
        ativo: true,
        created_by: userId,
      },
      { onConflict: "organization_id,frase_hash" },
    )
    .select(COLUNAS_DO_AUDIO)
    .single();
  if (error || !data) throw new Error(error?.message ?? "insert_failed");
  return data as unknown as AudioProntoDaTela;
}

/** Marca de quem não veio da ElevenLabs pelo CRM (`voice_id`/`model_id` da fala). */
export const ORIGEM_ARQUIVO = "arquivo";

/**
 * PC-089 — a fala vinda de um arquivo que o operador gravou fora (ex.: no site
 * da ElevenLabs, com efeito). Só converte para nota de voz e guarda: não chama
 * a ElevenLabs e não desconta da franquia. Substitui a fala do mesmo texto.
 * O efeito de celular NÃO se aplica: o arquivo já vem como o operador quis.
 */
export async function gravarFalaDeArquivo(
  admin: SupabaseClient,
  orgId: string,
  userId: string,
  texto: string,
  arquivo: Buffer,
  opcoes: { rodarFfmpeg?: RodarFfmpeg } = {},
): Promise<AudioProntoDaTela> {
  const ogg = await mp3ParaNotaDeVoz(arquivo, opcoes.rodarFfmpeg);
  return guardarFala(admin, orgId, userId, texto, hashDaFrase(texto), ogg, ORIGEM_ARQUIVO, ORIGEM_ARQUIVO);
}

export interface FalaDoTurno {
  id: string;
  /** Muda quando a fala é regravada (`updated_at`). */
  versao: string;
  hash: string;
  storagePath: string;
  mime: string;
  bytes: number;
  /** PC-090: a nota de voz sai no lugar do texto (chave `so_audio`). */
  soAudio: boolean;
}

/**
 * A fala gravada para este texto, se a chave da organização estiver ligada e a
 * fala estiver ativa. Nunca lança: no turno, qualquer falha = só o texto.
 */
export async function falaParaATurno(
  admin: SupabaseClient,
  orgId: string,
  texto: string,
): Promise<FalaDoTurno | null> {
  try {
    if (!texto.trim()) return null;
    const { data: org } = await admin.from("organizations").select("settings").eq("id", orgId).maybeSingle();
    const cfg = configAudioPronto((org as { settings?: unknown } | null)?.settings);
    if (!cfg.ligado) return null;
    const buscar = async (t: string) => {
      const { data } = await admin
        .from(TABELA_DOS_AUDIOS)
        .select("id, frase_hash, storage_path, mime, bytes, updated_at")
        .eq("organization_id", orgId)
        .eq("frase_hash", hashDaFrase(t))
        .eq("ativo", true)
        .maybeSingle();
      return data;
    };
    let data = await buscar(texto);
    // PC-090: o modelo escreveu a vírgula antes do nome ("você, Ana!") e a fala
    // foi gravada sem ela ("você Ana!"). Mesmas palavras: vale a gravada.
    if (!data) {
      const semVirgula = textoSemVirgulaNoNome(texto);
      if (semVirgula) data = await buscar(semVirgula);
    }
    // PC-089: o nome do lead não está gravado → a fala gravada sem o nome.
    if (!data && cfg.sem_nome === true) {
      const semNome = textoSemNome(texto);
      if (semNome) data = await buscar(semNome);
    }
    if (!data) return null;
    const d = data as {
      id: string;
      frase_hash: string;
      storage_path: string;
      mime: string;
      bytes: number;
      updated_at: string;
    };
    const versao = String(new Date(d.updated_at).getTime() || d.bytes);
    return {
      id: d.id,
      versao,
      hash: d.frase_hash,
      storagePath: d.storage_path,
      mime: d.mime,
      bytes: d.bytes,
      soAudio: cfg.so_audio === true,
    };
  } catch {
    return null;
  }
}

/** Copia a fala para a pasta da conversa (o envio só aceita mídia de lá). */
export async function prepararNaConversa(
  admin: SupabaseClient,
  orgId: string,
  conversationId: string,
  fala: FalaDoTurno,
): Promise<string> {
  const destino = caminhoNaConversa(orgId, conversationId, fala.hash, fala.versao);
  const { error } = await admin.storage.from(BUCKET_DOS_AUDIOS).copy(fala.storagePath, destino);
  // Já copiado num turno anterior da mesma conversa: o arquivo é o mesmo.
  if (error && !/exist/i.test(error.message)) throw new Error(`storage_copy_failed: ${error.message}`);
  return destino;
}
