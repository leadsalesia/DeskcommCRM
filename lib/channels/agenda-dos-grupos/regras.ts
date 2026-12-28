/**
 * AGENDA DOS GRUPOS (PC-092, fase 1) — as regras puras.
 *
 * Uma postagem programada (texto ou enquete do cadastro) sai pelo número de QR
 * num grupo ligado da organização, na hora marcada, uma vez só. Aqui mora o que
 * não precisa de banco nem de rede:
 *
 *   - a configuração da organização (chave desligada de fábrica, ritmo por
 *     grupo, janela e dias no fuso dela);
 *   - o pedido de agendamento e a expansão da repetição semanal;
 *   - as recusas de horário (passado, mais de 60 dias, fora da janela) e de
 *     ritmo (mais postagens no mesmo grupo e no mesmo dia ou semana do que a
 *     organização permite).
 *
 * As recusas são frases para quem agendou: o conector da agência devolve a
 * frase ao Claude, e a tela a mostra.
 */
import { z } from "zod";

import { diaDaSemanaLocal, diaLocalISO, instanteDe, partesNoFuso } from "@/lib/agenda/fuso";

import { CHAT_ID_DE_GRUPO } from "../abordagem-de-grupo/regras";

/** Os tipos de postagem (o CHECK das migrations 9059 e 9069 tem os mesmos). */
export const TIPOS = ["texto", "enquete", "audio", "imagem", "video", "documento", "abrir_grupo", "fechar_grupo"] as const;
export type TipoDePostagem = (typeof TIPOS)[number];
/**
 * Os tipos que mudam QUEM ESCREVE no grupo (PC-108): abrir = todo mundo escreve,
 * fechar = só administradores. Não mandam mensagem: não levam conteúdo, não
 * marcam ninguém e não gastam o ritmo de postagens do grupo.
 */
export const TIPOS_DE_ACESSO: readonly TipoDePostagem[] = ["abrir_grupo", "fechar_grupo"];
export const mudaQuemEscreve = (t: string): boolean => (TIPOS_DE_ACESSO as readonly string[]).includes(t);
/** Os tipos que levam arquivo. */
export const TIPOS_DE_MIDIA: readonly TipoDePostagem[] = ["audio", "imagem", "video", "documento"];
export const ehMidia = (t: string): boolean => (TIPOS_DE_MIDIA as readonly string[]).includes(t);
/** Os tipos que sabem marcar o grupo inteiro (PC-102): a nota de voz e a enquete do WhatsApp não levam menção. */
export const TIPOS_QUE_MARCAM_TODOS: readonly TipoDePostagem[] = ["texto", "imagem", "video", "documento"];
export const podeMarcarTodos = (t: string): boolean => (TIPOS_QUE_MARCAM_TODOS as readonly string[]).includes(t);
/**
 * O texto (ou a legenda) da postagem que marca todos, com o "@all" à vista (PC-103).
 *
 * O WhatsApp só destaca e avisa como marcação quando o "@all" minúsculo está
 * escrito na mensagem; sem ele a marcação sai escondida e ninguém percebe. Quem
 * já escreveu não ganha outro. O sinal que acompanha a palavra é ligado por
 * `docker/waha/marcar-todos.cjs`, que usa a MESMA régua: mude as duas juntas.
 */
export function comArrobaAll(texto: string | null | undefined): string {
  const t = texto ?? "";
  if (/@all\b/.test(t)) return t;
  return t ? `${t}\n\n@all` : "@all";
}

/** O teto do arquivo (o WhatsApp aceita até 16 MB de mídia e 100 MB de documento; o servidor segura em 64 MB). */
export const TAMANHO_MAX_MIDIA = 64 * 1024 * 1024;
/** A pasta da organização no bucket privado. */
export const pastaDaAgenda = (org: string): string => `${org}/agenda-grupos/`;
const MIME = /^[a-z]+\/[a-zA-Z0-9.+-]+$/;

/** O tipo de postagem que um arquivo vira, pelo mime. Documento é o que não for áudio, imagem ou vídeo. */
export function tipoDoMime(mime: string): Extract<TipoDePostagem, "audio" | "imagem" | "video" | "documento"> {
  const m = mime.toLowerCase();
  if (m.startsWith("audio/")) return "audio";
  if (m.startsWith("image/")) return "imagem";
  if (m.startsWith("video/")) return "video";
  return "documento";
}

/** Os estados de uma postagem (o CHECK da migration 9059 tem os mesmos). */
export const STATUS = ["agendada", "enviando", "enviada", "falhou", "cancelada"] as const;
export type StatusDaPostagem = (typeof STATUS)[number];

