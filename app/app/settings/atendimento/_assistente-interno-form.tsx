"use client";
/**
 * PC-107: a chave do assistente do CRM — a porta de `settings.assistente_interno`.
 * A página só desenha este formulário para o administrador da instalação. Nasce
 * DESLIGADA; ligada, o Assistente aparece no menu da equipe.
 */
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiClient } from "@/lib/api/client";
import { useT } from "@/hooks/i18n/useT";

export function AssistenteInternoForm({ inicial }: { inicial: boolean }) {
  const t = useT();
  const [ligado, setLigado] = useState(inicial);
  const [salvo, setSalvo] = useState(inicial);
  const [isPending, startTransition] = useTransition();

  function salvar(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      try {
        await apiClient.patch("/api/v1/settings/assistente-interno", { ligado });
        setSalvo(ligado);
        toast.success(t("Assistente do CRM salvo."));
      } catch {
        toast.error(t("Não consegui salvar."));
      }
    });
  }

  return (
    <form onSubmit={salvar} className="flex max-w-3xl flex-col gap-4" data-testid="form-assistente-interno">
      <Card className="space-y-4 p-4">
        <div>
          <h2 className="text-sm font-semibold">{t("Assistente do CRM")}</h2>
          <p className="text-xs text-muted-foreground">
            {t(
              "Ligado, a equipe conversa com o CRM: tira dúvida e pede ajustes do dia a dia. Atendente só tira dúvida; gerente e administrador pedem mudança. Nada muda sem a pessoa ler e confirmar. O tamanho da franquia do assistente fica no plano, em Administração › Cobrança.",
            )}
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="assistente-interno-ligado"
            checked={ligado}
            disabled={isPending}
            onChange={(e) => setLigado(e.target.checked)}
          />
          {t("Ligar nesta empresa")}
        </label>
      </Card>
      <div className="flex gap-2">
        <Button type="submit" disabled={ligado === salvo || isPending} data-testid="assistente-interno-salvar">
          {isPending ? t("Salvando…") : t("Salvar assistente")}
        </Button>
      </div>
    </form>
  );
}
