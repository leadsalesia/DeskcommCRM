/**
 * PC-073 — as regras puras da resposta por padrão (sem banco, sem modelo).
 *
 * O turno faz, nesta ordem:
 *
 *   1. `motivoDeInelegibilidade` — o que NUNCA cai em padrão, antes de qualquer
 *      IA: chave desligada, sem padrão liberado, sem o modelo menor escolhido no
 *      painel, mídia, mensagem longa, equipe atuando na conversa, teste.
 *   2. a leitura da situação (uma chamada curta do modelo econômico) e
 *      `lerRespostaDaLeitura`, que só aceita um código liberado exato — na
 *      dúvida, nenhum;
 *   3. `estaNaAmostra` — 1 a cada 15 conversas fica inteira no modelo do agente;
 *   4. a tentativa pelo modelo menor, com `blocoDoPadrao` na abertura e só as
 *      ferramentas do padrão; `desfechoDaTentativa` diz se ele respondeu ou se
 *      a vez volta ao modelo do agente.
 *
 * Cada regra aqui é a parte que erra, e por isso fica exercitável por teste
 * unitário sem banco e sem IA.
 */
import {
  AMOSTRA_DO_MODELO_PRINCIPAL_A_CADA,
  FERRAMENTA_DE_RESPOSTA,
  FERRAMENTA_DE_SUBIDA,
  FERRAMENTAS_PERMITIDAS_EM_PADRAO,
  MAX_CARACTERES_DA_MENSAGEM,
  MAX_PALAVRAS_DA_MENSAGEM,
} from "./vocabulario";

/** Um exemplo aprovado: o que o cliente escreveu e como responder. Sem dado de lead. */
export interface ExemploDoPadrao {
  cliente: string;
  resposta: string;
}

/** O padrão como o turno o lê (só os liberados chegam aqui). */
export interface PadraoDoTurno {
  id: string;
  codigo: string;
  nome: string;
  quando_vale: string;
  quando_nao_vale: string;
  exemplos: ExemploDoPadrao[];
  ferramentas: string[];
  versao: number;
}

export type MotivoDeInelegibilidade =
  | "chave_desligada"
  | "sem_padrao_liberado"
  | "sem_modelo_menor_no_painel"
  | "teste_ou_rascunho"
  | "sem_texto"
  | "midia"
  | "mensagem_longa"
  | "equipe_na_conversa";

export interface EntradaDaElegibilidade {
  chaveLigada: boolean;
  padroesLiberados: number;
  /** Há escolha LIGADA para `agent_turn_padrao` no painel de provedores desta empresa? */
  modeloMenorEscolhido: boolean;
  /** Turno de teste, rascunho assistido ou sandbox. */
  ehTeste: boolean;
  /** O texto da(s) mensagem(ns) do cliente que este turno responde. */
  textoDoCliente: string | null;
  /** A última mensagem do cliente tem mídia (áudio, imagem, documento, vídeo). */
  temMidia: boolean;
  /** Alguém da equipe mandou mensagem nesta conversa na janela recente. */
  equipeNaConversa: boolean;
}

/** Contagem de palavras do jeito que uma pessoa contaria (espaços colapsados). */
export function contarPalavras(texto: string): number {
  const t = texto.trim();
  return t === "" ? 0 : t.split(/\s+/u).length;
}

/**
 * Por que este turno NÃO pode ser respondido por padrão — ou `null` quando pode
 * seguir para a leitura da situação. A ordem importa só para o motivo
 * registrado: qualquer um deles basta.
 */
export function motivoDeInelegibilidade(e: EntradaDaElegibilidade): MotivoDeInelegibilidade | null {
  if (!e.chaveLigada) return "chave_desligada";
  if (e.padroesLiberados === 0) return "sem_padrao_liberado";
  if (!e.modeloMenorEscolhido) return "sem_modelo_menor_no_painel";
  if (e.ehTeste) return "teste_ou_rascunho";
  if (e.temMidia) return "midia";
  const texto = e.textoDoCliente?.trim() ?? "";
  if (texto === "") return "sem_texto";
  if (texto.length > MAX_CARACTERES_DA_MENSAGEM || contarPalavras(texto) > MAX_PALAVRAS_DA_MENSAGEM) {
    return "mensagem_longa";
  }
  if (e.equipeNaConversa) return "equipe_na_conversa";
  return null;
}

