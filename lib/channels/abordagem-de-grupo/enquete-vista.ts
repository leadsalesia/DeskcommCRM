/**
 * A ENQUETE QUE NINGUÉM CADASTROU (PC-124).
 *
 * O PC-086 só chama quem vota numa opção cadastrada na tela. A enquete postada
 * direto no celular ficava de fora, e quem votava nela nunca era chamado. Com a
 * chave da organização (`abordagem_grupo_config.chama_sem_cadastro`, desligada
 * de fábrica), o CRM reconhece sozinho a enquete postada num grupo da lista da
 * abordagem e guarda uma linha em `enquetes_vistas`: a pergunta, as opções e,
 * por opção, se a IA chama quem votar nela.
 *
 * - Só vale a enquete do PRÓPRIO número que observa o grupo ou de um
 *   ADMINISTRADOR do grupo. Num grupo aberto qualquer participante posta
 *   enquete, e ela não pode fazer a empresa chamar ninguém.
 * - Opção que é recusa ("não", "agora não", "prefiro particular") nasce sem
 *   chamar; o resto nasce chamando. A tela mostra e deixa trocar.
 * - Enquete postada pela agenda do CRM ou cadastrada segue o cadastro: nada
 *   daqui vale para ela.
 *
 * O voto chega cifrado e só abre com a mensagem original da enquete: se o
 * número não estava conectado quando ela foi postada, o canal avisa
 * `poll.vote.failed`, sem opção, e não há o que ler.
 *
 * LGPD: a linha guarda o texto da enquete e o PAPEL de quem postou, nunca quem
 * postou nem quem votou. Nada disso vai para o log.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { logger } from "@/lib/logger";

import { pedirRecuperacao } from "./pedido-de-releitura";
import { CHAT_ID_DE_GRUPO, lerConfig } from "./regras";

export const TABELA_DAS_VISTAS = "enquetes_vistas";

/** Quem postou, do ponto de vista do grupo (espelha o CHECK da migration 9071). */
export const AUTORES_DA_ENQUETE = ["proprio", "administrador", "participante", "nao_confirmado"] as const;
export type AutorDaEnquete = (typeof AUTORES_DA_ENQUETE)[number];

/** O WhatsApp aceita 12 opções de até 100 caracteres (emoji conta um; aqui, até dois) e pergunta de até 255. */
const MAX_OPCOES = 12;
const opcaoVistaSchema = z.strictObject({ valor: z.string().trim().min(1).max(200), chamar: z.boolean() });
export type OpcaoVista = z.infer<typeof opcaoVistaSchema>;
export const opcoesVistasSchema = z.array(opcaoVistaSchema).max(MAX_OPCOES);

export interface EnqueteVista {
  id: string;
  group_chat_id: string;
  mensagem_id: string;
  pergunta: string | null;
  opcoes: OpcaoVista[];
  autor: AutorDaEnquete;
}

/** Os administradores do grupo (jids `@lid` e de telefone), ou `null` quando o canal não soube dizer. */
export type LeitorDeAdministradores = (grupo: string) => Promise<ReadonlySet<string> | null>;

// ─── Puro ───────────────────────────────────────────────────────────────────

