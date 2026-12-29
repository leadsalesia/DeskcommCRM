import { describe, expect, it, vi } from "vitest";

import { crmSaveOrgMemory } from "@/lib/mcp/tools/evolucao";

/** A memória entra em toda conversa: o que a IA escreve só vale depois de aprovado. */
describe("crm_save_org_memory", () => {
  it("grava como sugestão, nunca já valendo", async () => {
    const insert = vi.fn((_linha: Record<string, unknown>) => ({
      select: () => ({ single: async () => ({ data: { id: "m1", status: "proposed" }, error: null }) }),
    }));
    await crmSaveOrgMemory.handler(
      { titulo: "Horário", corpo: "O escritório atende até as 18h." },
      { organizationId: "org-1", supabase: { from: () => ({ insert }) } } as never,
    );
    expect(insert.mock.calls[0]![0]).toMatchObject({ source: "agent", status: "proposed", organization_id: "org-1" });
  });
});
