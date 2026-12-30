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

/**
 * Como a IA chama quem entrou, votou ou interagiu (PC-092):
 * - `conexao_externa` (o de sempre): o diálogo da plataforma de atendimento
 *   externo, pela conexão oficial dela;
 * - `canal_proprio`: um número desta organização no CRM — oficial (modelo
 *   aprovado da Meta) ou o próprio número de QR (texto) —, pela porta de saída
 *   de toda mensagem. As mensagens de cada toque ficam em
 *   `mensagens_canal_proprio`, e `limite_diario` segura quantos 1ºs toques
 *   saem por dia.
 */
export const MODOS = ["conexao_externa", "canal_proprio"] as const;
export type ModoDaAbordagem = (typeof MODOS)[number];
export const MAX_MENSAGENS = 5;
export const LIMITE_DIARIO_PADRAO = 30;

export const mensagemDoCanalProprioSchema = z.union([
  z.strictObject({ texto: z.string().trim().min(1).max(1000) }),
  z.strictObject({
    modelo: z.string().trim().min(1).max(512),
    idioma: z.string().trim().min(2).max(16),
    valores: z.record(z.string(), z.string().max(500)).optional(),
  }),
]);
export type MensagemDoCanalProprio = z.infer<typeof mensagemDoCanalProprioSchema>;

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
  // Opcionais na ENTRADA: a tela antiga não os manda, e salvar por ela não pode
  // apagar o modo escolhido. Quem lê recebe sempre preenchido (`lerConfig`).
  modo: z.enum(MODOS).optional(),
  canal_proprio_id: z.string().uuid().nullable().optional(),
  mensagens_canal_proprio: z.array(mensagemDoCanalProprioSchema).max(MAX_MENSAGENS).optional(),
  limite_diario: z.number().int().min(1).max(500).optional(),
  // PC-124: enquete que ninguém cadastrou também chama; e, em voto NOVO, quantos
  // dias depois da última mensagem quem já recebeu a sequência volta (`null` = nunca).
  chama_sem_cadastro: z.boolean().optional(),
  rechama_apos_dias: z.number().int().min(1).max(90).nullable().optional(),
  // A sequência de quem é chamado DE NOVO: diálogos (conexão externa) ou
  // mensagens (número próprio). Vazia = ninguém é chamado de novo.
  dialogos_rechamada: z.array(z.string().trim().regex(ID_DE_DIALOGO)).max(MAX_DIALOGOS).optional(),
  mensagens_rechamada: z.array(mensagemDoCanalProprioSchema).max(MAX_MENSAGENS).optional(),
  /** Horas entre um toque e o seguinte da segunda chamada (PC-125); `null` = as mesmas da primeira. */
  intervalo_rechamada_h: z.number().int().min(12).max(168).nullable().optional(),
});
type EntradaDaConfig = z.infer<typeof configSchema>;
export type ConfigDaAbordagem = EntradaDaConfig &
  Required<
    Pick<
      EntradaDaConfig,
      | "modo"
      | "canal_proprio_id"
      | "mensagens_canal_proprio"
      | "limite_diario"
      | "chama_sem_cadastro"
      | "rechama_apos_dias"
      | "dialogos_rechamada"
      | "mensagens_rechamada"
      | "intervalo_rechamada_h"
    >
  >;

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
  modo: "conexao_externa",
  canal_proprio_id: null,
  mensagens_canal_proprio: [],
  limite_diario: LIMITE_DIARIO_PADRAO,
  chama_sem_cadastro: false,
  rechama_apos_dias: null,
  dialogos_rechamada: [],
  mensagens_rechamada: [],
  intervalo_rechamada_h: null,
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
    modo: l.modo ?? undefined,
    canal_proprio_id: l.canal_proprio_id ?? null,
    mensagens_canal_proprio: l.mensagens_canal_proprio ?? [],
    limite_diario: l.limite_diario ?? undefined,
    chama_sem_cadastro: l.chama_sem_cadastro ?? undefined,
    rechama_apos_dias: l.rechama_apos_dias ?? null,
    dialogos_rechamada: l.dialogos_rechamada ?? [],
    mensagens_rechamada: l.mensagens_rechamada ?? [],
    intervalo_rechamada_h: l.intervalo_rechamada_h ?? null,
  });
  if (!lido.success) return CONFIG_PADRAO;
  return {
    ...lido.data,
    modo: lido.data.modo ?? "conexao_externa",
    canal_proprio_id: lido.data.canal_proprio_id ?? null,
    mensagens_canal_proprio: lido.data.mensagens_canal_proprio ?? [],
    limite_diario: lido.data.limite_diario ?? LIMITE_DIARIO_PADRAO,
    chama_sem_cadastro: lido.data.chama_sem_cadastro ?? false,
    rechama_apos_dias: lido.data.rechama_apos_dias ?? null,
    dialogos_rechamada: lido.data.dialogos_rechamada ?? [],
    mensagens_rechamada: lido.data.mensagens_rechamada ?? [],
    intervalo_rechamada_h: lido.data.intervalo_rechamada_h ?? null,
  };
}

