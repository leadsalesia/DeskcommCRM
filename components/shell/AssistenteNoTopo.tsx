"use client";
/**
 * PC-107 — a porta do assistente no topo: abre num painel lateral, sem tirar a
 * pessoa da tela em que está. Abaixo de 640px não cabe (ver `ChatBell`): no
 * celular a porta é o menu e a barra de baixo, que levam a `/app/assistente`.
 */
import { useState } from "react";

import { ConversaDoAssistente } from "@/components/assistente/ConversaDoAssistente";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useAuth } from "@/hooks/auth/AuthProvider";
import { useT } from "@/hooks/i18n/useT";
import { roleAtLeast } from "@/lib/auth/types";
import { Lightbulb } from "@/lib/ui/icons";

export function AssistenteNoTopo() {
  const t = useT();
  const { activeOrg } = useAuth();
  const [aberto, setAberto] = useState(false);
  if (!activeOrg?.capacidades_ligadas?.includes("assistente_interno") || !roleAtLeast(activeOrg.role, "agent")) return null;
  return (
    <Sheet open={aberto} onOpenChange={setAberto}>
      <SheetTrigger
        aria-label={t("Assistente")}
        title={t("Assistente")}
        data-testid="assistente-no-topo"
        className="hidden h-11 w-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:inline-flex lg:h-9 lg:w-9"
      >
        <Lightbulb size={18} aria-hidden />
      </SheetTrigger>
      <SheetContent side="right" className="flex w-full flex-col gap-0 p-0 sm:max-w-md">
        <SheetHeader className="border-b p-4 text-left">
          <SheetTitle>{t("Assistente")}</SheetTitle>
          <SheetDescription>{t("Tira dúvida e ajusta o CRM com você.")}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1">
          <ConversaDoAssistente aoSair={() => setAberto(false)} />
        </div>
      </SheetContent>
    </Sheet>
  );
}
