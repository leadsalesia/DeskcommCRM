import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PC-097 — a chave "fechar sozinha a conversa parada" e a rotina que a cumpre.
 * QUAIS conversas podem fechar é do banco
 * (`tests/invariants/conversa-parada-fecha-sozinha.test.ts`); aqui se mede que a
 * rotina só toca quem ligou, com o prazo de cada um, e deixa rastro por conversa.
 */
const { estado, audit, get, patch } = vi.hoisted(() => ({
  estado: {
    orgs: [] as Array<{ id: string; settings: unknown }>,
    erroDeOrgs: null as { message: string } | null,
    filtro: [] as unknown[][],
    rpcs: [] as Array<{ fn: string; args: Record<string, unknown> }>,
    responde: (_args: Record<string, unknown>): { data: unknown; error: { message: string } | null } => ({ data: [], error: null }),
  },
  audit: vi.fn(async () => undefined),
  get: vi.fn(),
  patch: vi.fn(),
}));

vi.mock("@/lib/audit", () => ({ audit }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/auth/cron-auth", () => ({ autorizaCron: (r: Request) => r.headers.get("authorization") === "Bearer certo" }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: async (...f: unknown[]) => {
          estado.filtro.push(f);
          return { data: estado.orgs, error: estado.erroDeOrgs };
        },
      }),
    }),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      estado.rpcs.push({ fn, args });
      return estado.responde(args);
    },
  }),
}));
vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (texto: string) => texto }));
vi.mock("@/lib/api/client", () => ({ apiClient: { get, patch } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ConversaParadaForm } from "@/app/app/settings/atendimento/_conversa-parada-form";
import { GET } from "@/app/api/v1/cron/fechar-conversas-paradas/route";
import { configConversaParada } from "@/lib/atendimento/conversa-parada";

const rodar = (senha = "certo") =>
  GET(new NextRequest("http://local/api/v1/cron/fechar-conversas-paradas", { headers: { authorization: `Bearer ${senha}` } }));

beforeEach(() => {
  Object.assign(estado, { orgs: [], erroDeOrgs: null, filtro: [], rpcs: [], responde: () => ({ data: [], error: null }) });
  audit.mockClear();
  get.mockReset();
  patch.mockReset().mockResolvedValue({ data: {} });
});

describe("a chave", () => {
  it.each([
    ["ausente", {}],
    ["nula", null],
    ["só ligado, sem prazo", { conversa_parada: { ligado: true } }],
    ["prazo curto demais", { conversa_parada: { ligado: true, dias: 1 } }],
    ["prazo em texto", { conversa_parada: { ligado: true, dias: "20" } }],
  ])("%s = desligada, com 20 dias de sugestão", (_r, s) => {
    expect(configConversaParada(s)).toEqual({ ligado: false, dias: 20 });
  });
  it("ligada com o prazo da empresa", () =>
    expect(configConversaParada({ conversa_parada: { ligado: true, dias: 45 } })).toEqual({ ligado: true, dias: 45 }));
});

describe("a rotina", () => {
  it("sem o segredo, 403 e nem lê o banco", async () => {
    expect((await rodar("errado")).status).toBe(403);
    expect(estado.filtro).toEqual([]);
  });

  it("ninguém ligou: não fecha nada e não audita", async () => {
    expect((await (await rodar()).json()).data).toEqual({ organizacoes: 0, fechadas: 0, falhas: 0 });
    expect(estado.rpcs).toEqual([]);
    expect(audit).not.toHaveBeenCalled();
  });

  it("⭐ só quem ligou, com o prazo de cada um, e uma linha de auditoria por conversa", async () => {
    estado.orgs = [
      { id: "org-20", settings: { conversa_parada: { ligado: true, dias: 20 } } },
      { id: "org-60", settings: { conversa_parada: { ligado: true, dias: 60 } } },
      // O filtro do banco é um texto; quem decide é a leitura da chave.
      { id: "org-torta", settings: { conversa_parada: { ligado: true, dias: 0 } } },
    ];
    estado.responde = (a) => ({ data: a.p_org === "org-20" ? [{ conversation_id: "c1" }, { conversation_id: "c2" }] : [], error: null });
    expect((await (await rodar()).json()).data).toEqual({ organizacoes: 2, fechadas: 2, falhas: 0 });
    expect(estado.rpcs).toEqual([
      { fn: "fn_fechar_conversas_paradas", args: { p_org: "org-20", p_dias: 20, p_limite: 100 } },
      { fn: "fn_fechar_conversas_paradas", args: { p_org: "org-60", p_dias: 60, p_limite: 100 } },
    ]);
    expect(audit).toHaveBeenCalledTimes(2);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "conversation.closed_by_inactivity",
        organizationId: "org-20",
        resourceId: "c2",
        metadata: { dias: 20 },
      }),
    );
  });

  it("uma organização que falha não impede a seguinte", async () => {
    estado.orgs = ["a", "b"].map((id) => ({ id, settings: { conversa_parada: { ligado: true, dias: 20 } } }));
    estado.responde = (a) => (a.p_org === "a" ? { data: null, error: { message: "caiu" } } : { data: [{ conversation_id: "c9" }], error: null });
    expect((await (await rodar()).json()).data).toEqual({ organizacoes: 2, fechadas: 1, falhas: 1 });
  });
});

describe("a tela", () => {
  it("nasce desligada, mostra quantas fechariam com o prazo digitado e só grava o que mudou", async () => {
    get.mockResolvedValue({ data: { ligado: false, dias: 20, fechariam_hoje: 176 } });
    render(<ConversaParadaForm inicial={{ ligado: false, dias: 20 }} />);
    expect(screen.getByTestId("conversa-parada-ligado")).not.toBeChecked();
    expect(screen.getByTestId("conversa-parada-salvar")).toBeDisabled();
    fireEvent.change(screen.getByTestId("conversa-parada-dias"), { target: { value: "30" } });
    fireEvent.click(screen.getByTestId("conversa-parada-contar"));
    await waitFor(() => expect(screen.getByTestId("conversa-parada-quantas")).toHaveTextContent("176 conversas fechariam hoje."));
    expect(get).toHaveBeenCalledWith("/api/v1/settings/conversa-parada?dias=30");
    fireEvent.click(screen.getByTestId("conversa-parada-ligado"));
    fireEvent.click(screen.getByTestId("conversa-parada-salvar"));
    await waitFor(() => expect(patch).toHaveBeenCalledWith("/api/v1/settings/conversa-parada", { ligado: true, dias: 30 }));
  });

  it("contagem que falhou não vira zero; prazo fora da faixa não grava", async () => {
    get.mockResolvedValue({ data: { ligado: false, dias: 20, fechariam_hoje: null } });
    render(<ConversaParadaForm inicial={{ ligado: false, dias: 20 }} />);
    fireEvent.click(screen.getByTestId("conversa-parada-contar"));
    await waitFor(() => expect(screen.getByTestId("conversa-parada-quantas")).toHaveTextContent("Não consegui contar agora."));
    fireEvent.change(screen.getByTestId("conversa-parada-dias"), { target: { value: "2" } });
    expect(screen.getByTestId("conversa-parada-salvar")).toBeDisabled();
    expect(screen.getByTestId("conversa-parada-contar")).toBeDisabled();
  });
});