/**
 * A configuração com o ROTEIRO desta pessoa: quem é chamado de novo (PC-124)
 * recebe a sequência própria, nunca a primeira outra vez, sem o diálogo por grupo
 * (que é de boas-vindas) e no espaço próprio dela, se a empresa escolheu um
 * (PC-125). Tudo o mais vale igual, inclusive os dias e o horário de envio.
 */
export function roteiroDaPessoa(c: ConfigDaAbordagem, rechamada: boolean): ConfigDaAbordagem {
  if (!rechamada) return c;
  return {
    ...c,
    dialogos: c.dialogos_rechamada,
    mensagens_canal_proprio: c.mensagens_rechamada,
    dialogo_por_grupo: {},
    intervalo_toques_h: c.intervalo_rechamada_h ?? c.intervalo_toques_h,
  };
}

/** Entre duas SEGUNDAS chamadas da mesma pessoa: quem vota toda semana não recebe as mesmas mensagens toda semana. */
export const DIAS_ENTRE_SEGUNDAS_CHAMADAS = 30;

/** Depois de quantos dias um voto novo chama de novo; `null` = nunca (sem prazo ou sem sequência própria). */
export function prazoParaRechamar(c: ConfigDaAbordagem): number | null {
  return c.rechama_apos_dias !== null && passosDaSequencia(roteiroDaPessoa(c, true)) > 0 ? c.rechama_apos_dias : null;
}

/** Quantos toques a sequência tem, no modo em vigor. */
export function passosDaSequencia(c: Pick<ConfigDaAbordagem, "modo" | "dialogos" | "mensagens_canal_proprio">): number {
  return c.modo === "canal_proprio" ? c.mensagens_canal_proprio.length : c.dialogos.length;
}

/** A configuração pode abordar alguém? Chave ligada, o meio de chamar escolhido e ao menos um toque. */
export function configPronta(c: ConfigDaAbordagem): boolean {
  const meio = c.modo === "canal_proprio" ? c.canal_proprio_id !== null : c.conexao_oficial_id !== null;
  return c.ligada && meio && passosDaSequencia(c) > 0 && c.janela_fim > c.janela_inicio;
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
  | { faz: "enviar"; acao: "mensagem"; mensagem: MensagemDoCanalProprio; toque: number }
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
  // A sequência desta pessoa foi esvaziada depois que ela entrou na fila.
  if (linha.toques === 0 && passosDaSequencia(config) === 0) return { faz: "parar", estado: "descartada", motivo: "sem_configuracao" };
  if (linha.toques >= passosDaSequencia(config)) return { faz: "parar", estado: "concluida", motivo: null };
  if (config.modo === "canal_proprio") {
    return { faz: "enviar", acao: "mensagem", mensagem: config.mensagens_canal_proprio[linha.toques]!, toque: linha.toques + 1 };
  }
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
  config: Pick<ConfigDaAbordagem, "modo" | "dialogos" | "mensagens_canal_proprio" | "intervalo_toques_h">,
): { estado: "em_sequencia" | "concluida"; proximo: Date | null } {
  if (toque >= passosDaSequencia(config)) return { estado: "concluida", proximo: null };
  return { estado: "em_sequencia", proximo: new Date(agora.getTime() + config.intervalo_toques_h * 3_600_000) };
}
