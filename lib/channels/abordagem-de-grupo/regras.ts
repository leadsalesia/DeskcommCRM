/**
 * ABORDAGEM DE QUEM ENTRA NO GRUPO (PC-076) — as regras, sem banco e sem rede.
 *
 * O escritório tem grupos de WhatsApp onde entra gente que quer saber do
 * assunto. Um número da organização conectado por QR só OBSERVA esses grupos;
 * quem entra recebe, pelo número OFICIAL da plataforma de atendimento, uma
 * sequência curta de diálogos (cada um manda um modelo aprovado da Meta) até
 * responder. Quando responde, a IA da organização assume pela entrada normal do
 * canal.
 *
 * Este arquivo responde, de forma pura:
 *   - de que forma vem o aviso do WhatsApp e qual telefone ele traz;
 *   - qual é a chave que impede a segunda abordagem (hash da forma canônica);
 *   - se AGORA está dentro da janela da organização;
 *   - o que fazer com a próxima linha da fila (enviar, parar e por quê).
 *
 * Quem chama (`entrada.ts`, `envio.ts`) faz o banco e a rede.
 */
import { createHash, createHmac } from "node:crypto";

import { z } from "zod";

import { diaDaSemanaLocal, partesNoFuso } from "@/lib/agenda/fuso";
import { canonicalPhoneBR } from "@/lib/channels/phone-variants";

/** Id de diálogo da plataforma de atendimento (ObjectId, 24 hex). */
export const ID_DE_DIALOGO = /^[0-9a-f]{24}$/;
/** Chat id de grupo do WhatsApp — o atual e o legado `<dígitos>-<dígitos>`. */
export const CHAT_ID_DE_GRUPO = /^[0-9-]+@g\.us$/;
/** Número guardado/ignorado: só dígitos, com DDI. */
export const SO_DIGITOS = /^[0-9]{10,15}$/;

export const MAX_DIALOGOS = 5;
export const MAX_GRUPOS = 30;
export const MAX_IGNORADOS = 100;

/** Vocabulário do estado de uma linha (espelha o CHECK da migration 9049). */
export const ESTADOS = ["pendente", "enviando", "em_sequencia", "respondeu", "concluida", "descartada", "falhou"] as const;
export type EstadoDaAbordagem = (typeof ESTADOS)[number];

/** Por que uma linha parou sem terminar a sequência (espelha o CHECK da 9049). */
export const MOTIVOS = [
  "ja_e_contato",
  "numero_ignorado",
  "saiu_do_grupo",
  "grupo_fora_da_lista",
  "sem_configuracao",
  "sem_credencial",
  "bloqueado",
  "expirou",
] as const;
export type MotivoDaParada = (typeof MOTIVOS)[number];

/** Estados em que a sequência ainda anda (e o telefone ainda é guardado). */
export const ESTADOS_EM_ANDAMENTO: readonly EstadoDaAbordagem[] = ["pendente", "enviando", "em_sequencia"];

/**
 * Quanto tempo uma pessoa pode esperar o próximo toque antes de sair da fila
 * (`expirou`). Cobre a organização suspensa, a chave esquecida e a fila que não
 * anda: o número de quem entrou num grupo não fica guardado sem uso.
 */
export const IDADE_MAXIMA_NA_FILA_H = 72;
/** Linha `enviando` mais velha que isto foi interrompida no meio: vira `falhou`, sem reenvio. */
export const ENVIANDO_PRESO_MIN = 10;

export const configSchema = z.strictObject({
  ligada: z.boolean(),
  conexao_oficial_id: z.string().uuid().nullable(),
  dialogos: z.array(z.string().trim().regex(ID_DE_DIALOGO)).max(MAX_DIALOGOS),
  /** Roteiro do 1º toque por grupo (chat id → id do diálogo); sem entrada, vale `dialogos[0]`. */
  dialogo_por_grupo: z
    .record(z.string().regex(CHAT_ID_DE_GRUPO), z.string().trim().regex(ID_DE_DIALOGO))
    .refine((r) => Object.keys(r).length <= MAX_GRUPOS)
    .default({}),
  grupos: z.array(z.string().trim().regex(CHAT_ID_DE_GRUPO)).max(MAX_GRUPOS),
  janela_inicio: z.number().int().min(0).max(23),
  janela_fim: z.number().int().min(1).max(24),
  dias: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  intervalo_envios_s: z.number().int().min(120).max(3600),
  intervalo_toques_h: z.number().int().min(12).max(168),
  numeros_ignorados: z.array(z.string().trim().regex(SO_DIGITOS)).max(MAX_IGNORADOS),
});
export type ConfigDaAbordagem = z.infer<typeof configSchema>;

