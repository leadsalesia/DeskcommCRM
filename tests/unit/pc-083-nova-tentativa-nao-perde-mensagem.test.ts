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
  STATUS_QUE_JA_SAIRAM,
  seqBaseDaNovaTentativa,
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

/** Banco falso que aplica os mesmos filtros que o SQL de `seqBaseDaNovaTentativa`. */
function bancoQueFiltra(linhas: Linha[]) {
  const query = vi.fn(async (_sql: string, params: unknown[]) => {
    const [org, job, status, teto] = params as [string, string, string[], number];
    const seqs = linhas
      .filter((l) => l.organization_id === org && l.job_id === job && status.includes(l.status) && l.seq < teto)
      .map((l) => l.seq);
    return { rows: [{ seq: seqs.length ? Math.max(...seqs) : null }] };
  });
  return { query } as unknown as Parameters<typeof seqBaseDaNovaTentativa>[0] & { query: typeof query };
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
    const base = await seqBaseDaNovaTentativa(bancoQueFiltra(linhas), ORG, JOB);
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

  it("a base conta só o que o canal aceitou ou enfileirou, fora o recibo do diálogo da plataforma", async () => {
    expect([...STATUS_QUE_JA_SAIRAM]).toEqual(["accepted", "queued"]);
    const linhas = [
      linhaAceita(1),
      linhaAceita(2, "queued"),
      linhaAceita(3, "failed"), // dono: reenvio do mesmo texto, pelo MESMO seq
      linhaAceita(4, "vetoed"), // dono: opt-out, a colisão devolve blocked
      linhaAceita(5, "requested"), // dono: reconciliação pelo MESMO seq
      linhaAceita(SEQ_DO_DIALOGO_DA_PLATAFORMA), // não é fala do turno
    ];
    const db = bancoQueFiltra(linhas);
    expect(await seqBaseDaNovaTentativa(db, ORG, JOB)).toBe(2);
    const [sql, params] = db.query.mock.calls[0]!;
    expect(sql).toMatch(/organization_id = \$1/);
    expect(sql).toMatch(/job_id = \$2/);
    expect(params).toEqual([ORG, JOB, ["accepted", "queued"], SEQ_DO_DIALOGO_DA_PLATAFORMA]);
  });

  it("job sem nada aceito: base zero (1ª tentativa ou falha antes do canal)", async () => {
    expect(await seqBaseDaNovaTentativa(bancoQueFiltra([]), ORG, JOB)).toBe(0);
    expect(await seqBaseDaNovaTentativa(bancoQueFiltra([linhaAceita(1, "failed")]), ORG, JOB)).toBe(0);
  });
});

describe("PC-083 — o turno usa a base em TODO envio e só na nova tentativa", () => {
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

  it("a base só é lida na nova tentativa, fora do preview", () => {
    expect(fonte).toMatch(
      /if \(!preview && liveJob\(\)\.attempts > 1\) \{\s*try \{\s*seqBase = await seqBaseDaNovaTentativa\(pool, tenantId, liveJob\(\)\.id\);/,
    );
  });

  it("o teto de envios por turno segue contando só as mensagens desta tentativa", () => {
    expect(fonte).toMatch(/if \(seq >= maxSendsPerTurn\)/);
    expect(fonte).not.toMatch(/seqBase \+ seq >= maxSendsPerTurn/);
  });
});