export const UNIDADES = ["dia", "semana"] as const;
export type UnidadeDoRitmo = (typeof UNIDADES)[number];

/** Até quantos dias à frente se programa (igual à mensagem agendada). */
export const DIAS_A_FRENTE = 60;
/** Teto de grupos num pedido. */
export const MAX_GRUPOS_POR_PEDIDO = 30;
/** Teto de postagens geradas por um pedido (grupos × repetições). */
export const MAX_POSTAGENS_POR_PEDIDO = 500;
/** Uma postagem presa em `enviando` além disto vira `falhou` (nunca reenvia). */
export const ENVIANDO_PRESO_MIN = 10;
export const FUSO_PADRAO = "America/Sao_Paulo";

export const configSchema = z
  .strictObject({
    ligada: z.boolean(),
    ritmo_unidade: z.enum(UNIDADES),
    ritmo_maximo: z.number().int().min(1).max(7),
    janela_inicio: z.number().int().min(0).max(23),
    janela_fim: z.number().int().min(1).max(24),
    dias: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    gatilho_resposta: z.boolean().default(false),
    gatilho_reacao: z.boolean().default(false),
  })
  .refine((c) => c.janela_fim > c.janela_inicio, { message: "O fim do horário precisa ser depois do início." })
  .refine((c) => c.ritmo_unidade === "semana" || c.ritmo_maximo <= 5, { message: "Por dia, no máximo 5 postagens." });
export type ConfigDaAgenda = z.infer<typeof configSchema>;

export const CONFIG_PADRAO: ConfigDaAgenda = {
  ligada: false,
  ritmo_unidade: "dia",
  ritmo_maximo: 2,
  janela_inicio: 8,
  janela_fim: 20,
  dias: [1, 2, 3, 4, 5, 6],
  gatilho_resposta: false,
  gatilho_reacao: false,
};

/** A linha do banco (ou nada) como configuração válida; o que não valer, vale o padrão. */
export function lerConfig(linha: unknown): ConfigDaAgenda {
  if (!linha || typeof linha !== "object") return { ...CONFIG_PADRAO };
  const l = linha as Record<string, unknown>;
  const candidato = {
    ligada: l.ligada === true,
    ritmo_unidade: l.ritmo_unidade,
    ritmo_maximo: l.ritmo_maximo,
    janela_inicio: l.janela_inicio,
    janela_fim: l.janela_fim,
    dias: l.dias,
    gatilho_resposta: l.gatilho_resposta === true,
    gatilho_reacao: l.gatilho_reacao === true,
  };
  const lido = configSchema.safeParse(candidato);
  return lido.success
    ? lido.data
    : { ...CONFIG_PADRAO, ligada: candidato.ligada, gatilho_resposta: candidato.gatilho_resposta, gatilho_reacao: candidato.gatilho_reacao };
}

const HORA = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const CODIGO_DA_ENQUETE = /^[a-z0-9_-]{1,40}$/;