/** A configuração de quem nunca salvou: desligada, 9h–19h de segunda a sábado. */
export const CONFIG_PADRAO: ConfigDaAbordagem = {
  ligada: false,
  conexao_oficial_id: null,
  dialogos: [],
  dialogo_por_grupo: {},
  grupos: [],
  janela_inicio: 9,
  janela_fim: 19,
  dias: [1, 2, 3, 4, 5, 6],
  intervalo_envios_s: 120,
  intervalo_toques_h: 24,
  numeros_ignorados: [],
};

/**
 * Lê a linha do banco (ou nada) como configuração. Linha que não fecha com o
 * schema vira a configuração DESLIGADA: na dúvida, não aborda ninguém.
 */
export function lerConfig(linha: unknown): ConfigDaAbordagem {
  if (!linha || typeof linha !== "object") return CONFIG_PADRAO;
  const l = linha as Record<string, unknown>;
  const lido = configSchema.safeParse({
    ligada: l.ligada,
    conexao_oficial_id: l.conexao_oficial_id ?? null,
    dialogos: l.dialogos ?? [],
    dialogo_por_grupo: l.dialogo_por_grupo ?? {},
    grupos: l.grupos ?? [],
    janela_inicio: l.janela_inicio,
    janela_fim: l.janela_fim,
    dias: l.dias,
    intervalo_envios_s: l.intervalo_envios_s,
    intervalo_toques_h: l.intervalo_toques_h,
    numeros_ignorados: l.numeros_ignorados ?? [],
  });
  return lido.success ? lido.data : CONFIG_PADRAO;
}

/** A configuração pode abordar alguém? Chave ligada, conexão e ao menos um diálogo. */
export function configPronta(c: ConfigDaAbordagem): boolean {
  return c.ligada && c.conexao_oficial_id !== null && c.dialogos.length > 0 && c.janela_fim > c.janela_inicio;
}

// ─── O aviso do WhatsApp ────────────────────────────────────────────────────

const participanteSchema = z.looseObject({
  id: z.string().optional(),
  pn: z.string().nullish(),
});
const avisoSchema = z.looseObject({
  type: z.string(),
  group: z.looseObject({ id: z.string() }),
  participants: z.array(participanteSchema).max(1000),
});

export interface MovimentoNoGrupo {
  tipo: "entrou" | "saiu";
  grupo: string;
  /** Só dígitos, como o WhatsApp mandou (o mesmo id da conversa que nascerá). */
  telefones: string[];
  /** Participantes sem telefone legível (só `@lid`): contados, não abordados. */
  semTelefone: number;
}

function digitosDeJid(jid: string | null | undefined): string | null {
  if (!jid) return null;
  const m = /^([0-9]{10,15})@(c\.us|s\.whatsapp\.net)$/.exec(jid.trim());
  return m ? m[1]! : null;
}

/**
 * O aviso `group.v2.participants` → quem entrou ou saiu, e de qual grupo.
 * Devolve `null` para tudo o que não é entrada/saída de um grupo legível.
 *
 * O telefone vem de `pn` (medido em produção: o WAHA manda `id = …@lid` e
 * `pn = …@c.us`) ou do próprio `id` quando ele já é `@c.us`.
 */
export function lerMovimento(payload: unknown): MovimentoNoGrupo | null {
  const lido = avisoSchema.safeParse(payload);
  if (!lido.success) return null;
  const tipo = lido.data.type === "join" ? "entrou" : lido.data.type === "leave" || lido.data.type === "remove" ? "saiu" : null;
  if (!tipo) return null;
  const grupo = lido.data.group.id.trim();
  if (!CHAT_ID_DE_GRUPO.test(grupo)) return null;
  const telefones = new Set<string>();
  let semTelefone = 0;
  for (const p of lido.data.participants) {
    const tel = digitosDeJid(p.pn) ?? digitosDeJid(p.id);
    if (tel) telefones.add(tel);
    else semTelefone += 1;
  }
  return { tipo, grupo, telefones: [...telefones], semTelefone };
}

/** Forma canônica, só dígitos: celular BR com o nono dígito; o resto como veio. */
export function telefoneCanonico(digitos: string): string {
  return canonicalPhoneBR(`+${digitos.replace(/\D/g, "")}`).replace(/\D/g, "");
}

/**
 * A chave que impede a segunda abordagem: HMAC-SHA-256 da forma canônica
 * (celular BR com o nono dígito), com uma chave derivada do segredo do
 * servidor. O mesmo número com ou sem o 9 dá o mesmo valor. SHA-256 puro seria
 * revertido por força bruta (o espaço de celulares é pequeno); com a chave do
 * servidor, quem lê o banco sem o servidor não volta ao número. Ainda assim é
 * dado PSEUDONIMIZADO, não anônimo.
 */
