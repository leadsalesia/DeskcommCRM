/**
 * PC-084 — a identidade de uma fala gravada.
 *
 * A bolha da IA vira áudio quando o TEXTO dela é o mesmo de uma fala gravada.
 * "O mesmo" ignora só o que o lead não percebe: espaços repetidos, quebras de
 * linha e maiúsculas. Pontuação e acento contam — "Oi, Ana!" e "Oi Ana" são
 * falas diferentes, e o áudio de uma não pode sair no lugar da outra. A busca
 * do turno tem uma tolerância só, a vírgula antes do nome do lead
 * (`textoSemVirgulaNoNome`, PC-090): as palavras são as mesmas.
 *
 * Arquivo puro: a tela (ao gravar) e o turno (ao procurar) usam a MESMA função,
 * senão uma fala gravada nunca seria encontrada.
 */
import { createHash } from "node:crypto";

/** Teto de uma fala: nota de voz curta (~30 s cabem em ~450 caracteres). */
export const MAX_CARACTERES_DA_FALA = 600;

export function normalizarFrase(texto: string): string {
  return texto.normalize("NFC").replace(/\s+/g, " ").trim().toLocaleLowerCase("pt-BR");
}

export function hashDaFrase(texto: string): string {
  return createHash("sha256").update(normalizarFrase(texto), "utf8").digest("hex");
}

/**
 * PC-089 — o texto sem o nome do lead, para achar a fala gravada sem nome.
 *
 * Tira o vocativo: vírgula + nome próprio (uma ou duas palavras com inicial
 * maiúscula) logo antes de `!`, `?`, `.` ou `,`. "Prazer em falar com você,
 * João!" → "Prazer em falar com você!". Sem vocativo, `null`.
 *
 * Só serve de chave de busca: o áudio sem nome só sai se ESTE texto for
 * exatamente uma fala gravada e ativa. Nada aqui muda o texto enviado.
 */
const VOCATIVO = /,\s*\p{Lu}[\p{L}'-]*(?:\s+\p{Lu}[\p{L}'-]*)?(?=\s*[!?.,])/u;

export function textoSemNome(texto: string): string | null {
  const sem = texto.replace(VOCATIVO, "");
  return sem === texto ? null : sem;
}

/**
 * PC-090 — o mesmo texto sem a vírgula antes do nome do lead.
 *
 * As falas com nome são gravadas SEM a vírgula ("Prazer em falar com você
 * Ana!", decisão de 20/12: a pausa da vírgula soa de leitura, não de
 * conversa), e o modelo às vezes escreve a vírgula do vocativo mesmo assim.
 * "Prazer em falar com você, Ana!" → "Prazer em falar com você Ana!".
 * As palavras são as mesmas; só some a pausa. Sem vocativo, `null`.
 *
 * Só serve de chave de busca, como `textoSemNome`: nada aqui muda o texto.
 */
const VIRGULA_DO_VOCATIVO = /,\s*(\p{Lu}[\p{L}'-]*(?:\s+\p{Lu}[\p{L}'-]*)?)(?=\s*[!?.,])/u;

export function textoSemVirgulaNoNome(texto: string): string | null {
  const sem = texto.replace(VIRGULA_DO_VOCATIVO, " $1");
  return sem === texto ? null : sem;
}
