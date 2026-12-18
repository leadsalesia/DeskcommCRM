/**
 * PC-083 — a nova tentativa do mesmo turno não perde a mensagem nova.
 *
 * O caso real (17/12/2026): a 1ª tentativa mandou "para quando você pretende
 * fazer?" (seq 1, aceita) e travou; a fila rodou o job de novo, a 2ª tentativa
 * leu a resposta nova do lead e escreveu a pergunta seguinte — que saiu com o
 * seq 1 de novo, voltou `already_sent` do livro e nunca chegou ao canal.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sendWithLedger } from "@/lib/agent-engine/edge/crm/send-ledger";
import {
  STATUS_DA_MENSAGEM_QUE_SAIU,
  STATUS_DO_LIVRO_QUE_SAIU,
  lerSaidasAnterioresDoJob,
  seqBaseDaExecucao,
} from "@/lib/agent-engine/edge/crm/seq-da-nova-tentativa";
import { SEQ_DO_DIALOGO_DA_PLATAFORMA } from "@/lib/agent-engine/edge/crm/seq-do-dialogo";

type Linha = {
  id: string;
  organization_id: string;
  job_id: string;
  seq: number;
  status: string;
  body_hash: string;
  crm_message_id: string | null;
};

const ORG = "00000000-0000-4000-8000-000000000001";
const JOB = "00000000-0000-4000-8000-0000000000aa";

/** Livro de envios em memória com a mesma unicidade (org, job, seq) do banco. */
function livroEmMemoria(linhas: Linha[]) {
  let n = 0;
  return {
    async create(i: { tenantId: string; jobId: string; seq: number }, hash: string) {
      if (linhas.some((l) => l.organization_id === i.tenantId && l.job_id === i.jobId && l.seq === i.seq)) {
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      }
      const id = `chave-${++n}`;
      linhas.push({
        id,
        organization_id: i.tenantId,
        job_id: i.jobId,
        seq: i.seq,
        status: "requested",
        body_hash: hash,
        crm_message_id: null,
      });
      return id;
    },
    async find(i: { tenantId: string; jobId: string; seq: number }) {
      const l = linhas.find((x) => x.organization_id === i.tenantId && x.job_id === i.jobId && x.seq === i.seq);
      return l ? { id: l.id, status: l.status as never, crm_message_id: l.crm_message_id } : null;
    },
    async rotate(): Promise<string> {
      throw new Error("não usado neste caso");
    },
    async message() {
      return null;
    },
    async update(_org: string, key: string, status: string, id: string | null) {
      const l = linhas.find((x) => x.id === key);
      if (l) {
        l.status = status;
        l.crm_message_id = id ?? l.crm_message_id;
      }
    },
  };
}

/** Banco falso que só devolve a linha pronta e guarda SQL e parâmetros (o SQL é provado no invariante). */
function bancoQueResponde(linha: { maior_seq: number | null; lead_escreveu_depois: boolean | null }) {
  const query = vi.fn(async (_sql: string, _params: unknown[]) => ({ rows: [linha] }));
  return { query } as unknown as Parameters<typeof lerSaidasAnterioresDoJob>[0] & { query: typeof query };
}

const linhaAceita = (seq: number, status = "accepted"): Linha => ({
  id: `antiga-${seq}-${status}`,
  organization_id: ORG,
  job_id: JOB,
  seq,
  status,
  body_hash: `hash-${seq}`,
  crm_message_id: `msg-${seq}`,
});

