import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { JobRow } from "@/lib/agent-engine/queue/queue";
import { AgenteRepublicadoError, StaleServiceBoundaryError } from "@/lib/atendimento/fronteira";

const mocks = vi.hoisted(() => ({ cancel: vi.fn(), fail: vi.fn(), discard: vi.fn(), notify: vi.fn() }));
vi.mock("@/lib/agent-engine/queue/queue", () => ({ cancelJob: mocks.cancel, failJob: mocks.fail }));
vi.mock("@/lib/atendimento/descartar-followup-obsoleto", () => ({ descartarFollowupObsoleto: mocks.discard }));
vi.mock("@/lib/atendimento/aviso-caso-obsoleto", () => ({ avisarRespostaDeCasoObsoleto: mocks.notify }));
import { disporJobAposFalha } from "@/workers/agent-worker/dispor-job-apos-falha";
import { refazComAVersaoNova } from "@/workers/agent-worker/refaz-com-a-versao-nova";

const pool = {} as Pool;
const log = { warn: vi.fn() };
const job = { id: "job", organization_id: "org", kind: "followup_turn", payload: {}, locked_by: "worker", claim_acquired_at: "2026-10-08T12:00:00.123456Z" } as JobRow;
beforeEach(() => vi.clearAllMocks());

it("o ramo do catch de follow-up obsoleto usa o descarte e seu log, não fail/retry", async () => {
  await disporJobAposFalha(pool, job, "worker", new StaleServiceBoundaryError(), true, log);
  expect(mocks.discard).toHaveBeenCalledWith(pool, job, "worker", log);
  expect(mocks.cancel).not.toHaveBeenCalled();
  expect(mocks.fail).not.toHaveBeenCalled();
});
it("caso obsoleto avisa antes de cancelar com o lease original", async () => {
  const caso = { ...job, kind: "case_reply_turn", payload: { case_id: "case" } } as JobRow;
  await disporJobAposFalha(pool, caso, "worker", new StaleServiceBoundaryError(), true, log);
  expect(mocks.notify).toHaveBeenCalledWith(pool, "org", "case");
  expect(mocks.cancel).toHaveBeenCalledWith(pool, "job", "worker", "service_boundary_stale", job.claim_acquired_at);
  expect(mocks.notify.mock.invocationCallOrder[0]).toBeLessThan(mocks.cancel.mock.invocationCallOrder[0]!);
  expect(mocks.discard).not.toHaveBeenCalled();
});
it("outro veto permanente preserva cancelamento, sem criar descarte de follow-up", async () => {
  await disporJobAposFalha(pool, job, "worker", new Error("veto\nmais detalhes"), true, log);
  expect(mocks.cancel).toHaveBeenCalledWith(pool, "job", "worker", "veto", job.claim_acquired_at);
  expect(mocks.discard).not.toHaveBeenCalled();
});
it("falha transitória mantém retry com precisão do lease", async () => {
  const error = new Error("banco indisponível");
  await disporJobAposFalha(pool, job, "worker", error, false, log);
  expect(mocks.fail).toHaveBeenCalledWith(pool, "job", "worker", error, job.claim_acquired_at);
  expect(mocks.discard).not.toHaveBeenCalled();
});
it("falha de armazenamento propaga ao catch de falha dupla", async () => {
  mocks.discard.mockRejectedValueOnce(new Error("descarte indisponível"));
  await expect(disporJobAposFalha(pool, job, "worker", new StaleServiceBoundaryError(), true, log)).rejects.toThrow("descarte indisponível");
});
it("conexão que não abre: insiste em registrar a falha em vez de deixar o job para o reaper", async () => {
  const original = new Error("falha do turno");
  mocks.fail
    .mockRejectedValueOnce(new Error("timeout expired"))
    .mockRejectedValueOnce(new Error("timeout expired"))
    .mockResolvedValueOnce(null);
  await disporJobAposFalha(pool, job, "worker", original, false, log);
  expect(mocks.fail).toHaveBeenCalledTimes(3);
  expect(mocks.fail).toHaveBeenLastCalledWith(pool, "job", "worker", original, job.claim_acquired_at);
});
it("conexão que não abre: desiste na terceira e propaga ao catch de falha dupla", async () => {
  mocks.fail.mockRejectedValue(new Error("timeout expired"));
  await expect(disporJobAposFalha(pool, job, "worker", new Error("x"), false, log)).rejects.toThrow("timeout expired");
  expect(mocks.fail).toHaveBeenCalledTimes(3);
  mocks.fail.mockReset();
});
it("erro que não é de abertura não é repetido", async () => {
  mocks.fail.mockRejectedValueOnce(new Error("Query read timeout"));
  await expect(disporJobAposFalha(pool, job, "worker", new Error("x"), false, log)).rejects.toThrow("Query read timeout");
  expect(mocks.fail).toHaveBeenCalledTimes(1);
});

// PC-112 — a conversa como `jaNaoHaOQueResponder` a lê: `respondida` = o nosso
// último envio é mais novo que a última mensagem da pessoa.
const conversa = (respondida: boolean) => ({ query: vi.fn(async () => ({ rows: [{ respondida }] })) }) as never;
const inbound = { ...job, kind: "inbound_turn", payload: { conversation_id: "conversa" } } as unknown as JobRow;

it("PC-112: publicaram antes do primeiro envio, a pessoa espera: o turno se refaz", async () => {
  const erro = new AgenteRepublicadoError();
  expect(await refazComAVersaoNova(conversa(false), erro, inbound)).toBe(true);
  await disporJobAposFalha(pool, inbound, "worker", erro, false, log);
  expect(mocks.fail).toHaveBeenCalledWith(pool, "job", "worker", erro, job.claim_acquired_at);
  expect(mocks.cancel).not.toHaveBeenCalled();
});
it("PC-112: publicaram depois de a resposta sair: não refaz, para não mandar outra por cima", async () => {
  expect(await refazComAVersaoNova(conversa(true), new AgenteRepublicadoError(), inbound)).toBe(false);
});
it("PC-112: sem conseguir ler a conversa, descarta como antes e não derruba o worker", async () => {
  const semBanco = { query: vi.fn(async () => Promise.reject(new Error("banco fora"))) } as never;
  expect(await refazComAVersaoNova(semBanco, new AgenteRepublicadoError(), inbound)).toBe(false);
});
it("PC-112: follow-up, caso e operador seguem no próprio descarte", async () => {
  for (const kind of ["followup_turn", "case_reply_turn", "operator_turn"] as const) {
    expect(await refazComAVersaoNova(conversa(false), new AgenteRepublicadoError(), { ...inbound, kind })).toBe(false);
  }
});
it("PC-112: atendimento que mudou de dono ou acabou continua cancelado", async () => {
  expect(await refazComAVersaoNova(conversa(false), new StaleServiceBoundaryError(), inbound)).toBe(false);
});
it("PC-112: o worker pergunta por essa regra antes de decidir que o descarte é definitivo", () => {
  const fonte = readFileSync("workers/agent-worker/main.ts", "utf8");
  expect(fonte).toContain("const refaz = await refazComAVersaoNova(pool, err, job);");
  expect(fonte).toContain("(err instanceof StaleServiceBoundaryError && !refaz) || ehVetoPermanenteDeNegocio(err)");
});
