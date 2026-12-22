"use client";
/**
 * PC-096: a chave "poucos cards por etapa" — a porta de
 * `settings.funil_por_etapa.ligado`. A regra mora em
 * `lib/kanban/funil-por-etapa.ts`; a gravação, em
 * `/api/v1/settings/funil-por-etapa`. Nasce DESLIGADA.
 */
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiClient } from "@/lib/api/client";
import { useT } from "@/hooks/i18n/useT";

export function FunilPorEtapaForm({ inicial }: { inicial: boolean }) {
  const t = useT();
  const [ligada, setLigada] = useState(inicial);
  const [salvo, setSalvo] = useState(inicial);
  const [isPending, startTransition] = useTransition();

  function salvar(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      try {
        await apiClient.patch("/api/v1/settings/funil-por-etapa", { ligado: ligada });
        setSalvo(ligada);
        toast.success(t("Abertura do funil salva."));
      } catch {
        toast.error(t("Não consegui salvar."));
      }
    });
  }

  return (
    <form onSubmit={salvar} className="flex max-w-3xl flex-col gap-4" data-testid="form-funil-por-etapa">
      <Card className="space-y-4 p-4">
        <div>
          <h2 className="text-sm font-semibold">{t("Abrir o funil com 15 cards por etapa")}</h2>
          <p className="text-xs text-muted-foreground">
            {t(
              "Ligada, cada etapa do funil abre com os 15 cards mais recentes e um botão para ver mais, e o funil abre mais rápido. Fica em cima quem chegou na etapa ou respondeu por último, então a ordem dentro da etapa passa a ser automática. O total da etapa continua contando todos, e a busca e os filtros procuram no funil inteiro. Desligada, todos os cards aparecem, como antes.",
            )}
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="funil-por-etapa-ligado"
            checked={ligada}
            disabled={isPending}
            onChange={(e) => setLigada(e.target.checked)}
          />
          {t("Ligar nesta empresa")}
        </label>
      </Card>
      <div className="flex gap-2">
        <Button type="submit" disabled={ligada === salvo || isPending} data-testid="funil-por-etapa-salvar">
          {isPending ? t("Salvando…") : t("Salvar abertura do funil")}
        </Button>
      </div>
    </form>
  );
}
