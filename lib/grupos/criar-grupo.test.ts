// lib/grupos/criar-grupo.test.ts — criar grupo no número e pôr pessoas nele.
import { describe, expect, it, vi } from "vitest";

import { DEFAULT_CHANNEL_PROVIDER } from "@/lib/channels/capabilities";

import { adicionarPessoasAoGrupo, criarGrupoNoNumero, normalizarParticipantes, type DepsDeGrupos } from "./servico";

const ORG = "11111111-1111-4111-8111-111111111111";
const SESS = "22222222-2222-4222-8222-222222222222";

function deps(opts: { capability?: "full" | "limited" | "none"; confirma?: boolean } = {}) {
  const gravadas: Array<{ group_chat_id: string; enabled: boolean }> = [];
  const d = {
    db: {
      lerSessao: vi.fn(async () => ({
        provider: DEFAULT_CHANNEL_PROVIDER,
        sessionRef: "s1",
        groupsCapability: opts.capability ?? "full",
      })),
      listarLinhas: vi.fn(async () => []),
      contarLigados: vi.fn(async () => gravadas.filter((g) => g.enabled).length),
      gravarLinha: vi.fn(async (_o: string, _s: string, row: { group_chat_id: string; enabled: boolean }) => {
        gravadas.push(row);
        return { id: "row-1" };
      }),
    },
    listGroups: vi.fn(async () => []),
    setGroupIntake: vi.fn(async () => opts.confirma ?? true),
    createGroup: vi.fn(async () => ({ chatId: "120363000000000000@g.us" })),
    addGroupParticipants: vi.fn(async () => {}),
    audit: vi.fn(async () => {}),
    agora: () => new Date("2026-12-15T12:00:00.000Z"),
  } satisfies DepsDeGrupos;
  return { d, gravadas };
}

const base = { organizationId: ORG, channelSessionId: SESS, actorUserId: "u1", requestId: "r1" };

describe("normalizarParticipantes", () => {
  it("tira pontuação e repetidos", () => {
    expect(normalizarParticipantes(["+55 (31) 99999-9999", "5531999999999"])).toEqual(["5531999999999"]);
  });
  it("recusa telefone curto em vez de criar grupo pela metade", () => {
    expect(() => normalizarParticipantes(["5531999999999", "123"])).toThrow(/participantes_invalidos/);
  });
});

describe("criarGrupoNoNumero", () => {
  it("cria no WhatsApp, audita e já liga o grupo na inbox", async () => {
    const { d, gravadas } = deps();
    const r = await criarGrupoNoNumero(d, { ...base, nome: " Problemas da IA ", participantes: ["5531999999999"] });
    expect(r).toEqual({ chatId: "120363000000000000@g.us", enabled: true });
    expect(d.createGroup).toHaveBeenCalledWith(DEFAULT_CHANNEL_PROVIDER, "s1", "Problemas da IA", ["5531999999999"]);
    expect(gravadas).toEqual([expect.objectContaining({ group_chat_id: "120363000000000000@g.us", enabled: true })]);
    expect(d.audit.mock.calls.map((c) => (c[0] as { action: string }).action)).toEqual([
      "channel.group_created",
      "channel.group_enabled",
    ]);
  });
  it("filtro sem confirmação: o grupo existe, mas nada fica ligado no banco", async () => {
    const { d, gravadas } = deps({ confirma: false });
    await expect(criarGrupoNoNumero(d, { ...base, nome: "X", participantes: ["5531999999999"] })).rejects.toMatchObject({
      code: "filtro_nao_confirmado",
    });
    expect(gravadas).toEqual([]);
  });
  it("canal sem grupos completos é recusado antes de tocar o WhatsApp", async () => {
    const { d } = deps({ capability: "limited" });
    await expect(criarGrupoNoNumero(d, { ...base, nome: "X", participantes: ["5531999999999"] })).rejects.toMatchObject({
      code: "canal_sem_grupos",
    });
    expect(d.createGroup).not.toHaveBeenCalled();
  });
});

describe("adicionarPessoasAoGrupo", () => {
  it("adiciona e audita", async () => {
    const { d } = deps();
    const r = await adicionarPessoasAoGrupo(d, {
      ...base,
      groupChatId: "120363000000000000@g.us",
      participantes: ["5531999999999", "5532988887777"],
    });
    expect(r).toEqual({ adicionados: 2 });
    expect(d.addGroupParticipants).toHaveBeenCalledTimes(1);
    expect((d.audit.mock.calls[0]?.[0] as { action: string }).action).toBe("channel.group_participants_added");
  });
});