/**
 * FNV-1a de 32 bits — estável entre processos, versões do Node e máquinas. Não
 * é segurança: é só o sorteio da amostra, e o que se exige dele é que o mesmo
 * contato caia sempre do mesmo lado.
 */
export function fnv1a32(texto: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < texto.length; i += 1) {
    h ^= texto.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * O contato está na amostra que fica INTEIRA no modelo do agente?
 *
 * Por contato, e não por mensagem: a conversa da amostra é atendida do começo
 * ao fim pelo modelo do agente, sem os exemplos — é ela que traz jeitos novos de
 * responder e serve de régua para o modelo menor. Sorteio estável: o mesmo
 * contato fica sempre do mesmo lado.
 */
export function estaNaAmostra(contactId: string, aCada: number = AMOSTRA_DO_MODELO_PRINCIPAL_A_CADA): boolean {
  if (aCada <= 1) return true;
  return fnv1a32(`amostra-do-padrao:${contactId}`) % aCada === 0;
}

/** A palavra que a leitura devolve quando a mensagem não é padrão nenhum. */
export const NENHUM = "NENHUM";

/**
 * A resposta da leitura da situação → o padrão liberado, ou `null`.
 *
 * Só aceita UM código liberado, exato (tirados espaços, crase, aspas e ponto
 * final). Qualquer outra coisa — dois códigos, uma frase, um código que não está
 * na lista, "NENHUM" — é nenhum: na dúvida, o modelo do agente responde.
 */
export function lerRespostaDaLeitura(resposta: string, padroes: readonly PadraoDoTurno[]): PadraoDoTurno | null {
  const limpo = resposta
    .trim()
    .replace(/^[`"'*\s]+|[`"'*.\s]+$/gu, "")
    .toUpperCase();
  if (limpo === "" || limpo === NENHUM) return null;
  return padroes.find((p) => p.codigo === limpo) ?? null;
}

/** Corta texto para o prompt, sem quebrar no meio de um caractere composto. */
function cortar(texto: string, max: number): string {
  const chars = Array.from(texto.trim());
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max).join("")}…`;
}

/**
 * O pedido à leitura da situação. A lista vai com QUANDO VALE e QUANDO NÃO VALE
 * de cada padrão — os exemplos não vão (custo e viés: a leitura decide a
 * situação, não o texto da resposta).
 */
export function promptDaLeitura(
  padroes: readonly PadraoDoTurno[],
  ultimaDaIa: string | null,
  textoDoCliente: string,
): { system: string; user: string } {
  const lista = padroes
    .map(
      (p) =>
        `${p.codigo} — ${p.nome}\n  Vale quando: ${cortar(p.quando_vale, 400)}\n  NÃO vale quando: ${cortar(p.quando_nao_vale, 400)}`,
    )
    .join("\n");
  const system =
    "Você classifica a mensagem de um cliente num atendimento pelo WhatsApp. " +
    "Responda SÓ com o código de UMA situação da lista, ou com NENHUM. " +
    "Escolha um código apenas quando a mensagem for claramente aquela situação e nenhuma condição de \"NÃO vale quando\" se aplicar. " +
    "Na dúvida, responda NENHUM. Não explique.";
  const user =
    `Situações:\n${lista}\n\n` +
    (ultimaDaIa ? `Última mensagem do atendimento: "${cortar(ultimaDaIa, 300)}"\n` : "") +
    `Mensagem do cliente: "${cortar(textoDoCliente, 400)}"\n\nCódigo:`;
  return { system, user };
}

/**
 * O bloco que vai na abertura do modelo menor: a situação, quando não vale, os
 * exemplos aprovados e a saída para o modelo do agente. Vai no SUFIXO por lead
 * (volátil), nunca no prefixo estável — o prefixo é o mesmo do agente.
 */
export function blocoDoPadrao(p: PadraoDoTurno): string {
  const exemplos = p.exemplos
    .map((e, i) => `${i + 1}. Cliente: "${e.cliente.trim()}"\n   Resposta: "${e.resposta.trim()}"`)
    .join("\n");
  const ferramentasExtras = p.ferramentas.filter((f) => f !== FERRAMENTA_DE_RESPOSTA);
  return [
    `## Situação desta resposta: ${p.codigo} · ${p.nome}`,
    `Vale quando: ${p.quando_vale.trim()}`,
    `NÃO vale quando: ${p.quando_nao_vale.trim()}`,
    "",
    "Exemplos aprovados (o jeito de responder; adapte ao que o cliente escreveu, não copie palavra por palavra):",
    exemplos,
    "",
    "Como responder:",
    `- Responda com ${FERRAMENTA_DE_RESPOSTA}, seguindo as instruções do agente acima e o jeito dos exemplos.`,
    ferramentasExtras.length > 0
      ? `- Além de responder, você só pode usar: ${ferramentasExtras.join(", ")}.`
      : "- Responder é a única coisa a fazer nesta situação.",
    `- Se a mensagem não for exatamente esta situação, ou se ela pedir qualquer outra coisa (consultar material, passar para a equipe, mover etapa, proposta, contrato, agenda, documento), chame SOMENTE ${FERRAMENTA_DE_SUBIDA} e não envie nada.`,
  ].join("\n");
}

