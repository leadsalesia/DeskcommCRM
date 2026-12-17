import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { webPushInboundHandler } from "@/lib/notifications/push.handler";
import { ensureHandlersRegistered } from "@/lib/event-log/register-handlers";
import { SUPORTE_NOS_GRUPOS_KEY } from "@/lib/grupos/suporte/handler";

describe("grupos: quem escuta e quem não escuta", () => {
  it("a notificação do atendente escuta mensagem de grupo", () => {
    expect(webPushInboundHandler.events).toContain("message.group_received");
  });

  // O suporte nos grupos (chave por organização, desligada por padrão) é o único outro ouvinte
  // permitido: ele responde no grupo e nunca leva o grupo a IA de lead, lista, campanha ou follow-up.
  it("só a notificação do atendente e o suporte nos grupos escutam message.group_received", async () => {
    const { getRegisteredHandlers } = await import("@/lib/event-log/dispatcher");
    ensureHandlersRegistered();
    const escutam = getRegisteredHandlers()
      .filter((h) => h.events.includes("message.group_received"))
      .map((h) => h.key);
    expect([...escutam].sort()).toEqual([webPushInboundHandler.key, SUPORTE_NOS_GRUPOS_KEY].sort());
  });

  it("listagem de contatos e audiência de campanha excluem o contato de grupo", () => {
    for (const arquivo of ["app/api/v1/contacts/_handler.ts", "lib/campanhas/consulta-de-audiencia.ts"]) {
      expect(readFileSync(arquivo, "utf8"), arquivo).toMatch(/\.eq\(\s*["']kind["']\s*,\s*["']person["']\s*\)/);
    }
  });
});
