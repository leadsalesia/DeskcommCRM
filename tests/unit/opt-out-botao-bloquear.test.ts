/**
 * PC-094 — o botão "Bloquear" dos modelos de retomada chega como a palavra
 * sozinha e tem de bloquear o contato. A palavra no meio da frase, não.
 */
import { describe, expect, it } from "vitest";

import { ehPedidoDeOptOut } from "@/lib/opt-out/deteccao";

describe("botão Bloquear (PC-094)", () => {
  for (const texto of ["Bloquear", "bloquear", "BLOQUEAR.", " Bloquear! "]) {
    it(`bloqueia: "${texto}"`, () => expect(ehPedidoDeOptOut(texto)).toBe(true));
  }
  for (const texto of [
    "Sim",
    "quero bloquear meu cartão do plano",
    "o plano vai bloquear a cirurgia?",
    "como bloquear?",
    "vou bloquear a agenda para esse dia",
  ]) {
    it(`não bloqueia: "${texto}"`, () => expect(ehPedidoDeOptOut(texto)).toBe(false));
  }
});
