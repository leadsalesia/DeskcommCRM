import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SinalDeUso } from "./SinalDeUso";

const MIN = 60_000;
let status = 200;
const pedidos: string[] = [];
const ir = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  status = 200;
  pedidos.length = 0;
  ir.mockClear();
  vi.stubGlobal("fetch", async (url: string) => {
    pedidos.push(url);
    return new Response("{}", { status });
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

  it("parada longa: pergunta ao servidor e só sai quando ele recusa", async () => {
    render(<SinalDeUso />);
    await vi.advanceTimersByTimeAsync(0);
    pedidos.length = 0;
    await vi.advanceTimersByTimeAsync(31 * MIN);
    expect(pedidos.every((p) => p === "/api/v1/auth/uso")).toBe(true);
    expect(ir).not.toHaveBeenCalled();
    status = 401;
    await vi.advanceTimersByTimeAsync(MIN);
    expect(ir).toHaveBeenCalledWith("/login?next=%2Fapp%2Finbox%3Fc%3D1&motivo=sem_uso");
  });

  it("quem está trabalhando não sai por um 401 isolado, só por dois seguidos", async () => {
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
