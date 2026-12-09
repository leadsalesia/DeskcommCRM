"use client";
/**
 * PC-069: a chave "ajustar a IA pela conversa" — a porta de
 * `settings.ajuste_pela_conversa`. A gravação mora em
 * `/api/v1/settings/ajuste-pela-conversa` e só o administrador da instalação a
 * alcança; a página só desenha este formulário para ele. Nasce DESLIGADA.
 */
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiClient } from "@/lib/api/client";
import { useT } from "@/hooks/i18n/useT";
import type { ConfigAjustePelaConversa } from "@/lib/ai/ajustes-pela-conversa/config";

export function AjustePelaConversaForm({ inicial }: { inicial: ConfigAjustePelaConversa }) {
  const t = useT();
  const [ligado, setLigado] = useState(inicial.ligado);
  const [adminDoEscritorio, setAdminDoEscritorio] = useState(inicial.admin_do_escritorio);
  const [salvo, setSalvo] = useState(inicial);
  const [isPending, startTransition] = useTransition();

  const mudou = ligado !== salvo.ligado || adminDoEscritorio !== salvo.admin_do_escritorio;

  function salvar(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      try {
        const nova = { ligado, admin_do_escritorio: adminDoEscritorio };
        await apiClient.patch("/api/v1/settings/ajuste-pela-conversa", nova);
        setSalvo(nova);
        toast.success(t("Ajuste da IA pela conversa salvo."));
      } catch {
        toast.error(t("Não consegui salvar."));
      }
    });
  }

  return (
    <form onSubmit={salvar} className="flex max-w-3xl flex-col gap-4" data-testid="form-ajuste-pela-conversa">
      <Card className="space-y-4 p-4">
        <div>
          <h2 className="text-sm font-semibold">{t("Ajustar a IA pela conversa")}</h2>
          <p className="text-xs text-muted-foreground">
            {t(
              'Ligada, a mensagem da IA no Inbox ganha a ação "Ajustar a IA": quem pode escreve o que ela não deve fazer e como deve fazer, e a IA já segue na resposta seguinte, sem rascunho nem publicação. Os ajustes ficam em IA › Memória, onde cada um se desliga com um clique. Desligada, a ação não aparece e nenhum ajuste é lido.',
            )}
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="ajuste-pela-conversa-ligado"
            checked={ligado}
            disabled={isPending}
            onChange={(e) => setLigado(e.target.checked)}
          />
          {t("Ligar nesta empresa")}
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            data-testid="ajuste-pela-conversa-admin-do-escritorio"
            checked={adminDoEscritorio}
            disabled={isPending || !ligado}
            onChange={(e) => setAdminDoEscritorio(e.target.checked)}
          />
          <span className="flex flex-col">
            <span>{t("O administrador desta empresa também pode ajustar")}</span>
            <span className="text-xs text-muted-foreground">
              {t("Desmarcada, só o administrador da instalação ajusta. Gerente e atendente nunca ajustam.")}
            </span>
          </span>
        </label>
      </Card>
      <div className="flex gap-2">
        <Button type="submit" disabled={!mudou || isPending} data-testid="ajuste-pela-conversa-salvar">
          {isPending ? t("Salvando…") : t("Salvar ajuste da IA pela conversa")}
        </Button>
      </div>
    </form>
  );
}