/** Comparação de opção e de pergunta: sem acento, sem caixa, espaços colapsados. */
export function normalizarTexto(texto: string): string {
  return texto.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** `true_<grupo>_<ID>_<participante>` → `<ID>`; o id já curto volta como está. */
export function idCurtoDaMensagem(id: string | null | undefined): string | null {
  const pedaco = (id ?? "").split("_").find((x) => x !== "" && x !== "true" && x !== "false" && !x.includes("@"));
  return pedaco && /^[A-Za-z0-9.-]{8,80}$/.test(pedaco) ? pedaco : null;
}

/** A opção como é guardada e comparada: até 100 caracteres, sem partir emoji ao meio. */
export function cortarOpcao(valor: string): string {
  return [...valor.trim()].slice(0, 100).join("").trim();
}

const SINAL_DE_RECUSA = /^[\s\p{P}]*(?:❌|✖|✗|✘|🚫|⛔|👎|🙅)/u;
/** Tudo abaixo lê a opção já sem acento, sem caixa, sem emoji e sem pontuação. */
/** "Não, mas quero saber mais", "não vejo a hora", "não quero esperar mais": começa com "não" e quer. */
const QUER_APESAR_DO_NAO =
  /\bmas (?:eu )?(?:quero|queria|gostaria|pretendo|vou|tenho (?:interesse|vontade))\b|\bnao (?:vou|quero|pretendo|posso) (?:mais )?(?:desistir|parar|perder|esperar)\b/;
/**
 * O que pode vir depois de "não quero" ou "não posso" para ainda ser recusa.
 * Listas FECHADAS: "não consigo trabalhar", "não quero pagar particular" e "não
 * tenho dinheiro" são de quem precisa de ajuda, não de quem a recusa.
 */
const TEMPO = "agora|hoje|ainda|no momento|por enquanto|por ora|(?:este|esse|neste|nesse) (?:ano|mes|momento)|obrigad[oa]";
const COISA = "mais|nada|isso|nisso|disso|comecar|fazer|operar|participar|continuar|seguir|saber";
const NAO_QUER = new RegExp(
  "^(?:(?:eu|ainda|agora|hoje|no momento|por enquanto|por ora|acho que|infelizmente|entao|obrigad[oa]) )*nao(?:" +
    `(?: (?:${TEMPO}))*` +
    `| (?:eu )?(?:quero|queria|vou|pretendo|preciso|gostaria|desejo|penso|aceito|me interessa|e (?:para|pra) mim|faz sentido|da)(?: (?:${TEMPO}|${COISA}))*` +
    `| (?:eu )?(?:posso|consigo)(?: (?:${TEMPO}|participar|falar))*` +
    // Estas dizem não com qualquer final.
    "| (?:eu )?(?:tenho (?:interesse|vontade)|estou interessad[oa])\\b.*" +
    "| (?:me (?:chame|chamem|ligue|liguem|mande|mandem|procure|procurem|perturbe|incomode)|(?:quero|desejo|aceito|gostaria de)(?: receber)? (?:contato|ligacao|ligacoes|mensagem|mensagens))\\b.*" +
    "| (?:vou|quero|pretendo) (?:fazer|operar|entrar com) (?:a|as|o|os|nenhum|nenhuma|cirurgia|cirurgias|processo|pedido)\\b(?!.*\\b(?:sem|sozinh[oa]|particular)\\b).*" +
    ")$",
);
/** "Quero não"; "não, já fiz"; "não, já tenho advogado". */
const NAO_COM_MOTIVO =
  /^(?:quero|posso|vou) nao$|^nao (?:eu )?ja (?:fiz|operei|fui operad[oa]|fechei|contratei|resolvi|consegui|tenho advogad[oa]|sou cliente)\b/;
/** "Não, vou esperar": é a pontuação que separa de "não vou esperar mais". */
const NAO_PAUSA_ESPERAR = /^[^\p{L}]*nao\s*[,.;:–—-]+\s*(?:eu )?(?:vou|prefiro|quero) (?:esperar|aguardar|pensar)\b/u;
const QUERO_MAS_NAO = new RegExp(`\\bmas (?:(?:${TEMPO}) )*nao(?: (?:posso|consigo|vou))?(?: (?:${TEMPO}))*$`);
const OUTRA_RECUSA =
  /^(?:(?:nunca|nenhum|nenhuma|depois|particular|outra hora|talvez depois|mais tarde)$|(?:nunca (?:quis|quero|vou)|nenhuma? (?:d[aeo]s?|delas|deles|opcao|alternativa)|sem interesse|desisti|dispenso|ja sou cliente|prefiro nao|(?:prefiro|quero|vou|pretendo)(?: (?:fazer|pagar|ir))?(?: (?:no|pelo|por|de))? particular|(?:prefiro|quero|vou) (?:esperar|aguardar)|(?:so|apenas|estou so) (?:olhando|acompanhando|observando|curios[oa])|mais (?:pra|para|a) frente|depois (?:eu )?(?:vejo|penso|decido|falo|respondo)|nao (?:so|apenas) (?:olhando|acompanhando|observando)|nao quero ser (?:chamad[oa]|contatad[oa])|deixa (?:pra|para) depois)\b)/;

/**
 * A opção é uma recusa? Regra de texto, sem IA: na dúvida responde `false` (a
 * pessoa é chamada), porque a tela mostra a opção e deixa desligar, e o voto que
 * ninguém atende não aparece em lugar nenhum.
 */
export function pareceRecusa(opcao: string): boolean {
  if (SINAL_DE_RECUSA.test(opcao) || NAO_PAUSA_ESPERAR.test(normalizarTexto(opcao))) return true;
  const texto = normalizarTexto(opcao.replace(/[^\p{L}\p{N}\s]/gu, " "));
  if (QUER_APESAR_DO_NAO.test(texto)) return false;
  return NAO_QUER.test(texto) || NAO_COM_MOTIVO.test(texto) || QUERO_MAS_NAO.test(texto) || OUTRA_RECUSA.test(texto);
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function txt(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export interface EnquetePostada {
  grupo: string;
  mensagem: string;
  /** `null` = o próprio número. */
  autor: string | null;
  pergunta: string | null;
  opcoes: string[];
}

function cortarPergunta(pergunta: string | null): string | null {
  return pergunta === null ? null : [...pergunta].slice(0, 300).join("");
}

/** O aviso `message`/`message.any` → a enquete postada num grupo, ou `null`. */
export function lerEnquetePostada(payload: unknown): EnquetePostada | null {
  const p = obj(payload);
  const mensagem = obj(obj(p?._data)?.message);
  if (!p || !mensagem) return null;
  // O NOWEB manda `pollCreationMessage`, `…V2` ou `…V3` conforme o aparelho de quem postou.
  const chave = Object.keys(mensagem).find((k) => /^pollCreationMessage(?:V\d+)?$/.test(k));
  const enquete = chave ? obj(mensagem[chave]) : null;
  if (!enquete) return null;
  const grupo = [p.to, p.from].map(txt).find((c) => c !== null && CHAT_ID_DE_GRUPO.test(c)) ?? null;
  const id = idCurtoDaMensagem(txt(p.id));
  if (!grupo || !id) return null;
  const opcoes = (Array.isArray(enquete.options) ? enquete.options : [])
    .map((o) => cortarOpcao(txt(obj(o)?.optionName) ?? ""))
    .filter((o) => o !== "")
    .slice(0, MAX_OPCOES);
  if (opcoes.length === 0) return null;
  const autor = p.fromMe === true ? null : (txt(p.participant) ?? txt(p.author));
  if (p.fromMe !== true && !autor) return null;
  return { grupo, mensagem: id, autor, pergunta: cortarPergunta(txt(enquete.name)), opcoes };
}

// ─── Banco ──────────────────────────────────────────────────────────────────

async function papelDoAutor(grupo: string, autor: string | null, lerAdministradores?: LeitorDeAdministradores): Promise<AutorDaEnquete> {
  if (autor === null) return "proprio";
  const administradores = lerAdministradores ? await lerAdministradores(grupo).catch(() => null) : null;
  if (!administradores) return "nao_confirmado";
  return administradores.has(autor) ? "administrador" : "participante";
}

const COLUNAS = "id, group_chat_id, mensagem_id, pergunta, opcoes, autor";

function lerLinha(linha: unknown): EnqueteVista | null {
  const l = obj(linha);
  if (!l) return null;
  const autor = z.enum(AUTORES_DA_ENQUETE).catch("nao_confirmado").parse(l.autor);
  return { ...(l as unknown as EnqueteVista), autor, opcoes: opcoesVistasSchema.catch([]).parse(l.opcoes) };
}

export async function acharVista(admin: SupabaseClient, org: string, grupo: string, mensagem: string): Promise<EnqueteVista | null> {
  const { data, error } = await admin
    .from(TABELA_DAS_VISTAS)
    .select(COLUNAS)
    .eq("organization_id", org)
    .eq("group_chat_id", grupo)
    .eq("mensagem_id", mensagem)
    .maybeSingle();
  if (error) throw new Error(`enquete vista ilegível (${error.code ?? "sem_codigo"})`);
  return lerLinha(data);
}

/** O papel de quem postou cada uma destas enquetes, para as que já têm linha. */
export async function papeisDasVistas(admin: SupabaseClient, org: string, mensagens: string[]): Promise<Map<string, AutorDaEnquete>> {
  if (mensagens.length === 0) return new Map();
  const { data, error } = await admin.from(TABELA_DAS_VISTAS).select("mensagem_id, autor").eq("organization_id", org).in("mensagem_id", mensagens);
  if (error) throw new Error(`enquetes vistas ilegíveis (${error.code ?? "sem_codigo"})`);
  return new Map(((data ?? []) as Array<{ mensagem_id: string; autor: AutorDaEnquete }>).map((v) => [v.mensagem_id, v.autor]));
}

/** Destas mensagens, as que saíram pela agenda dos grupos do CRM (nelas quem manda é o cadastro). */
export async function postadasPelaAgenda(admin: SupabaseClient, org: string, mensagens: string[]): Promise<Set<string>> {
  if (mensagens.length === 0) return new Set();
  const { data, error } = await admin.from("agenda_grupos_postagens").select("mensagem_id").eq("organization_id", org).in("mensagem_id", mensagens);
  if (error) throw new Error(`postagens ilegíveis (${error.code ?? "sem_codigo"})`);
  return new Set(((data ?? []) as Array<{ mensagem_id: string }>).map((p) => p.mensagem_id));
}

/** Esta mensagem saiu pela agenda dos grupos do CRM? */
export async function postadaPelaAgenda(admin: SupabaseClient, org: string, mensagem: string): Promise<boolean> {
  return (await postadasPelaAgenda(admin, org, [mensagem])).has(mensagem);
}

/** A mensagem original da enquete, se o arquivo de webhooks ainda a guarda. `id` é o do voto, inteiro. */
export async function enqueteDoArquivo(admin: SupabaseClient, org: string, id: string): Promise<EnquetePostada | null> {
  const { data, error } = await admin
    .from("webhook_events_log")
    .select("id, payload:payload_parsed->payload")
    .eq("organization_id", org)
    .eq("provider", "waha")
    .eq("external_id", id)
    .in("event_type", ["message", "message.any"])
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`enquete do arquivo ilegível (${error.code ?? "sem_codigo"})`);
  return lerEnquetePostada((data as { payload?: unknown } | null)?.payload);
}

interface Guardar {
  org: string;
  sessaoId: string;
  enquete: EnquetePostada;
  agora: Date;
  lerAdministradores?: LeitorDeAdministradores;
}

/**
 * Guarda a enquete (ou completa a que nasceu de um voto lido antes dela). Quem
 * postou só é perguntado ao canal quando ainda não se sabe; a do próprio número
 * vale mesmo que outro número do grupo a tenha visto antes. O que a empresa já
 * trocou na tela nunca é desfeito: opção conhecida fica como está. Papel
 * confirmado depois dos primeiros votos pede a releitura deles.
 */
export async function guardarVista(admin: SupabaseClient, p: Guardar): Promise<EnqueteVista | null> {
  const { org, enquete } = p;
  const unicas = new Map(enquete.opcoes.map(cortarOpcao).filter((v) => v !== "").map((v) => [normalizarTexto(v), v]));
  const novas = [...unicas.values()].map((valor) => ({ valor, chamar: !pareceRecusa(valor) }));
  let atual = await acharVista(admin, org, enquete.grupo, enquete.mensagem);
  if (!atual) {
    const autor = await papelDoAutor(enquete.grupo, enquete.autor, p.lerAdministradores);
    // O nome literal: a cerca que confere o ON CONFLICT com o banco lê o `.from("…")`.
    const { error } = await admin.from("enquetes_vistas").upsert(
      {
        organization_id: org,
        channel_session_id: p.sessaoId,
        group_chat_id: enquete.grupo,
        mensagem_id: enquete.mensagem,
        pergunta: enquete.pergunta,
        opcoes: novas.slice(0, MAX_OPCOES),
        autor,
        vista_em: p.agora.toISOString(),
      },
      { onConflict: "organization_id,group_chat_id,mensagem_id", ignoreDuplicates: true },
    );
    if (error) throw new Error(`enquete vista não gravada (${error.code ?? "sem_codigo"})`);
    atual = await acharVista(admin, org, enquete.grupo, enquete.mensagem);
    if (!atual) return null;
  }

  const conhecidas = new Set(atual.opcoes.map((o) => normalizarTexto(o.valor)));
  const faltam = novas.filter((o) => !conhecidas.has(normalizarTexto(o.valor)));
  const autor =
    atual.autor === "nao_confirmado" || enquete.autor === null
      ? await papelDoAutor(enquete.grupo, enquete.autor, p.lerAdministradores)
      : atual.autor;
  const pergunta = atual.pergunta ?? enquete.pergunta;
  if (faltam.length === 0 && autor === atual.autor && pergunta === atual.pergunta) return atual;
  const opcoes = [...atual.opcoes, ...faltam].slice(0, MAX_OPCOES);
  const { error } = await admin
    .from(TABELA_DAS_VISTAS)
    .update({ opcoes, autor, pergunta })
    .eq("organization_id", org)
    .eq("id", atual.id);
  if (error) throw new Error(`enquete vista não atualizada (${error.code ?? "sem_codigo"})`);
  if (!autorVale(atual.autor) && autorVale(autor)) await pedirRecuperacao(admin, org, p.agora);
  return { ...atual, opcoes, autor, pergunta };
}

/** A enquete desta pessoa faz a IA chamar alguém? */
export function autorVale(autor: AutorDaEnquete): boolean {
  return autor === "proprio" || autor === "administrador";
}

/**
 * Chamado pelo aviso de mensagem do canal: guarda a enquete postada num grupo
 * da lista, com as duas chaves ligadas. `null` quando nada foi escrito. Nunca
 * lança: o aviso já está no arquivo de webhooks.
 */
export async function registrarEnquetePostada(
  admin: SupabaseClient,
  sessao: { id: string; organization_id: string },
  payload: unknown,
  opcoes: { agora?: Date; lerAdministradores?: LeitorDeAdministradores } = {},
): Promise<EnqueteVista | null> {
  // Puro e barato, antes de qualquer consulta: este caminho vê TODA mensagem.
  const enquete = lerEnquetePostada(payload);
  if (!enquete) return null;
  const org = sessao.organization_id;
  try {
    const { data, error } = await admin.from("abordagem_grupo_config").select("*").eq("organization_id", org).maybeSingle();
    if (error) throw new Error(`configuração ilegível (${error.code ?? "sem_codigo"})`);
    const config = lerConfig(data);
    if (!config.ligada || !config.chama_sem_cadastro || !config.grupos.includes(enquete.grupo)) return null;
    if (await postadaPelaAgenda(admin, org, enquete.mensagem)) return null;
    const vista = await guardarVista(admin, {
      org,
      sessaoId: sessao.id,
      enquete,
      agora: opcoes.agora ?? new Date(),
      lerAdministradores: opcoes.lerAdministradores,
    });
    if (vista) logger.info("abordagem-de-grupo: enquete lida no grupo", { organization_id: org, autor: vista.autor, opcoes: vista.opcoes.length });
    return vista;
  } catch (err) {
    logger.warn("abordagem-de-grupo: enquete postada não guardada", {
      organization_id: org,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
