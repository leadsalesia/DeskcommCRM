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

import { CHAT_ID_DE_GRUPO, lerConfig } from "./regras";

export const TABELA_DAS_VISTAS = "enquetes_vistas";

/** Quem postou, do ponto de vista do grupo (espelha o CHECK da migration 9071). */
export const AUTORES_DA_ENQUETE = ["proprio", "administrador", "participante", "nao_confirmado"] as const;
export type AutorDaEnquete = (typeof AUTORES_DA_ENQUETE)[number];

/** O WhatsApp aceita 12 opções de até 100 caracteres e pergunta de até 255. */
const MAX_OPCOES = 12;
const opcaoVistaSchema = z.strictObject({ valor: z.string().trim().min(1).max(100), chamar: z.boolean() });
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

const SINAL_DE_RECUSA = /^[\s\p{P}]*(?:❌|✖|✗|✘|🚫|⛔|👎|🙅)/u;
/** Recusa no COMEÇO da opção, já sem acento, sem caixa e sem emoji. */
const COMECO_DE_RECUSA =
  /^(?:(?:ainda|agora|hoje|no momento|por enquanto|por ora) )?nao\b|^(?:nunca|nenhum|nenhuma|dispenso|sem interesse|prefiro (?:pagar|esperar|particular|nao)|(?:vou|quero) (?:esperar|pagar particular)|particular|(?:so|apenas) (?:olhando|acompanhando|observando)|mais (?:pra|para) frente|outra hora|depois|deixa (?:pra|para) depois)\b/;
/** "Não sei se tenho direito" é dúvida, não recusa. */
const DUVIDA = /^(?:ainda )?nao (?:sei|entendi|entendo|conheco|conhecia|sabia|tenho certeza)\b/;

/**
 * A opção é uma recusa? Regra de texto, sem IA: na dúvida responde `false` (a
 * pessoa é chamada), porque a tela mostra a opção e deixa desligar, e o voto que
 * ninguém atende não aparece em lugar nenhum.
 */
export function pareceRecusa(opcao: string): boolean {
  if (SINAL_DE_RECUSA.test(opcao)) return true;
  const texto = normalizarTexto(opcao.replace(/[^\p{L}\p{N}\s]/gu, " "));
  if (DUVIDA.test(texto)) return false;
  return COMECO_DE_RECUSA.test(texto);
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
    .map((o) => txt(obj(o)?.optionName)?.slice(0, 100) ?? null)
    .filter((o): o is string => o !== null)
    .slice(0, MAX_OPCOES);
  if (opcoes.length === 0) return null;
  const autor = p.fromMe === true ? null : (txt(p.participant) ?? txt(p.author));
  if (p.fromMe !== true && !autor) return null;
  return { grupo, mensagem: id, autor, pergunta: txt(enquete.name)?.slice(0, 300) ?? null, opcoes };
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

/** Esta mensagem saiu pela agenda dos grupos do CRM? Então quem manda é o cadastro. */
export async function postadaPelaAgenda(admin: SupabaseClient, org: string, grupo: string, mensagem: string): Promise<boolean> {
  const { data, error } = await admin
    .from("agenda_grupos_postagens")
    .select("id")
    .eq("organization_id", org)
    .eq("group_chat_id", grupo)
    .eq("mensagem_id", mensagem)
    .limit(1);
  if (error) throw new Error(`postagens ilegíveis (${error.code ?? "sem_codigo"})`);
  return (data ?? []).length > 0;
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
 * postou só é perguntado ao canal quando ainda não se sabe. O que a empresa já
 * trocou na tela nunca é desfeito: opção conhecida fica como está.
 */
export async function guardarVista(admin: SupabaseClient, p: Guardar): Promise<EnqueteVista | null> {
  const { org, enquete } = p;
  const novas = enquete.opcoes.map((valor) => ({ valor, chamar: !pareceRecusa(valor) }));
  let atual = await acharVista(admin, org, enquete.grupo, enquete.mensagem);
  if (!atual) {
    const autor = await papelDoAutor(enquete.grupo, enquete.autor, p.lerAdministradores);
    const { error } = await admin.from(TABELA_DAS_VISTAS).upsert(
      {
        organization_id: org,
        channel_session_id: p.sessaoId,
        group_chat_id: enquete.grupo,
        mensagem_id: enquete.mensagem,
        pergunta: enquete.pergunta,
        opcoes: novas,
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
    atual.autor === "nao_confirmado" ? await papelDoAutor(enquete.grupo, enquete.autor, p.lerAdministradores) : atual.autor;
  const pergunta = atual.pergunta ?? enquete.pergunta;
  if (faltam.length === 0 && autor === atual.autor && pergunta === atual.pergunta) return atual;
  const opcoes = [...atual.opcoes, ...faltam].slice(0, MAX_OPCOES);
  const { error } = await admin
    .from(TABELA_DAS_VISTAS)
    .update({ opcoes, autor, pergunta })
    .eq("organization_id", org)
    .eq("id", atual.id);
  if (error) throw new Error(`enquete vista não atualizada (${error.code ?? "sem_codigo"})`);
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
    if (await postadaPelaAgenda(admin, org, enquete.grupo, enquete.mensagem)) return null;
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
