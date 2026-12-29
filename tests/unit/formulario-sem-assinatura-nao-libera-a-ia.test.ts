import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * O formulário do Respondi libera a IA para o contato só quando a fonte tem
 * assinatura cadastrada. Sem ela, o negócio e o contato entram do mesmo jeito.
 */
const h = vi.hoisted(() => ({
  comSegredo: false,
  autorizar: vi.fn(async () => undefined),
  criarLead: vi.fn(async () => ({ id: "lead-1" })),
}));
const SEGREDO = "segredo-da-fonte-com-tamanho-real";

function cadeia(tabela: string): unknown {
  let inseriu = false;
  const valor = () => {
    if (tabela === "webhook_sources") {
      return {
        id: "fonte-1", name: "Formulário", organization_id: "org-1",
        secret_encrypted: h.comSegredo ? "\\xc30d0407" : null,
        default_pipeline_id: "pipe-1", default_stage_id: "stage-1",
        field_map: {}, redirect_to: null, is_active: true, authorize_ai_on_capture: false,
      };
    }
    return inseriu ? { id: `${tabela}-1` } : null;
  };
  const proxy: unknown = new Proxy(() => undefined, {
    get(_alvo, prop) {
      if (prop === "then") return (ok: (v: unknown) => unknown) => ok({ data: valor(), error: null });
      if (prop === "insert") return () => ((inseriu = true), proxy);
      return () => proxy;
    },
  });
  return proxy;
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ from: (t: string) => cadeia(t), rpc: async () => ({ data: null, error: null }) }),
}));
vi.mock("@/lib/ai/dispatcher/rate-limit", () => ({ checkRateLimit: async () => ({ allowed: true }) }));
vi.mock("@/lib/webhooks/secrets", () => ({ decryptWebhookSecret: async () => SEGREDO }));
vi.mock("@/lib/audit", () => ({ audit: async () => undefined }));
vi.mock("@/lib/webhooks/captacao", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  registrarCaptacao: async () => undefined,
}));
vi.mock("@/lib/ai/elegibilidade/autorizacao", () => ({ autorizarContatoParaIA: h.autorizar }));
vi.mock("@/app/api/v1/leads/_handler", () => ({ createLeadHandler: h.criarLead }));
vi.mock("@/lib/dev/kick-local-pipeline", () => ({ kickLocalPipeline: async () => undefined }));

import { POST } from "@/app/api/v1/webhooks/in/[token]/route";

const CORPO = readFileSync(join(process.cwd(), "tests/fixtures/webhooks/respondi-imobiliario.json"), "utf8");

async function enviar(): Promise<number> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (h.comSegredo) headers["x-deskcomm-signature"] = createHmac("sha256", SEGREDO).update(CORPO).digest("hex");
  const req = new NextRequest("http://localhost/api/v1/webhooks/in/token-da-fonte-0001", { method: "POST", body: CORPO, headers });
  return (await POST(req, { params: Promise.resolve({ token: "token-da-fonte-0001" }) })).status;
}

beforeEach(() => {
  h.autorizar.mockClear();
  h.criarLead.mockClear();
});

describe("formulário do Respondi", () => {
  it.each([
    ["com assinatura libera a IA", true, 1],
    ["sem assinatura não libera, e o negócio entra igual", false, 0],
  ] as const)("%s", async (_caso, comSegredo, vezes) => {
    h.comSegredo = comSegredo;
    expect(await enviar()).toBe(200);
    expect(h.criarLead).toHaveBeenCalledTimes(1);
    expect(h.autorizar).toHaveBeenCalledTimes(vezes);
  });
});