describe("PC-083 — nova tentativa não reusa o seq de mensagem já aceita", () => {
  it("o defeito: com o seq reiniciado, o texto NOVO volta already_sent e não chega ao canal", async () => {
    const linhas = [linhaAceita(1)];
    const canal = vi.fn(async (_key: string, id: string) => ({ id, status: "sent" }));
    const r = await sendWithLedger(
      livroEmMemoria(linhas),
      { tenantId: ORG, leadId: null, jobId: JOB, seq: 1, body: "Você já tem advogado cuidando disso?" },
      canal,
    );
    expect(r.kind).toBe("already_sent");
    expect(canal).not.toHaveBeenCalled();
  });

  it("o conserto: a nova tentativa numera depois da já aceita e o texto novo sai", async () => {
    const linhas = [linhaAceita(1)];
    const base = seqBaseDaExecucao({ maiorSeqQueSaiu: 1, leadEscreveuDepois: true });
    expect(base).toBe(1);
    const canal = vi.fn(async (_key: string, id: string) => ({ id, status: "sent" }));
    const r = await sendWithLedger(
      livroEmMemoria(linhas),
      { tenantId: ORG, leadId: null, jobId: JOB, seq: base + 1, body: "Você já tem advogado cuidando disso?" },
      canal,
    );
    expect(r.kind).toBe("sent");
    expect(canal).toHaveBeenCalledTimes(1);
    expect(linhas.map((l) => [l.seq, l.status])).toEqual([
      [1, "accepted"],
      [2, "accepted"],
    ]);
  });

  it("a régua: base só quando o lead escreveu depois do que já saiu", () => {
    expect(seqBaseDaExecucao({ maiorSeqQueSaiu: 2, leadEscreveuDepois: true })).toBe(2);
    // Sem mensagem nova do lead: base zero, a colisão segue suprimindo a fala repetida.
    expect(seqBaseDaExecucao({ maiorSeqQueSaiu: 2, leadEscreveuDepois: false })).toBe(0);
    expect(seqBaseDaExecucao({ maiorSeqQueSaiu: 0, leadEscreveuDepois: true })).toBe(0);
  });

  it("sem mensagem nova do lead, a 2ª execução que repete a fala segue suprimida (sem envio em dobro)", async () => {
    const linhas = [linhaAceita(1)];
    const canal = vi.fn(async (_key: string, id: string) => ({ id, status: "sent" }));
    const base = seqBaseDaExecucao({ maiorSeqQueSaiu: 1, leadEscreveuDepois: false });
    const r = await sendWithLedger(
      livroEmMemoria(linhas),
      { tenantId: ORG, leadId: null, jobId: JOB, seq: base + 1, body: "Para quando você pretende fazer?" },
      canal,
    );
    expect(r.kind).toBe("already_sent");
    expect(canal).not.toHaveBeenCalled();
  });

  it("a leitura filtra por organização, job e conversa, com os status que provam a saída e sem o recibo 101", async () => {
    expect([...STATUS_DO_LIVRO_QUE_SAIU]).toEqual(["accepted", "queued"]);
    expect([...STATUS_DA_MENSAGEM_QUE_SAIU]).toEqual(["queued", "sent", "delivered", "read"]);
    const db = bancoQueResponde({ maior_seq: 3, lead_escreveu_depois: true });
    const CONV = "00000000-0000-4000-8000-0000000000cc";
    expect(await lerSaidasAnterioresDoJob(db, ORG, JOB, CONV)).toEqual({ maiorSeqQueSaiu: 3, leadEscreveuDepois: true });
    const [sql, params] = db.query.mock.calls[0]!;
    expect(sql).toMatch(/l\.organization_id = \$1/);
    expect(sql).toMatch(/l\.job_id = \$2/);
    expect(sql).toMatch(/i\.conversation_id = \$3/);
    expect(sql).toMatch(/l\.status = 'requested'/);
    expect(params).toEqual([
      ORG,
      JOB,
      CONV,
      ["accepted", "queued"],
      SEQ_DO_DIALOGO_DA_PLATAFORMA,
      ["queued", "sent", "delivered", "read"],
    ]);
  });

  it("job sem nada que saiu: zero e sem mensagem nova", async () => {
    expect(await lerSaidasAnterioresDoJob(bancoQueResponde({ maior_seq: null, lead_escreveu_depois: false }), ORG, JOB, "c")).toEqual({
      maiorSeqQueSaiu: 0,
      leadEscreveuDepois: false,
    });
  });
});

describe("PC-083 — o turno usa a base em TODO envio", () => {
  const fonte = readFileSync(join(process.cwd(), "lib/agent-engine/agent/inbound-turn.ts"), "utf8");

  it("todo liveChannel().send do turno leva `seq: seqBase + seq`", () => {
    const envios = fonte.split("liveChannel().send({").slice(1);
    expect(envios.length).toBeGreaterThan(0);
    for (const corpo of envios) {
      const bloco = corpo.slice(0, corpo.indexOf("});"));
      expect(bloco).toMatch(/\bseq: seqBase \+ seq,/);
      expect(bloco).not.toMatch(/^\s*seq,\s*$/m);
    }
  });

  it("a base é lida em toda execução de inbound_turn fora do preview (o job pode voltar à fila sem gastar tentativa)", () => {
    expect(fonte).toMatch(
      /if \(!preview && liveJob\(\)\.kind === 'inbound_turn'\) \{\s*try \{\s*const saidas = await lerSaidasAnterioresDoJob\(pool, tenantId, liveJob\(\)\.id, input\.conversationId\);\s*seqBase = seqBaseDaExecucao\(saidas\);/,
    );
  });

  it("follow-up e resposta de caso nunca ganham base: a mensagem do lead já tem o próprio job de resposta", () => {
    const i = fonte.indexOf("let seqBase = 0;");
    const bloco = fonte.slice(i, fonte.indexOf("// O que o modelo de fato mandou neste turno", i));
    // A única atribuição da base está dentro do ramo de inbound_turn.
    const atribuicoes = [...bloco.matchAll(/^\s+seqBase = /gm)];
    expect(atribuicoes).toHaveLength(1);
    expect(bloco.indexOf("liveJob().kind === 'inbound_turn'")).toBeLessThan(atribuicoes[0]!.index!);
  });

  it("o teto de envios por turno segue contando só as mensagens desta tentativa", () => {
    expect(fonte).toMatch(/if \(seq >= maxSendsPerTurn\)/);
    expect(fonte).not.toMatch(/seqBase \+ seq >= maxSendsPerTurn/);
  });
});
