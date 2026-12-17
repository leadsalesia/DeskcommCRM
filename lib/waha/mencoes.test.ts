import { describe, expect, it } from "vitest";

import { mencoesDoTexto } from "./client";

describe("menções no envio", () => {
  it("só em grupo e só @número", () => {
    expect(mencoesDoTexto("1@g.us", "oi @5531999990000 e @5531988880000")).toEqual(["5531999990000@c.us", "5531988880000@c.us"]);
    expect(mencoesDoTexto("5531@c.us", "oi @5531999990000")).toEqual([]);
    expect(mencoesDoTexto("1@g.us", "email a@b.com")).toEqual([]);
  });
});
