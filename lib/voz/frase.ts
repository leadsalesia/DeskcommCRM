/**
 * PC-084 — a identidade de uma fala gravada.
 *
 * A bolha da IA vira áudio quando o TEXTO dela é o mesmo de uma fala gravada.
 * "O mesmo" ignora só o que o lead não percebe: espaços repetidos, quebras de
 * linha e maiúsculas. Pontuação e acento contam — "Oi, Ana!" e "Oi Ana" são
 * falas diferentes, e o áudio de uma não pode sair no lugar da outra.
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
