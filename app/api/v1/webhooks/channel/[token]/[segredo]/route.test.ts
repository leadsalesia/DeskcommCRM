import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A rota aninhada só TRADUZ o endereço em cabeçalho: o segredo (caminho) e o
 * modo (`?modo=`). Quem confere o segredo e decide o que gravar é a de sempre.
 */
const { receber } = vi.hoisted(() => ({
  receber: vi.fn(async (_req: NextRequest, _ctx: unknown) => new Response("ok")),
}));
vi.mock("../route", () => ({ POST: receber }));

import { HEADER_DO_MODO, HEADER_DO_SEGREDO } from "@/lib/channels/atendimento-externo/entrada";

import { POST } from "./route";

async function chamar(query: string, headers: Record<string, string> = {}) {
  await POST(
    new NextRequest(
      `https://crm.exemplo.test/api/v1/webhooks/channel/token-de-teste/segredo-de-teste${query}`,
      {
        method: "POST",
        headers,
        body: "{}",
      },
    ),
    { params: Promise.resolve({ token: "token-de-teste", segredo: "segredo-de-teste" }) },
  );
  return receber.mock.calls[0]![0].headers;
}

beforeEach(() => receber.mockClear());

describe("entrada por token e segredo — o modo vem do endereço", () => {
  it("?modo=registro chega como só registro, com o segredo no lugar", async () => {
    const h = await chamar("?modo=registro");
    expect(h.get(HEADER_DO_MODO)).toBe("registro");
    expect(h.get(HEADER_DO_SEGREDO)).toBe("segredo-de-teste");
  });

  it("sem modo, ou com valor desconhecido, é a entrada comum", async () => {
    for (const query of ["", "?modo=", "?modo=outro", "?modo=REGISTRO"]) {
      receber.mockClear();
      expect((await chamar(query)).get(HEADER_DO_MODO), query).toBe("");
    }
  });

  it("o cabeçalho que já vinha no pedido não liga o modo", async () => {
    expect((await chamar("", { [HEADER_DO_MODO]: "registro" })).get(HEADER_DO_MODO)).toBe("");
  });
});
