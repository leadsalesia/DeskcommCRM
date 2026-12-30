import { beforeEach, describe, expect, it, vi } from "vitest";

import { CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO } from "@/lib/channels/capabilities";
import { bancoFalso } from "@/tests/helpers/banco-falso-da-abordagem";

/**
 * PC-124: ligar, desligar e religar a leitura das enquetes sem cadastro. O que a
 * empresa escolheu ao ligar (valer só dali para a frente) não pode se perder:
 * religar chamaria quem a equipe já chamou à mão.
 */
const ORG = "11111111-1111-4111-8111-111111111111";
const OFICIAL = "22222222-2222-4222-8222-222222222222";
let banco: ReturnType<typeof bancoFalso>;

vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: async () => null }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: async () => ({ ok: true, user: { id: "u1" }, org: { orgId: ORG } }) }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => banco.admin }));

import { PUT } from "./route";

const corpo = (extra: Record<string, unknown> = {}) => ({
  ligada: true,
  conexao_oficial_id: OFICIAL,
  dialogos: ["0123456789abcdef01234567"],
  dialogo_por_grupo: {},
  grupos: ["120363000000000001@g.us"],
  janela_inicio: 9,
  janela_fim: 19,
  dias: [1, 2, 3, 4, 5],
  intervalo_envios_s: 120,
  intervalo_toques_h: 24,
  numeros_ignorados: [],
  chama_sem_cadastro: true,
  ...extra,
});
const salvar = async (extra: Record<string, unknown> = {}) => {
  const r = await PUT(new Request("http://x/y", { method: "PUT", body: JSON.stringify(corpo(extra)) }) as never);
  return { status: r.status, linha: banco.tabelas.abordagem_grupo_config![0] as Record<string, unknown> | undefined };
};

beforeEach(() => {
  banco = bancoFalso({
    abordagem_grupo_config: [],
    abordagens_de_grupo: [],
    channel_sessions: [{ id: OFICIAL, organization_id: ORG, provider: CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO }],
  });
});

describe("PUT abordagem-de-grupo: a leitura das enquetes sem cadastro", () => {
  it("ligar sem responder à pergunta relê os últimos dias", async () => {
    const { status, linha } = await salvar();
    expect(status).toBe(200);
    expect(linha).toMatchObject({ chama_sem_cadastro: true });
    expect(linha!.recuperar_votos_desde).toEqual(expect.any(String));
  });

  it("⭐ só daqui para a frente: grava a hora, não relê, e apaga um pedido antigo", async () => {
    await salvar();
    await salvar({ chama_sem_cadastro: false });
    const antes = Date.now();
    const { linha } = await salvar({ reler_votos: false });
    expect(new Date(linha!.votos_valem_desde as string).getTime()).toBeGreaterThanOrEqual(antes);
    expect(linha!.recuperar_votos_desde).toBeNull();
  });

  it("⭐ desligar e religar sem responder mantém o corte; só o 'sim' explícito o apaga", async () => {
    const corte = (await salvar({ reler_votos: false })).linha!.votos_valem_desde;
    await salvar({ ligada: false });
    const religada = (await salvar()).linha!;
    expect(religada.votos_valem_desde).toBe(corte);
    expect(religada.recuperar_votos_desde).toBe(corte);
    await salvar({ chama_sem_cadastro: false });
    expect((await salvar({ reler_votos: true })).linha!.votos_valem_desde).toBeNull();
  });

  it("salvar de novo com a chave já ligada não relê nem mexe no corte", async () => {
    const corte = (await salvar({ reler_votos: false })).linha!.votos_valem_desde;
    const { linha } = await salvar({ reler_votos: true });
    expect(linha!.votos_valem_desde).toBe(corte);
    expect(linha!.recuperar_votos_desde).toBeNull();
  });

  it("chamar de novo sem as mensagens da segunda chamada é recusado", async () => {
    expect((await salvar({ rechama_apos_dias: 3 })).status).toBe(400);
    const segunda = { rechama_apos_dias: 3, dialogos_rechamada: ["abcdef0123456789abcdef01"], intervalo_rechamada_h: 48 };
    expect((await salvar(segunda)).status).toBe(200);
    // Quem não manda o campo (a tela antiga) não apaga a cadência escolhida.
    expect((await salvar()).linha).toMatchObject({ rechama_apos_dias: 3, intervalo_rechamada_h: 48, intervalo_toques_h: 24 });
  });
});