export const pedidoSchema = z
  .strictObject({
    channel_session_id: z.string().uuid(),
    /** Os grupos (chat id). Vazio com `todos_da_abordagem` = os grupos da abordagem. */
    grupos: z.array(z.string().regex(CHAT_ID_DE_GRUPO)).max(MAX_GRUPOS_POR_PEDIDO).default([]),
    todos_da_abordagem: z.boolean().default(false),
    tipo: z.enum(TIPOS),
    texto: z.string().trim().min(1).max(4096).optional(),
    enquete_codigo: z.string().trim().regex(CODIGO_DA_ENQUETE).optional(),
    /** A mídia já subida por `/api/v1/agenda-dos-grupos/midias` (caminho na pasta da organização). */
    midia_path: z.string().trim().min(1).max(300).optional(),
    midia_mime: z.string().trim().regex(MIME).optional(),
    nome_arquivo: z.string().trim().min(1).max(200).optional(),
    legenda: z.string().trim().min(1).max(1024).optional(),
    /** Marca todo mundo do grupo NESTA postagem (PC-102). Só quando pedido, e nunca numa repetição: sem o campo, ninguém é marcado. */
    marcar_todos: z.boolean().default(false),
    /** O primeiro (ou único) horário, ISO-8601. */
    enviar_em: z.string().datetime({ offset: true }),
    /** Repetição semanal: nos dias marcados, na hora marcada (fuso da organização), até `ate` ou 60 dias. */
    repetir: z
      .strictObject({
        dias: z.array(z.number().int().min(0).max(6)).min(1).max(7),
        hora: z.string().regex(HORA),
        ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      })
      .optional(),
  })
  .refine(
    (p) =>
      !mudaQuemEscreve(p.tipo) ||
      (!p.texto && !p.enquete_codigo && !p.midia_path && !p.midia_mime && !p.nome_arquivo && !p.legenda && !p.marcar_todos),
    { message: "Abrir e fechar grupo não levam texto, enquete, arquivo nem marcação. Programe a mensagem à parte." },
  )
  .refine(
    (p) =>
      mudaQuemEscreve(p.tipo) ||
      (p.tipo === "texto"
        ? !!p.texto && !p.enquete_codigo && !p.midia_path
        : p.tipo === "enquete"
          ? !!p.enquete_codigo && !p.texto && !p.midia_path
          : !!p.midia_path && !!p.midia_mime && !p.texto && !p.enquete_codigo),
    { message: "Texto pede `texto`; enquete pede `enquete_codigo`; áudio, imagem, vídeo e documento pedem `midia_path` e `midia_mime`." },
  )
  .refine((p) => !p.legenda || ["imagem", "video", "documento"].includes(p.tipo), {
    message: "Legenda só em imagem, vídeo ou documento.",
  })
  .refine((p) => !p.marcar_todos || podeMarcarTodos(p.tipo) || mudaQuemEscreve(p.tipo), {
    message: "Áudio e enquete não marcam ninguém no WhatsApp. Programe um texto, imagem, vídeo ou documento com a marcação.",
  })
  .refine((p) => !p.marcar_todos || !p.repetir, {
    message: "Marcar todos vale para uma postagem de cada vez, não para a repetição. Programe sem repetir.",
  })
  .refine((p) => p.todos_da_abordagem || p.grupos.length > 0, { message: "Escolha ao menos um grupo." });
export type PedidoDeAgenda = z.infer<typeof pedidoSchema>;

/**
 * Os horários que o pedido gera, em ordem. Sem repetição: só `enviar_em`.
 * Com repetição: `enviar_em` define o primeiro dia; a partir dele, cada dia
 * marcado na hora marcada (parede do fuso), até `ate` (inclusive) ou o teto de
 * 60 dias a partir de agora.
 */
export function horariosDoPedido(pedido: Pick<PedidoDeAgenda, "enviar_em" | "repetir">, agora: Date, fuso: string): Date[] {
  const primeiro = new Date(pedido.enviar_em);
  if (!pedido.repetir) return [primeiro];
  const teto = new Date(agora.getTime() + DIAS_A_FRENTE * 86_400_000);
  const [h, m] = pedido.repetir.hora.split(":").map(Number) as [number, number];
  const dias = new Set(pedido.repetir.dias);
  const ate = pedido.repetir.ate;
  const saida: Date[] = [];
  const inicio = partesNoFuso(primeiro, fuso);
  // Anda dia a dia pelo calendário de parede (meio-dia UTC evita virar de dia).
  for (let i = 0; i <= DIAS_A_FRENTE + 1; i++) {
    const base = new Date(Date.UTC(inicio.ano, inicio.mes - 1, inicio.dia + i, 12));
    const parede = { ano: base.getUTCFullYear(), mes: base.getUTCMonth() + 1, dia: base.getUTCDate(), hora: h, minuto: m };
    const instante = instanteDe(parede, fuso);
    if (instante.getTime() > teto.getTime()) break;
    if (ate && diaLocalISO(instante, fuso) > ate) break;
    if (instante.getTime() < primeiro.getTime()) continue;
    if (!dias.has(diaDaSemanaLocal(instante, fuso))) continue;
    saida.push(instante);
  }
  return saida;
}

/** Por que este horário não serve (frase para quem agendou), ou `null`. */
export function recusaDoHorario(
  instante: Date,
  agora: Date,
  fuso: string,
  c: Pick<ConfigDaAgenda, "janela_inicio" | "janela_fim" | "dias">,
): string | null {
  if (Number.isNaN(instante.getTime())) return "Horário inválido.";
  // Um minuto de folga: "agora" digitado à mão chega alguns segundos atrasado.
  if (instante.getTime() < agora.getTime() - 60_000) return "O horário já passou.";
  if (instante.getTime() > agora.getTime() + DIAS_A_FRENTE * 86_400_000) {
    return `Só dá para programar até ${DIAS_A_FRENTE} dias à frente.`;
  }
  const { hora } = partesNoFuso(instante, fuso);
  if (hora < c.janela_inicio || hora >= c.janela_fim) {
    return `Fora do horário da agenda (das ${c.janela_inicio}h às ${c.janela_fim}h).`;
  }
  if (!c.dias.includes(diaDaSemanaLocal(instante, fuso))) return "Fora dos dias da agenda.";
  return null;
}

