import { afterEach, describe, expect, it, vi } from "vitest";

import { mencoesDoEnvio, mencoesDoTexto, WahaClient } from "./client";

const GRUPO = "120363000000000001@g.us";

afterEach(() => vi.unstubAllGlobals());

describe("menções no envio", () => {
  it("só em grupo e só @número", () => {
    expect(mencoesDoTexto("1@g.us", "oi @5531999990000 e @5531988880000")).toEqual(["5531999990000@c.us", "5531988880000@c.us"]);
    expect(mencoesDoTexto("5531@c.us", "oi @5531999990000")).toEqual([]);
    expect(mencoesDoTexto("1@g.us", "email a@b.com")).toEqual([]);
  });

  it("marcar todos: só em grupo, e só quando pedido", () => {
    expect(mencoesDoEnvio(GRUPO, "Bom dia", true)).toEqual(["all"]);
    expect(mencoesDoEnvio(GRUPO, "Bom dia", false)).toEqual([]);
    // Numa conversa individual o servidor recusaria com 422: aqui nunca sai.
    expect(mencoesDoEnvio("5531999990000@c.us", "Bom dia", true)).toEqual([]);
    // Sem o pedido, a menção individual do texto continua como era.
    expect(mencoesDoEnvio(GRUPO, "oi @5531999990000", false)).toEqual(["5531999990000@c.us"]);
  });

  it("o corpo do envio leva `mentions` só com o pedido, e o texto não muda", async () => {
    const corpos: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        corpos.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response("{}", { status: 201 });
      }),
    );
    const c = new WahaClient("http://waha.teste", "chave");
    await c.sendMessage("s", GRUPO, "Bom dia, grupo");
    await c.sendMessage("s", GRUPO, "Bom dia, grupo", null, { marcarTodos: true });
    expect(corpos[0]).toEqual({ session: "s", chatId: GRUPO, text: "Bom dia, grupo" });
    expect(corpos[1]).toEqual({ session: "s", chatId: GRUPO, text: "Bom dia, grupo", mentions: ["all"] });
  });
});
