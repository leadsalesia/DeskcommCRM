import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { ChannelAdapter, ChannelSendInput, ChannelSendResult } from "../channel-adapter";
import type { Queryable } from "../queue/queue";
import { reenviarOMesmoTexto } from "./reenvio-do-mesmo-texto";

type Linha = {
  seq: number;
  status: string;
  msg_status: string | null;
  lead_escreveu_depois?: boolean;
  body: string | null;
  type: string | null;
  template_name: string | null;
  media_url: string | null;
};

function livro(linhas: Linha[], escritas: string[] = []): Queryable {
  return {
    query: async (sql: string) => {
      if (sql.includes("with livro")) return { rows: linhas, rowCount: linhas.length };
      // reconcileAcceptedSend: acha a linha, confere a mensagem e acerta o livro.
      escritas.push(sql);
      if (sql.startsWith("select * from send_ledger"))
        return { rows: [{ id: "k", status: "failed", crm_message_id: "m" }], rowCount: 1 };
      if (sql.startsWith("select id,status from messages"))
        return { rows: [{ id: "m", status: "delivered" }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Queryable;
}

function canal(respostas: ChannelSendResult["kind"][]): {
  canal: ChannelAdapter;
  enviados: ChannelSendInput[];
} {
  const enviados: ChannelSendInput[] = [];
  const c = {
    send: async (i: ChannelSendInput): Promise<ChannelSendResult> => {
      enviados.push(i);
      const kind = respostas.shift() ?? "sent";
      if (kind === "unavailable") return { kind, reason: "teste" };
      if (kind === "blocked") return { kind, idempotencyKey: "k" };
      if (kind === "sent") return { kind, idempotencyKey: "k", messageId: "m" };
      return { kind, idempotencyKey: "k", messageId: null };
    },
  } as unknown as ChannelAdapter;
  return { canal: c, enviados };
}

const base = {
  tenantId: "org",
  leadId: "lead",
  conversationId: "conv",
  jobId: "job",
  contatoBloqueado: false,
  contatoAnonimizado: false,
};
const texto = (seq: number, status: string, body = `texto ${seq}`): Linha => ({
  seq,
  status,
  msg_status: status === "failed" ? "failed" : "sent",
  body,
  type: "text",
  template_name: null,
  media_url: null,
});

describe("reenviarOMesmoTexto (30/11: a IA reescrevia a resposta a cada tentativa)", () => {
  it("sem falha no livro: nada (o turno segue normal)", async () => {
    const { canal: c, enviados } = canal([]);
    const r = await reenviarOMesmoTexto(livro([texto(1, "accepted")]), c, base);
    expect(r.desfecho).toBe("nada");
    expect(enviados).toHaveLength(0);
  });

  it("falha de texto: reenvia o MESMO corpo pelo mesmo seq, sem reescrever", async () => {
    const { canal: c, enviados } = canal(["sent"]);
    const r = await reenviarOMesmoTexto(
      livro([texto(1, "accepted"), texto(2, "failed", "Oi! Como posso te chamar?")]),
      c,
      base,
    );
    expect(r).toEqual({ desfecho: "reenviado", reenviadas: 1 });
    expect(enviados).toHaveLength(1);
    expect(enviados[0]).toMatchObject({ seq: 2, body: "Oi! Como posso te chamar?", jobId: "job" });
  });

  it("canal ainda fora: falhou (a fila tenta de novo, sem modelo)", async () => {
    const { canal: c } = canal(["failed"]);
    expect((await reenviarOMesmoTexto(livro([texto(1, "failed")]), c, base)).desfecho).toBe("falhou");
    const { canal: c2 } = canal(["unavailable"]);
    expect((await reenviarOMesmoTexto(livro([texto(1, "failed")]), c2, base)).desfecho).toBe("falhou");
  });

  it("queued conta como a caminho", async () => {
    const { canal: c } = canal(["queued"]);
    expect((await reenviarOMesmoTexto(livro([texto(1, "failed")]), c, base)).desfecho).toBe("reenviado");
  });

  it("contato bloqueado: desiste sem enviar", async () => {
    const { canal: c, enviados } = canal([]);
    const r = await reenviarOMesmoTexto(livro([texto(1, "failed")]), c, {
      ...base,
      contatoBloqueado: true,
    });
    expect(r.desfecho).toBe("desistiu");
    expect(enviados).toHaveLength(0);
  });

  it("falha que não é texto simples (modelo ou mídia): desiste, não reescreve", async () => {
    const { canal: c, enviados } = canal([]);
    const modelo = { ...texto(1, "failed"), template_name: "retomada" };
    expect((await reenviarOMesmoTexto(livro([modelo]), c, base)).desfecho).toBe("desistiu");
    const midia = { ...texto(1, "failed"), media_url: "x", type: "image" };
    expect((await reenviarOMesmoTexto(livro([midia]), c, base)).desfecho).toBe("desistiu");
    const vazio = texto(1, "failed", "  ");
    expect((await reenviarOMesmoTexto(livro([vazio]), c, base)).desfecho).toBe("desistiu");
    expect(enviados).toHaveLength(0);
  });

  it("bloqueio no meio: para e desiste", async () => {
    const { canal: c, enviados } = canal(["sent", "blocked"]);
    const r = await reenviarOMesmoTexto(
      livro([texto(1, "failed"), texto(2, "failed"), texto(3, "failed")]),
      c,
      base,
    );
    expect(r.desfecho).toBe("desistiu");
    expect(r.reenviadas).toBe(1);
    expect(r.bloqueio?.kind).toBe("blocked");
    expect(enviados).toHaveLength(2);
  });

  it("lead escreveu depois da falha: nada (o turno roda com a mensagem nova)", async () => {
    const { canal: c, enviados } = canal([]);
    const r = await reenviarOMesmoTexto(
      livro([{ ...texto(1, "failed"), lead_escreveu_depois: true }]),
      c,
      base,
    );
    expect(r.desfecho).toBe("nada");
    expect(enviados).toHaveLength(0);
  });

  it("contato anonimizado: desiste sem enviar", async () => {
    const { canal: c, enviados } = canal([]);
    const r = await reenviarOMesmoTexto(livro([texto(1, "failed")]), c, {
      ...base,
      contatoAnonimizado: true,
    });
    expect(r.desfecho).toBe("desistiu");
    expect(enviados).toHaveLength(0);
  });

  it("bolha posterior já aceita: desiste (sairia fora de ordem)", async () => {
    const { canal: c, enviados } = canal([]);
    const r = await reenviarOMesmoTexto(livro([texto(1, "failed"), texto(2, "accepted")]), c, base);
    expect(r.desfecho).toBe("desistiu");
    expect(enviados).toHaveLength(0);
  });

  it("ack tardio (mensagem já entregue): não reenvia e acerta o livro", async () => {
    const { canal: c, enviados } = canal([]);
    const escritas: string[] = [];
    const r = await reenviarOMesmoTexto(
      livro([{ ...texto(1, "failed"), msg_status: "delivered" }], escritas),
      c,
      base,
    );
    expect(r).toEqual({ desfecho: "reenviado", reenviadas: 0 });
    expect(enviados).toHaveLength(0);
    expect(escritas.some((q) => q.startsWith("update send_ledger"))).toBe(true);
  });
});

/**
 * Encaixe no turno (estrutural: a ordem no código-fonte de `executarTurnoDoAgente`).
 * Prova que o reenvio roda ANTES de toda chamada de modelo do turno e que o veto
 * aplica o mesmo `applySendOutcome` do turno normal. Não é prova de comportamento
 * do turno inteiro (isso fica com o e2e e com a medição no dia seguinte).
 */
describe("encaixe do reenvio no turno", () => {
  const fonte = readFileSync(join(process.cwd(), "lib/agent-engine/agent/inbound-turn.ts"), "utf8");
  const inicio = fonte.indexOf("async function executarTurnoDoAgente(");
  const turno = fonte.slice(inicio);
  const reenvio = turno.indexOf("reenviarOMesmoTexto(pool");

  it("roda dentro do turno e antes de qualquer runModelCall", () => {
    expect(inicio).toBeGreaterThan(-1);
    expect(reenvio).toBeGreaterThan(-1);
    const primeiraChamada = turno.indexOf("runModelCall(");
    expect(primeiraChamada).toBeGreaterThan(reenvio);
  });

  it("só na nova tentativa, fora do preview, com opt-out e LGPD da abertura", () => {
    const trecho = turno.slice(reenvio - 200, reenvio + 600);
    expect(trecho).toContain("!preview && liveJob().attempts > 1");
    expect(trecho).toContain("contatoBloqueado: optedOutThisTurn");
    expect(trecho).toContain("contatoAnonimizado: lgpd.isAnonymized");
  });

  it("veto aplica applySendOutcome e desistência cancela o job", () => {
    const trecho = turno.slice(reenvio, reenvio + 2500);
    expect(trecho).toContain("applySendOutcome(");
    expect(trecho).toContain("cancelJob(");
    expect(trecho).toContain("fn_followup_turno_descartado");
  });
});