/**
 * O horário que vale para o tipo. Fechar o grupo vale a qualquer hora e em
 * qualquer dia: a janela existe para não incomodar ninguém fora de hora, e
 * recusar o fechamento deixaria o grupo aberto a noite inteira. Abrir segue a
 * janela, como toda postagem.
 */
export function horarioDoTipo<C extends Pick<ConfigDaAgenda, "janela_inicio" | "janela_fim" | "dias">>(c: C, tipo: string): C {
  return tipo === "fechar_grupo" ? { ...c, janela_inicio: 0, janela_fim: 24, dias: [0, 1, 2, 3, 4, 5, 6] } : c;
}

/** Agora está na janela e nos dias da agenda? (O cron reconfere na hora de enviar.) */
export function dentroDaJanelaDaAgenda(
  agora: Date,
  fuso: string,
  c: Pick<ConfigDaAgenda, "janela_inicio" | "janela_fim" | "dias">,
): boolean {
  const { hora } = partesNoFuso(agora, fuso);
  return hora >= c.janela_inicio && hora < c.janela_fim && c.dias.includes(diaDaSemanaLocal(agora, fuso));
}

/** O período do ritmo daquele instante: o dia local, ou a semana (começa na segunda). */
export function periodoDoRitmo(instante: Date, fuso: string, unidade: UnidadeDoRitmo): string {
  if (unidade === "dia") return diaLocalISO(instante, fuso);
  const dow = diaDaSemanaLocal(instante, fuso); // 0 = domingo
  const voltar = (dow + 6) % 7; // dias desde a segunda
  const p = partesNoFuso(instante, fuso);
  const segunda = new Date(Date.UTC(p.ano, p.mes - 1, p.dia - voltar, 12));
  return `S${segunda.toISOString().slice(0, 10)}`;
}

/**
 * O primeiro horário novo que estoura o ritmo do grupo (contando as postagens
 * que já existem nele, não canceladas), ou `null` se todos cabem.
 */
export function estouroDoRitmo(
  existentes: readonly Date[],
  novos: readonly Date[],
  fuso: string,
  c: Pick<ConfigDaAgenda, "ritmo_unidade" | "ritmo_maximo">,
): Date | null {
  const conta = new Map<string, number>();
  for (const d of existentes) {
    const k = periodoDoRitmo(d, fuso, c.ritmo_unidade);
    conta.set(k, (conta.get(k) ?? 0) + 1);
  }
  for (const d of [...novos].sort((a, b) => a.getTime() - b.getTime())) {
    const k = periodoDoRitmo(d, fuso, c.ritmo_unidade);
    const n = (conta.get(k) ?? 0) + 1;
    if (n > c.ritmo_maximo) return d;
    conta.set(k, n);
  }
  return null;
}

/** A frase do ritmo, para a recusa. */
export function fraseDoRitmo(c: Pick<ConfigDaAgenda, "ritmo_unidade" | "ritmo_maximo">): string {
  return c.ritmo_unidade === "dia"
    ? `até ${c.ritmo_maximo} por dia em cada grupo`
    : `até ${c.ritmo_maximo} por semana em cada grupo`;
}

/** O erro do canal sem números longos (telefone, id), para gravar e auditar. */
export function semDigitosLongos(texto: string): string {
  return texto.replace(/\d{6,}/g, "…").slice(0, 300);
}

/** O número pode postar nos grupos pela agenda? (só conexão por QR, que está no grupo como pessoa). */
export function numeroPostaNaAgenda(provider: string | null | undefined): boolean {
  return provider === "waha";
}

/**
 * As opções que a enquete mostra no grupo. O cadastro pode ter a MESMA opção em
 * várias grafias (com e sem emoji), para o voto casar com qualquer uma; no
 * grupo vai só a primeira de cada (comparada só pelas letras e números).
 */
export function opcoesParaOGrupo(e: { opcoes: ReadonlyArray<{ valor: string }> }): string[] {
  const vistas = new Set<string>();
  const saida: string[] = [];
  for (const o of e.opcoes) {
    const chave = o.valor
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
    if (!chave || vistas.has(chave)) continue;
    vistas.add(chave);
    saida.push(o.valor.trim());
  }
  return saida.slice(0, 12);
}
