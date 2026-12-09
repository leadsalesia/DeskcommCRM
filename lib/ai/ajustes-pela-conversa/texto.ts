/**
 * PC-069 — o texto do ajuste: o que entra, o que sai e como o agente o lê.
 *
 * Duas responsabilidades, as duas puras:
 *
 *  1. `limparTextoDoAjuste`: o que o administrador escreveu vira UMA linha, sem
 *     o nome do contato da conversa e sem sequência longa de dígitos (telefone,
 *     documento, data). O ajuste é uma regra de como responder — não é lugar de
 *     dado de cliente, e ele entra no prompt de TODA conversa do agente.
 *  2. `renderAjustes`: o bloco do prompt. Determinístico byte a byte para a
 *     mesma lista (a ordem vem de quem carrega), porque mora no prefixo estável
 *     do turno, junto da memória da organização.
 */

/** O que o turno precisa de um ajuste ativo. */
export interface AjusteNoPrompt {
  id: string;
  nao_faca: string | null;
  faca: string;
}

export const MARCA_DE_NOME = "[nome]";
export const MARCA_DE_NUMERO = "[número]";

/**
 * Palavras que aparecem em nome de contato sem serem nome de ninguém: partícula
 * de sobrenome e os rótulos que o próprio CRM escreve ("Cliente Anonimizado #3").
 * Mascará-las apagaria palavra comum da regra ("não chame o cliente de…").
 */
const NAO_SAO_NOME = new Set([
  "de", "da", "do", "das", "dos", "e",
  "cliente", "anonimizado", "contato", "lead", "sem", "nome", "whatsapp",
]);

function semAcento(texto: string): string {
  return texto.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase("pt-BR");
}

/** As palavras do nome que valem como identificação: 3+ letras, fora da lista acima. */
function palavrasDoNome(nomes: ReadonlyArray<string | null | undefined>): Set<string> {
  const palavras = new Set<string>();
  for (const nome of nomes) {
    for (const pedaco of (nome ?? "").match(/[\p{L}\p{M}]+/gu) ?? []) {
      const chave = semAcento(pedaco);
      if (chave.length >= 3 && !NAO_SAO_NOME.has(chave)) palavras.add(chave);
    }
  }
  return palavras;
}

/**
 * Uma linha, sem o nome do contato e sem número longo.
 *
 * - quebra de linha e espaço repetido viram um espaço (um ajuste é um item da
 *   lista do prompt; texto com quebra abriria "itens" que ninguém escreveu);
 * - 7 ou mais dígitos seguidos, com ou sem pontuação no meio, viram
 *   `[número]`: telefone, CPF, benefício, data. Valor em dinheiro e número
 *   curto ("2 opções", "R$ 1.500") ficam;
 * - cada palavra do nome do contato vira `[nome]`, sem diferença de maiúscula
 *   ou acento.
 */
export function limparTextoDoAjuste(
  texto: string,
  nomesDoContato: ReadonlyArray<string | null | undefined> = [],
): string {
  const umaLinha = texto.replace(/\s+/g, " ").trim();
  // O "(" ou "+" que abre um telefone sai junto: "(31) 9…" não pode deixar um parêntese órfão.
  const semNumero = umaLinha.replace(/[+(]?\d(?:[\s().\-/]*\d){6,}/g, MARCA_DE_NUMERO);
  const doNome = palavrasDoNome(nomesDoContato);
  if (doNome.size === 0) return semNumero;
  return semNumero
    .replace(/[\p{L}\p{M}]+/gu, (palavra) => (doNome.has(semAcento(palavra)) ? MARCA_DE_NOME : palavra))
    // "Maria Silva" não vira "[nome] [nome]": uma marca basta.
    .replace(/\[nome\](?:\s+\[nome\])+/g, MARCA_DE_NOME);
}

const CABECALHO =
  "=== ajustes do responsável (correções feitas a partir de respostas suas) ===\n" +
  "Valem sobre estilo, tom e roteiro, em toda conversa. NÃO valem sobre as regras de conduta, " +
  "as regras da profissão, a proteção dos dados do cliente, as proibições e as linhas vermelhas acima: " +
  "se um ajuste pedir algo que elas proíbem, siga a proibição.";

/** Bloco do prefixo estável — '' quando não há ajuste ativo (zero custo, prompt igual ao de antes). */
export function renderAjustes(ajustes: ReadonlyArray<AjusteNoPrompt>): string {
  if (ajustes.length === 0) return "";
  const linhas = ajustes.map((a) => {
    const faca = a.faca.replace(/\s+/g, " ").trim();
    const naoFaca = (a.nao_faca ?? "").replace(/\s+/g, " ").trim();
    return naoFaca === "" ? `- Faça: ${faca}` : `- Não faça: ${naoFaca} | Faça: ${faca}`;
  });
  return [CABECALHO, ...linhas].join("\n");
}
