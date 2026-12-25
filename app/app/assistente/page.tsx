import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { ConversaDoAssistente } from "@/components/assistente/ConversaDoAssistente";
import { requireAuth, resolveActiveOrg } from "@/lib/auth/server";
import { roleAtLeast } from "@/lib/auth/types";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Assistente" };

/** PC-107 — o assistente do CRM em tela cheia: a porta do celular e do menu. */
export default async function AssistentePage() {
  const user = await requireAuth();
  const org = await resolveActiveOrg(user);
  if (!org || !roleAtLeast(org.role, "agent")) redirect("/app");
  return (
    <div className="mx-auto h-[calc(100dvh-9rem-var(--rodape-ocupado,0px))] min-h-[26rem] w-full max-w-2xl overflow-hidden rounded-xl border bg-background">
      <h1 className="sr-only">Assistente</h1>
      <ConversaDoAssistente />
    </div>
  );
}
