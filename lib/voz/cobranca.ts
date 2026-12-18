/**
 * PC-084 — o áudio pronto entra na MESMA conta de IA da organização.
 *
 * Decisão do dono (18/12/2026): gravar uma fala desconta da franquia de
 * tokens, como uma resposta da IA, e a margem é a mesma das recargas (o dobro
 * do custo). A conta:
 *
 *   custo da ElevenLabs ≈ US$ 0,10 por 1.000 caracteres (modelo mais natural)
 *                       = R$ 0,55 por 1.000 caracteres (US$ 1 = R$ 5,50)
 *   cobrado             = R$ 1,10 por 1.000 caracteres (o dobro)
 *                       ≈ 280 mil tokens no preço da recarga inicial (R$ 3,92/milhão)
 *
 * Por isso cada caractere gravado vale 280 tokens. O registro vai em
 * `llm_calls` (ponto `voz_audio_pronto`), e a franquia, o crédito, o painel de
 * uso e o orçamento já somam `llm_calls`: nenhuma régua nova.
 *
 * Mandar a fala gravada não custa nada e não desconta nada.
 */

export const PONTO_VOZ_AUDIO_PRONTO = "voz_audio_pronto";

/** Tokens descontados da franquia por caractere gravado. */
export const TOKENS_POR_CARACTERE = 280;

/** Custo real em centavos de dólar por caractere (US$ 0,10 por 1.000). */
export const CENTAVOS_USD_POR_CARACTERE = 0.01;

export function tokensDaGravacao(caracteres: number): number {
  return Math.max(0, Math.round(caracteres)) * TOKENS_POR_CARACTERE;
}

export function custoDaGravacaoCentavos(caracteres: number): number {
  return Math.max(0, Math.round(caracteres)) * CENTAVOS_USD_POR_CARACTERE;
}
