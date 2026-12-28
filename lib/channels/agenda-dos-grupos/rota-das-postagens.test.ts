import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { createAdminClient } from "@/lib/supabase/admin";
import { bancoFalso } from "@/tests/helpers/banco-falso-da-abordagem";

import { GET, POST } from "@/app/api/v1/agenda-dos-grupos/postagens/route";

vi.mock("@/lib/auth/require-role", () => ({ requireRole: vi.fn() }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));

/** PC-102: a opção de marcar todos vai do pedido até a linha gravada, e só quando pedida. */

const ORG = "22222222-2222-4222-8222-222222222222";
const USUARIO = "11111111-1111-4111-8111-111111111111";
const SESSAO = "33333333-3333-4333-8333-333333333333";
const GRUPO = "120363000000000001@g.us";
const AGORA = new Date("2026-12-21T17:00:00Z");

let banco: ReturnType<typeof bancoFalso>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: AGORA, toFake: ["Date"] });
  banco = bancoFalso({
    organizations: [{ id: ORG, timezone: "America/Sao_Paulo" }],
    agenda_grupos_config: [
      { organization_id: ORG, ligada: true, ritmo_unidade: "dia", ritmo_maximo: 2, janela_inicio: 8, janela_fim: 20, dias: [1, 2, 3, 4, 5, 6] },
    ],
    channel_sessions: [{ id: SESSAO, organization_id: ORG, provider: "waha", archived_at: null }],
    channel_session_groups: [{ id: "g1", organization_id: ORG, channel_session_id: SESSAO, group_chat_id: GRUPO, enabled: true }],
    agenda_grupos_postagens: [],
  });
  vi.mocked(createAdminClient).mockReturnValue(banco.admin);
  vi.mocked(requireRole).mockResolvedValue({ ok: true, org: { orgId: ORG }, user: { id: USUARIO } } as never);
});

afterEach(() => vi.useRealTimers());

const programar = (extra: Record<string, unknown> = {}) =>
  POST(
    new NextRequest("http://crm.teste/api/v1/agenda-dos-grupos/postagens", {
      method: "POST",
      body: JSON.stringify({
        channel_session_id: SESSAO,
        grupos: [GRUPO],
        tipo: "texto",
        texto: "Bom dia, grupo",
        enviar_em: "2026-12-21T18:00:00Z",
        ...extra,
      }),
    }),
  );

describe("POST /api/v1/agenda-dos-grupos/postagens · marcar todos", () => {
  it("com o pedido, a linha é gravada marcando todos e a auditoria registra", async () => {
    const res = await programar({ marcar_todos: true });
    expect(res.status).toBe(200);
    expect(banco.tabelas.agenda_grupos_postagens).toEqual([
      expect.objectContaining({ organization_id: ORG, group_chat_id: GRUPO, marcar_todos: true }),
    ]);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "grupo.agenda_programada", metadata: expect.objectContaining({ marcar_todos: true }) }),
    );
  });

  it("a lista e a resposta pedem a coluna ao banco, e só gerente ou acima chega aqui", async () => {
    const lidas: string[] = [];
    const real = banco.admin as unknown as { from: (t: string) => { select: (c?: string) => unknown } };
    vi.mocked(createAdminClient).mockReturnValue({
      from: (t: string) => {
        const q = real.from(t);
        const select = q.select;
        q.select = (c?: string) => {
          if (t === "agenda_grupos_postagens" && c?.includes("serie_id")) lidas.push(c);
          return select(c);
        };
        return q;
      },
    } as never);
    expect((await programar({ marcar_todos: true })).status).toBe(200);
    expect((await GET(new NextRequest("http://crm.teste/api/v1/agenda-dos-grupos/postagens"))).status).toBe(200);
    expect(lidas).toHaveLength(2);
    for (const c of lidas) expect(c.split(/,\s*/)).toContain("marcar_todos");
    expect(vi.mocked(requireRole).mock.calls.map(([papel]) => papel)).toEqual(["manager", "manager"]);
  });

  it("sem o campo, a linha é gravada sem marcar ninguém", async () => {
    const res = await programar();
    expect(res.status).toBe(200);
    expect(banco.tabelas.agenda_grupos_postagens![0]).toMatchObject({ marcar_todos: false });
    expect(vi.mocked(audit).mock.calls[0]![0].metadata).not.toHaveProperty("marcar_todos");
  });

  it("enquete com o pedido: recusada com a frase, e nada é gravado", async () => {
    const res = await programar({ tipo: "enquete", texto: undefined, enquete_codigo: "primeiro-passo", marcar_todos: true });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/Áudio e enquete não marcam/);
    expect(banco.tabelas.agenda_grupos_postagens).toEqual([]);
  });
});

describe("POST /api/v1/agenda-dos-grupos/postagens · abrir e fechar o grupo (PC-108)", () => {
  const acesso = (tipo: string, enviar_em: string) => programar({ tipo, texto: undefined, enviar_em });
  const jaTem = (tipo: string, enviar_em: string) => ({ id: `x-${tipo}-${enviar_em}`, organization_id: ORG, group_chat_id: GRUPO, tipo, status: "enviada", enviar_em });

  it("grava só o tipo, o grupo e a hora, mesmo com o ritmo do dia cheio", async () => {
    banco.tabelas.agenda_grupos_postagens!.push(jaTem("texto", "2026-12-21T13:00:00Z"), jaTem("texto", "2026-12-21T14:00:00Z"));
    expect((await programar()).status).toBe(400); // o dia está cheio para mensagem
    expect((await acesso("abrir_grupo", "2026-12-21T18:00:00Z")).status).toBe(200);
    expect(banco.tabelas.agenda_grupos_postagens!.at(-1)).toMatchObject({
      tipo: "abrir_grupo",
      group_chat_id: GRUPO,
      texto: null,
      enquete_codigo: null,
      midia_path: null,
      legenda: null,
      marcar_todos: false,
    });
  });

  it("abrir e fechar não gastam a vez de uma mensagem", async () => {
    banco.tabelas.agenda_grupos_postagens!.push(
      jaTem("abrir_grupo", "2026-12-21T13:00:00Z"),
      jaTem("fechar_grupo", "2026-12-21T14:00:00Z"),
      jaTem("texto", "2026-12-21T15:00:00Z"),
    );
    expect((await programar()).status).toBe(200);
  });

  it("o ritmo PEDE o tipo ao banco (o banco falso devolve a linha inteira e esconderia a falta)", async () => {
    const lidas: string[] = [];
    const real = banco.admin as unknown as { from: (t: string) => { select: (c?: string) => unknown } };
    vi.mocked(createAdminClient).mockReturnValue({
      from: (t: string) => {
        const q = real.from(t);
        const select = q.select;
        q.select = (c?: string) => {
          if (t === "agenda_grupos_postagens" && c && !c.includes("serie_id")) lidas.push(c);
          return select(c);
        };
        return q;
      },
    } as never);
    expect((await programar()).status).toBe(200);
    expect(lidas.map((c) => c.split(/,\s*/))).toEqual([expect.arrayContaining(["group_chat_id", "enviar_em", "tipo"])]);
  });

  it("fechar às 22h é aceito; abrir às 22h é recusado e nada é gravado", async () => {
    expect((await acesso("abrir_grupo", "2026-12-22T01:00:00Z")).status).toBe(400);
    expect(banco.tabelas.agenda_grupos_postagens).toHaveLength(0);
    expect((await acesso("fechar_grupo", "2026-12-22T01:00:00Z")).status).toBe(200);
  });
});