export function hashDoTelefone(digitos: string, segredo: string): string {
  if (!segredo) throw new Error("abordagem_sem_segredo");
  const chave = createHash("sha256").update(`abordagem-de-grupo:v1:${segredo}`).digest();
  return createHmac("sha256", chave).update(telefoneCanonico(digitos)).digest("hex");
}

/** O número está na lista de ignorados (equipe, administradores)? Considera o nono dígito. */
export function numeroIgnorado(digitos: string, ignorados: readonly string[]): boolean {
  const alvo = telefoneCanonico(digitos);
  return ignorados.some((n) => telefoneCanonico(n) === alvo);
}

// ─── A janela ───────────────────────────────────────────────────────────────

/**
 * AGORA está dentro da janela da organização? Hora de parede do fuso dela,
 * início inclusivo, fim exclusivo, e só nos dias escolhidos. Fuso inválido = fora.
 */
export function dentroDaJanela(agora: Date, fuso: string, c: Pick<ConfigDaAbordagem, "janela_inicio" | "janela_fim" | "dias">): boolean {
  try {
    const { hora } = partesNoFuso(agora, fuso);
    const dia = diaDaSemanaLocal(agora, fuso);
    return c.dias.includes(dia) && hora >= c.janela_inicio && hora < c.janela_fim;
  } catch {
    return false;
  }
}

/** Passou o espaço mínimo desde o último envio da organização? */
export function espacoCumprido(agora: Date, ultimoEnvio: Date | null, intervaloS: number): boolean {
  if (!ultimoEnvio) return true;
  return agora.getTime() - ultimoEnvio.getTime() >= intervaloS * 1000;
}

// ─── A próxima linha da fila ────────────────────────────────────────────────

export interface LinhaDaFila {
  toques: number;
  telefone: string | null;
  group_chat_id: string;
}

export interface ContextoDaLinha {
  config: ConfigDaAbordagem;
  /** Já existe contato com este número na organização (antes do 1º toque). */
  jaEContato: boolean;
  /** A pessoa escreveu depois do 1º toque. */
  respondeu: boolean;
  /** O contato está bloqueado ou pediu para parar (vale em todo toque). */
  bloqueado: boolean;
}

export type Decisao =
  | { faz: "enviar"; acao: "chat_add" | "dialog_execute"; dialogo: string; toque: number }
  | { faz: "parar"; estado: "descartada" | "respondeu" | "concluida"; motivo: MotivoDaParada | null };

/**
 * O que fazer com a linha que chegou a vez. A ordem das perguntas importa:
 * respondeu vence tudo (a IA já está na conversa); bloqueado (ou pediu para
 * parar) não recebe mais nada em toque nenhum; antes do 1º toque, quem já é
 * contato ou está na lista de ignorados nunca recebe nada.
 */
export function decidir(linha: LinhaDaFila, ctx: ContextoDaLinha): Decisao {
  const { config } = ctx;
  if (linha.toques > 0 && ctx.respondeu) return { faz: "parar", estado: "respondeu", motivo: null };
  if (ctx.bloqueado) return { faz: "parar", estado: "descartada", motivo: "bloqueado" };
  // Linha em andamento sempre tem o número (CHECK da 9049); sem ele não há a quem mandar.
  if (!linha.telefone || !SO_DIGITOS.test(linha.telefone)) {
    return { faz: "parar", estado: "descartada", motivo: null };
  }
  if (!config.grupos.includes(linha.group_chat_id)) {
    return { faz: "parar", estado: "descartada", motivo: "grupo_fora_da_lista" };
  }
  if (numeroIgnorado(linha.telefone, config.numeros_ignorados)) {
    return { faz: "parar", estado: "descartada", motivo: "numero_ignorado" };
  }
  if (linha.toques === 0 && ctx.jaEContato) return { faz: "parar", estado: "descartada", motivo: "ja_e_contato" };
  if (linha.toques >= config.dialogos.length) return { faz: "parar", estado: "concluida", motivo: null };
  return {
    faz: "enviar",
    acao: linha.toques === 0 ? "chat_add" : "dialog_execute",
    dialogo: linha.toques === 0 ? (config.dialogo_por_grupo[linha.group_chat_id] ?? config.dialogos[0]!) : config.dialogos[linha.toques]!,
    toque: linha.toques + 1,
  };
}

/** Depois de um toque bem-sucedido: o estado novo e quando sai o próximo. */
export function depoisDoToque(
  toque: number,
  agora: Date,
  config: Pick<ConfigDaAbordagem, "dialogos" | "intervalo_toques_h">,
): { estado: "em_sequencia" | "concluida"; proximo: Date | null } {
  if (toque >= config.dialogos.length) return { estado: "concluida", proximo: null };
  return { estado: "em_sequencia", proximo: new Date(agora.getTime() + config.intervalo_toques_h * 3_600_000) };
}
