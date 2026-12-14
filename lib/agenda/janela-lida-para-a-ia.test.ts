import { describe, expect, it } from "vitest";

import { janelaLidaParaAIa } from "./consulta";

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const AGORA = new Date("2026-12-14T18:00:00Z"); // seg 15h em SP
const CONTA = "2026-12-22T03:00:00.000Z"; // fim do 5º dia útil

let filtroNeq: string | null = null;

function db(opcoes: {
  settings: unknown;
  conexoes?: Array<{ id: string }>;
  agendas?: Array<{ sync_coverage: unknown }>;
  erroAgendas?: boolean;
}) {
  return {
    from: (tabela: string) => {
      const c = {
        select: () => c,
        eq: () => c,
        neq: (_coluna: string, valor: string) => {
          filtroNeq = valor;
          return c;
        },
        in: async () =>
          opcoes.erroAgendas ? { data: null, error: { message: "x" } } : { data: opcoes.agendas ?? [], error: null },
        maybeSingle: async () => ({ data: { settings: opcoes.settings, timezone: "America/Sao_Paulo" }, error: null }),
        then: (ok: (v: unknown) => unknown) =>
          Promise.resolve(tabela === "calendar_connections" ? { data: opcoes.conexoes ?? [], error: null } : { data: [], error: null }).then(ok),
      };
      return c;
    },
  } as never;
}

describe("janelaLidaParaAIa — PC-079", () => {
  it("chave desligada: sem recorte", async () => {
    expect(await janelaLidaParaAIa(db({ settings: {} }), ORG, AGORA)).toBeNull();
  });
  it("sem Google: vale a conta dos dias úteis", async () => {
    const j = await janelaLidaParaAIa(db({ settings: { agenda_google_janela_dias_uteis: 5 } }), ORG, AGORA);
    expect(j?.fim.toISOString()).toBe(CONTA);
    expect(j?.ultimoDia).toBe("2026-12-21");
  });
  it("cobertura atrasada (releitura falhou): vale o que foi LIDO, não a conta", async () => {
    const j = await janelaLidaParaAIa(
      db({
        settings: { agenda_google_janela_dias_uteis: 5 },
        conexoes: [{ id: "c1" }],
        agendas: [
          { sync_coverage: { window_end: CONTA } },
          { sync_coverage: { window_end: "2026-12-19T03:00:00.000Z" } },
        ],
      }),
      ORG,
      AGORA,
    );
    expect(j?.ultimoDia).toBe("2026-12-18");
  });
  it("agenda que conta e nunca concluiu leitura: nada a oferecer", async () => {
    const j = await janelaLidaParaAIa(
      db({ settings: { agenda_google_janela_dias_uteis: 5 }, conexoes: [{ id: "c1" }], agendas: [{ sync_coverage: null }] }),
      ORG,
      AGORA,
    );
    expect(j?.fim.getTime()).toBe(AGORA.getTime());
  });
  it("erro ao ler as agendas: nada a oferecer (borda segura)", async () => {
    const j = await janelaLidaParaAIa(
      db({ settings: { agenda_google_janela_dias_uteis: 5 }, conexoes: [{ id: "c1" }], erroAgendas: true }),
      ORG,
      AGORA,
    );
    expect(j?.fim.getTime()).toBe(AGORA.getTime());
  });
  it("conexão com token vencido continua na conta: só a DESCONECTADA sai", async () => {
    filtroNeq = null;
    const j = await janelaLidaParaAIa(
      db({
        settings: { agenda_google_janela_dias_uteis: 5 },
        conexoes: [{ id: "token-vencido" }],
        agendas: [{ sync_coverage: { window_end: "2026-12-18T03:00:00.000Z" } }],
      }),
      ORG,
      AGORA,
    );
    expect(filtroNeq).toBe("disconnected");
    expect(j?.ultimoDia).toBe("2026-12-17");
  });
});
