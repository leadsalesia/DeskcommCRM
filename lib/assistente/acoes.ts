/**
 * PC-107 — a LISTA FECHADA do que o assistente interno pode fazer.
 *
 * Duas formas da mesma ação:
 *   - `acaoDoModelo`: o que a IA escreve. Nunca leva id do banco: usa os apelidos
 *     curtos do contexto (`E3`, `P1`, `G2`), e `resolverAcao` os troca pelos ids
 *     que o SERVIDOR leu da organização da sessão. Apelido inventado é recusado;
 *   - `AcaoPronta`: o que fica guardado, vira a prévia (`desenho.ts`) e é
 *     executado (`executar.ts`) depois do "Confirmar" da pessoa.
 *
 * Função nova do CRM nasce FORA daqui. De propósito não estão na lista: prompt e
 * modelo da IA que atende, cobrança, chaves, usuários, apagar qualquer coisa,
 * mensagem para um cliente específico e envio para outro sistema.
 */
import { z } from "zod";

import type { CreateAutomationRuleInput } from "@/lib/schemas/webhooks";

import type { RegraDescrita } from "./descrever-regra";

/** Os gatilhos oferecidos. Os que faltam pedem configuração que não cabe numa conversa curta. */
export const GATILHOS = [
  "lead.created",
  "lead.stage_changed",
  "lead.won",
  "lead.lost",
  "lead.tag_added",
  "appointment.created",
  "appointment.confirmed",
  "appointment.rescheduled",
  "appointment.cancelled",
  "appointment.completed",
  "appointment.no_show",
  "lead.stage_stale",
  "lead.silent_for",
] as const;
export type GatilhoDoAssistente = (typeof GATILHOS)[number];

const apelido = (letra: string, oQue: string) =>
  z.string().regex(new RegExp(`^${letra}\\d{1,3}$`)).describe(`Apelido ${oQue}, como está na lista (ex.: ${letra}1).`);

const passo = z.discriminatedUnion("faz", [
  z.object({ faz: z.literal("mover_para_etapa"), etapa: apelido("E", "da etapa") }),
  z.object({ faz: z.literal("colocar_etiqueta"), etiqueta: z.string().trim().min(1).max(60) }),
  z.object({ faz: z.literal("tirar_etiqueta"), etiqueta: z.string().trim().min(1).max(60) }),
  z.object({
    faz: z.literal("criar_tarefa"),
    titulo: z.string().trim().min(1).max(200),
    prazo_em_dias: z.number().int().min(0).max(365),
    para: apelido("P", "da pessoa").optional().describe("Sem isto, vai para o responsável do card. Obrigatório nos gatilhos de reunião."),
  }),
  z.object({ faz: z.literal("passar_para"), pessoa: apelido("P", "da pessoa") }),
  z.object({
    faz: z.literal("mandar_whatsapp"),
    numero: apelido("N", "do número"),
    texto: z.string().trim().min(1).max(2000).describe("O texto EXATO que o cliente recebe. {{primeiro_nome}} vira o primeiro nome dele; é a única marcação aceita, além de {{nome}}."),
  }),
]);

const quando = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  .describe("Data e hora de Brasília da empresa, AAAA-MM-DD HH:MM.");

