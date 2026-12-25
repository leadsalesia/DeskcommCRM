"use client";
/**
 * PC-104: a chave "só quem administra a instalação gasta IA fora do
 * atendimento" — a porta de `settings.gasto_de_ia_so_da_agencia`. A página só
 * desenha este formulário para o administrador da instalação. Nasce DESLIGADA.
 */
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiClient } from "@/lib/api/client";
import { useT } from "@/hooks/i18n/useT";

export function GastoForaDoAtendimentoForm({ inicial }: { inicial: boolean }) {
  const t = useT();
  const [ligado, setLigado] = useState(inicial);
  const [salvo, setSalvo] = useState(inicial);
  const [isPending, startTransition] = useTransition();

  function salvar(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      try {
        await apiClient.patch("/api/v1/settings/gasto-fora-do-atendimento", { ligado });
        setSalvo(ligado);
        toast.success(t("Trava do gasto de IA salva."));
      } catch {
        toast.error(t("Não consegui salvar."));
      }
    });
  }

  return (
    <form onSubmit={salvar} className="flex max-w-3xl flex-col gap-4" data-testid="form-gasto-fora-do-atendimento">
      <Card className="space-y-4 p-4">
        <div>
          <h2 className="text-sm font-semibold">{t("Gasto de IA fora do atendimento")}</h2>
          <p className="text-xs text-muted-foreground">
            {t(
              "Ligada, só o administrador da instalação testa agente e roteador, prepara ou consulta o acervo, pede sugestão de resposta, conversa com um caso ou usa a IA nas propostas e na prospecção desta empresa. Vale para a equipe e para as chaves de API. A IA que atende os clientes não muda.",
            )}
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="gasto-fora-do-atendimento-ligado"
            checked={ligado}
            disabled={isPending}
            onChange={(e) => setLigado(e.target.checked)}
          />
          {t("Ligar nesta empresa")}
        </label>
      </Card>
      <div className="flex gap-2">
        <Button type="submit" disabled={ligado === salvo || isPending} data-testid="gasto-fora-do-atendimento-salvar">
          {isPending ? t("Salvando…") : t("Salvar trava do gasto de IA")}
        </Button>
      </div>
    </form>
  );
}
