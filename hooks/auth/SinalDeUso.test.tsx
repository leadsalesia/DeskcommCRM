import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SinalDeUso } from "./SinalDeUso";

const MIN = 60_000;
let status = 200;
const pedidos: string[] = [];
const respostas: Response[] = [];
const ir = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  status = 200;
  pedidos.length = 0;
  respostas.length = 0;
  ir.mockClear();
  vi.stubGlobal("fetch", async (url: string) => {
    pedidos.push(url);
    const resposta = new Response("{}", { status });
    respostas.push(resposta);
    return resposta;
  });
  vi.stubGlobal("location", { pathname: "/app/inbox", search: "?c=1", assign: ir });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("SinalDeUso", () => {
  it("tela parada não avisa uso; mexer avisa, no máximo a cada 5 minutos", async () => {
    render(<SinalDeUso />);
    await vi.advanceTimersByTimeAsync(6 * MIN);
    expect(pedidos, "só o aviso de que a tela abriu").toEqual(["/api/v1/auth/uso?ativo=1"]);
    pedidos.length = 0;
    window.dispatchEvent(new Event("keydown"));
    window.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(MIN);
    window.dispatchEvent(new Event("keydown"));
    await vi.advanceTimersByTimeAsync(0);
    expect(pedidos).toEqual(["/api/v1/auth/uso?ativo=1"]);
  });

  it("lê a resposta até o fim, senão o navegador nunca dá o pedido por encerrado", async () => {
    render(<SinalDeUso />);
    await vi.advanceTimersByTimeAsync(0);
    expect(respostas.map((r) => r.bodyUsed)).toEqual([true]);
  });

  it("parada longa: pergunta ao servidor e só sai quando ele recusa", async () => {
    render(<SinalDeUso />);
    await vi.advanceTimersByTimeAsync(0);
    pedidos.length = 0;
    await vi.advanceTimersByTimeAsync(31 * MIN);
    expect(pedidos.every((p) => p === "/api/v1/auth/uso")).toBe(true);
    expect(ir).not.toHaveBeenCalled();
    status = 401;
    await vi.advanceTimersByTimeAsync(MIN + 16_000);
    expect(ir).toHaveBeenCalledWith("/login?next=%2Fapp%2Finbox%3Fc%3D1&motivo=sem_uso");
  });

  it("parada longa com um 401 isolado: a tela fica", async () => {
    render(<SinalDeUso />);
    await vi.advanceTimersByTimeAsync(30 * MIN - 1_000);
    status = 401;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pedidos.at(-1), "a parada longa perguntou e levou 401").toBe("/api/v1/auth/uso");
    status = 200;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(ir).not.toHaveBeenCalled();
  });

  it("tela fechada com pedido em voo não leva ninguém ao login depois", async () => {
    status = 401;
    const { unmount } = render(<SinalDeUso />);
    unmount();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(ir).not.toHaveBeenCalled();
  });

  it("um 401 isolado não tira ninguém da tela, só dois seguidos", async () => {
    render(<SinalDeUso />);
    await vi.advanceTimersByTimeAsync(6 * MIN);
    status = 401;
    window.dispatchEvent(new Event("keydown"));
    await vi.advanceTimersByTimeAsync(10_000);
    status = 200;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ir).not.toHaveBeenCalled();

    status = 401;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    window.dispatchEvent(new Event("keydown"));
    await vi.advanceTimersByTimeAsync(16_000);
    expect(ir).toHaveBeenCalledWith("/login?next=%2Fapp%2Finbox%3Fc%3D1");
  });
});
