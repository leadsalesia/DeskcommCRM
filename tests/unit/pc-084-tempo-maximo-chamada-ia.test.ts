/**
 * PC-084 — uma requisição ao provedor de IA não espera para sempre.
 *
 * O caso medido (18/12/2026): 149 turnos travados em 14 dias, todos parados numa
 * chamada de IA que nunca terminou; a fila só os soltava pelo visibility timeout
 * (10 min) e o modelo era pago de novo. A conexão congelada é simulada aqui por
 * um `fetch` que nunca responde e só termina quando o sinal aborta.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateText } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  llmEdgeConfigFromEnv,
  TEMPO_MAXIMO_POR_REQUISICAO_MS,
} from "@/lib/agent-engine/edge/llm/credentials";
import { comTempoMaximo, createDefaultRegistry } from "@/lib/agent-engine/edge/llm/providers";

/** `fetch` congelado: nunca responde; rejeita só quando o sinal da requisição aborta. */
function fetchCongelado() {
  return vi.fn(
    (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const sinal = init?.signal;
        if (!sinal) return; // sem sinal: espera para sempre (o defeito)
        if (sinal.aborted) return reject(sinal.reason);
        sinal.addEventListener("abort", () => reject(sinal.reason), { once: true });
      }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PC-084 — comTempoMaximo", () => {
  it("sem teto devolve o init intacto (transcrição e mídia seguem como antes)", () => {
    const init = { method: "POST" };
    expect(comTempoMaximo(init, undefined)).toBe(init);
    expect(comTempoMaximo(init, 0)).toBe(init);
  });

  it("com teto, o sinal aborta com TimeoutError", async () => {
    const r = comTempoMaximo({ method: "POST" }, 20)!;
    await new Promise((res) => setTimeout(res, 60));
    expect(r.signal?.aborted).toBe(true);
    expect((r.signal?.reason as Error).name).toBe("TimeoutError");
  });

  it("o cancelamento de quem chamou continua valendo junto com o teto", () => {
    const quemChamou = new AbortController();
    const r = comTempoMaximo({ signal: quemChamou.signal }, 60_000)!;
    expect(r.signal?.aborted).toBe(false);
    quemChamou.abort(new Error("parou"));
    expect(r.signal?.aborted).toBe(true);
  });
});

describe("PC-084 — a chamada de IA de verdade (SDK) aborta na conexão congelada", () => {
  it("o defeito: sem teto, a chamada não termina", async () => {
    vi.stubGlobal("fetch", fetchCongelado());
    const modelo = createDefaultRegistry().anthropic!("chave-falsa", "claude-sonnet-4-5");
    const corrida = await Promise.race([
      generateText({ model: modelo, prompt: "oi", maxRetries: 0 }).then(
        () => "terminou",
        () => "falhou",
      ),
      new Promise((res) => setTimeout(() => res("ainda esperando"), 300)),
    ]);
    expect(corrida).toBe("ainda esperando");
  });

  it("o conserto: com teto, a chamada falha com timeout e não é repetida pelo SDK", async () => {
    const fetchFalso = fetchCongelado();
    vi.stubGlobal("fetch", fetchFalso);
    const modelo = createDefaultRegistry({ tempoMaximoPorRequisicaoMs: 50 }).anthropic!(
      "chave-falsa",
      "claude-sonnet-4-5",
    );
    const inicio = Date.now();
    await expect(generateText({ model: modelo, prompt: "oi" })).rejects.toThrow(/timeout|aborted/i);
    expect(Date.now() - inicio).toBeLessThan(2_000);
    // Abort não é repetido: uma requisição só, mesmo com as retentativas padrão do SDK.
    expect(fetchFalso).toHaveBeenCalledTimes(1);
  });
});

describe("PC-084 — o knob e o caminho do motor", () => {
  it("padrão de 90 s; 0 desliga; valor inválido derruba o boot com o nome da variável", () => {
    expect(TEMPO_MAXIMO_POR_REQUISICAO_MS).toBe(90_000);
    expect(llmEdgeConfigFromEnv({}).requestTimeoutMs).toBe(90_000);
    expect(llmEdgeConfigFromEnv({ LLM_REQUEST_TIMEOUT_MS: "45000" }).requestTimeoutMs).toBe(45_000);
    expect(llmEdgeConfigFromEnv({ LLM_REQUEST_TIMEOUT_MS: 0 }).requestTimeoutMs).toBe(0);
    expect(() => llmEdgeConfigFromEnv({ LLM_REQUEST_TIMEOUT_MS: "abc" })).toThrow(/LLM_REQUEST_TIMEOUT_MS/);
  });

  it("runModelCall cria o registro com o teto (e só ele: transcrição e mídia ficam sem)", () => {
    const fonte = readFileSync(join(process.cwd(), "lib/agent-engine/edge/llm/run-model-call.ts"), "utf8");
    expect(fonte).toMatch(/cfg\.requestTimeoutMs \?\? TEMPO_MAXIMO_POR_REQUISICAO_MS/);
    expect(fonte).toMatch(/tempoMaximoPorRequisicaoMs: tetoPorRequisicao/);
    for (const arquivo of ["lib/messaging/media/escada-de-transcricao.ts", "workers/media-derive-worker.ts"]) {
      const f = readFileSync(join(process.cwd(), arquivo), "utf8");
      expect(f).toMatch(/createDefaultRegistry\(\)/);
    }
  });

  it("o worker declara o knob (senão o loadEnv o removeria e valeria só o padrão)", () => {
    const fonte = readFileSync(join(process.cwd(), "lib/agent-engine/env.ts"), "utf8");
    expect(fonte).toMatch(/LLM_REQUEST_TIMEOUT_MS: z\.coerce\.number\(\)\.int\(\)\.min\(0\)\.default\(90_000\)/);
  });
});