export const acaoDoModelo = z.discriminatedUnion("tipo", [
  z.object({
    tipo: z.literal("criar_automacao"),
    nome: z.string().trim().min(3).max(80),
    quando: z.enum(GATILHOS),
    entrar_na_etapa: apelido("E", "da etapa").optional().describe("Só com lead.stage_changed ou lead.stage_stale: qual etapa."),
    no_funil: apelido("F", "do funil").optional().describe("Só cards deste funil. Obrigatório com lead.silent_for quando manda WhatsApp."),
    com_a_etiqueta: z.string().trim().min(1).max(60).optional().describe("Só com lead.tag_added: qual etiqueta."),
    dias: z.number().int().min(1).max(365).optional().describe("Obrigatório com lead.stage_stale e lead.silent_for."),
    faz: z.array(passo).min(1).max(5),
  }),
  z.object({ tipo: z.literal("ligar_automacao"), automacao: apelido("A", "da automação"), ligar: z.boolean() }),
  z.object({ tipo: z.literal("mover_card"), card: apelido("C", "do card"), etapa: apelido("E", "da etapa") }),
  z.object({
    tipo: z.literal("mudar_card"),
    card: apelido("C", "do card"),
    colocar_etiquetas: z.array(z.string().trim().min(1).max(60)).max(5).optional(),
    tirar_etiquetas: z.array(z.string().trim().min(1).max(60)).max(5).optional(),
    responsavel: apelido("P", "da pessoa").optional(),
    campos: z.array(z.object({ campo: apelido("K", "do campo"), valor: z.string().trim().max(500).describe("No formato que a lista de campos diz. Vazio limpa o campo.") })).max(6).optional(),
  }),
  z.object({
    tipo: z.literal("criar_tarefa"),
    titulo: z.string().trim().min(1).max(200),
    detalhes: z.string().trim().max(1000).optional(),
    prazo: quando.optional(),
    para: apelido("P", "da pessoa").optional(),
    card: apelido("C", "do card").optional(),
  }),
  z.object({
    tipo: z.literal("postar_no_grupo"),
    grupos: z.array(apelido("G", "do grupo")).min(1).max(10),
    enviar_em: quando,
    repetir_nos_dias: z.array(z.number().int().min(0).max(6)).max(7).optional().describe("0 = domingo … 6 = sábado. Sem isto, sai uma vez só."),
    texto: z.string().trim().min(1).max(4000).optional().describe("O texto EXATO da mensagem. Não use junto com enquete."),
    enquete: z
      .object({ pergunta: z.string().trim().min(3).max(250), opcoes: z.array(z.string().trim().min(1).max(100)).min(2).max(10) })
      .optional(),
    marcar_todos: z.boolean().optional(),
  }),
  z.object({
    tipo: z.literal("fechar_agenda"),
    dia: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    das: z.string().regex(/^\d{2}:\d{2}$/).optional().describe("Sem das e ate, fecha o dia inteiro."),
    ate: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    pessoa: apelido("P", "da pessoa").optional().describe("Sem isto, é a agenda de quem está pedindo."),
    motivo: z.string().trim().max(200).optional(),
  }),
]);
export type AcaoDoModelo = z.infer<typeof acaoDoModelo>;

export type AcaoPronta =
  | { tipo: "criar_automacao"; corpo: CreateAutomationRuleInput; rotulos: { quando: string; vale_para: string | null; faz: PassoDescrito[] } }
  | { tipo: "ligar_automacao"; regra_id: string; nome: string; ligar: boolean; retrato: string; regra: GatilhoDaRegra; descricao: RegraDescrita }
  | { tipo: "mover_card"; lead_id: string; card: string; de: { id: string; nome: string }; para: { id: string; nome: string; fecha: "ganho" | null } }
  | { tipo: "mudar_card"; lead_id: string; card: string; mudar: CamposDoCard; antes: CamposDoCard; linhas: Array<{ campo: string; de: string; para: string }> }
  | { tipo: "criar_tarefa"; corpo: { title: string; description?: string; due_date?: string; assigned_to?: string; lead_id?: string }; para: string; card?: string; prazo?: string }
  | {
      tipo: "postar_no_grupo";
      corpo: Record<string, unknown>;
      /** Preenchida quando a enquete ainda não está no cadastro: é criada junto, no "Confirmar". */
      enquete_nova?: { codigo: string; pergunta: string; opcoes: string[] };
      grupos: string[];
      quando: string;
      /** Só com repetição: os dias, a hora, quantas vezes sai e até quando. */
      repete: { dias: string; vezes: number; ate: string } | null;
      /** O texto como sai, já com o "@all" que o envio acrescenta. */
      texto?: string;
      enquete?: { pergunta: string; opcoes: string[] };
      /** As opções de uma enquete de campanha que põem quem vota na fila de contato no privado. */
      chamam: string[];
      marcar_todos: boolean;
    }
  | { tipo: "fechar_agenda"; corpo: { exception_date: string; user_id: string; start_minute: number; end_minute: number; reason?: string }; pessoa: string; dia: string; horario: string; marcados: number }
  | { tipo: "chamar_o_time"; resumo: string; time_faz: string; eu_faco: string | null; escritorio: string };

export interface GatilhoDaRegra {
  trigger_event: string;
  trigger_config: Record<string, unknown> | null;
}
export type TipoDeAcao = AcaoPronta["tipo"];
export interface CamposDoCard {
  tags?: string[];
  owner_user_id?: string | null;
  custom_fields?: Record<string, unknown>;
}
export interface PassoDescrito {
  frase: string;
  destaque?: string;
  /** Texto que uma pessoa de fora vai receber: aparece inteiro na prévia. */
  mensagem?: string;
}