/**
 * As ferramentas que o modelo menor recebe neste padrão: a de resposta, as que
 * o padrão permite (só as da lista fechada) e a de subida. Devolve NOMES — quem
 * monta o conjunto real é o turno, a partir das ferramentas que o agente já tem
 * (uma ferramenta que o agente não tem não aparece só porque o padrão a cita).
 */
export function nomesDasFerramentasDoPadrao(p: PadraoDoTurno, doAgente: ReadonlySet<string>): string[] {
  const permitidas = new Set<string>(FERRAMENTAS_PERMITIDAS_EM_PADRAO);
  const nomes = [FERRAMENTA_DE_RESPOSTA];
  for (const f of p.ferramentas) {
    if (f !== FERRAMENTA_DE_RESPOSTA && permitidas.has(f) && doAgente.has(f) && !nomes.includes(f)) nomes.push(f);
  }
  nomes.push(FERRAMENTA_DE_SUBIDA);
  return nomes;
}

/** O que a regra do fim lê de uma passada do laço (um `StepResult` do AI SDK serve). */
export interface PassadaDoPadrao {
  toolCalls: ReadonlyArray<{ toolName: string }>;
  toolResults: ReadonlyArray<{ toolName: string; output: unknown }>;
}

function envioAceito(output: unknown): boolean {
  return output !== null && typeof output === "object" && (output as { ok?: unknown }).ok === true;
}

/**
 * A passada do modelo menor pede para PARAR o laço?
 *
 * Para quando ele: pediu a subida; pediu ferramenta fora do conjunto do padrão
 * (inclusive uma que nem existe para ele); teve um envio recusado pela cadeia de
 * travas (no modelo do agente o veto volta para reescrever — aqui é sinal de que
 * a situação não era tão simples); ou já respondeu (envio aceito) sem consulta
 * pendente.
 */
export function passadaDoPadraoEncerra(passada: PassadaDoPadrao | undefined, permitidas: ReadonlySet<string>): boolean {
  if (passada === undefined) return false;
  if (passada.toolCalls.some((c) => c.toolName === FERRAMENTA_DE_SUBIDA || !permitidas.has(c.toolName))) return true;
  const envios = passada.toolResults.filter((r) => r.toolName === FERRAMENTA_DE_RESPOSTA);
  if (envios.some((r) => !envioAceito(r.output))) return true;
  if (envios.length === 0) return false;
  // Respondeu. Se junto pediu uma leitura (nota), deixa uma passada para ler.
  return !passada.toolCalls.some((c) => c.toolName === "get_lead_note");
}

export type DesfechoDaTentativa =
  /** O modelo menor respondeu ao cliente (pelo menos um envio aceito). */
  | { tipo: "respondeu"; subidaTardia: boolean }
  /**
   * Nada foi aceito, mas o turno já não pode subir: o canal foi tocado (uma
   * bolha saiu e a seguinte falhou, um envio falhou no canal), o cliente
   * escreveu de novo, pediu para parar, bateu o teto de envio ou uma trava que
   * CALA (janela, pacing, LGPD, stop) recusou. O modelo do agente também não
   * poderia falar — e falar seria arriscar a segunda resposta. O turno segue
   * com o resultado da tentativa, como seguiria com o do agente.
   */
  | { tipo: "parou" }
  /** Nada saiu e nada foi tocado: a vez volta ao modelo do agente. */
  | { tipo: "subiu"; motivo: "pediu_subida" | "ferramenta_fora" | "envio_recusado" | "nao_respondeu" | "falhou" };

/**
 * O desfecho da tentativa, a partir do que REALMENTE aconteceu. As regras que
 * não se negociam:
 *
 *  - envio aceito ⇒ respondeu, e NUNCA há subida (a subida pedida depois fica
 *    registrada como `subidaTardia`);
 *  - sem envio aceito, mas com o turno tocado (`podeSubir` falso) ⇒ parou, sem
 *    subida — `podeSubir` é lido do estado do turno (sequência do envio, erro do
 *    canal, turno descartado, opt-out, teto, travas que calam), não da resposta
 *    da ferramenta: `ok:false` não prova que nada saiu;
 *  - só então a vez volta ao modelo do agente, com o motivo.
 */
export function desfechoDaTentativa(
  enviosAceitos: number,
  passadas: readonly PassadaDoPadrao[],
  permitidas: ReadonlySet<string>,
  falhou: boolean,
  podeSubir: boolean,
): DesfechoDaTentativa {
  const pediuSubida = passadas.some((p) => p.toolCalls.some((c) => c.toolName === FERRAMENTA_DE_SUBIDA));
  if (enviosAceitos > 0) return { tipo: "respondeu", subidaTardia: pediuSubida };
  if (!podeSubir) return { tipo: "parou" };
  if (falhou) return { tipo: "subiu", motivo: "falhou" };
  if (pediuSubida) return { tipo: "subiu", motivo: "pediu_subida" };
  if (passadas.some((p) => p.toolCalls.some((c) => !permitidas.has(c.toolName)))) {
    return { tipo: "subiu", motivo: "ferramenta_fora" };
  }
  if (passadas.some((p) => p.toolResults.some((r) => r.toolName === FERRAMENTA_DE_RESPOSTA && !envioAceito(r.output)))) {
    return { tipo: "subiu", motivo: "envio_recusado" };
  }
  return { tipo: "subiu", motivo: "nao_respondeu" };
}

/**
 * As mensagens do cliente que este turno responde: o trecho final de entradas
 * depois da última saída. A rajada inteira, e não só a primeira mensagem do job
 * — "oi" seguido de uma pergunta longa NÃO é o padrão "só oi", e áudio no meio
 * da rajada é mídia, mesmo que a última seja texto.
 */
export function trechoDoCliente(
  mensagens: ReadonlyArray<{ direction: "inbound" | "outbound"; body: string; type?: string }>,
): { texto: string | null; temMidia: boolean } {
  const trecho: Array<{ body: string; type?: string }> = [];
  for (let i = mensagens.length - 1; i >= 0; i -= 1) {
    const m = mensagens[i];
    if (m === undefined) continue;
    if (m.direction === "outbound") break;
    trecho.unshift(m);
  }
  const corpos = trecho.map((m) => m.body.trim()).filter((b) => b !== "");
  return {
    texto: corpos.length === 0 ? null : corpos.join("\n"),
    temMidia: trecho.some((m) => m.type !== undefined),
  };
}
