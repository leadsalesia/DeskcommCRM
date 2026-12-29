"use client";
/**
 * PC-113 — a chave "confirmar o nome que já está no contato": a porta de
 * `settings.confirmar_nome_do_contato.ligado`. A regra mora em
 * `lib/contacts/confirmar-nome-config.ts`; a gravação, em
 * `/api/v1/settings/confirmar-nome-do-contato`. Nasce DESLIGADA.
 */
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiClient } from "@/lib/api/client";
import { useT } from "@/hooks/i18n/useT";

export function ConfirmarNomeForm({ inicial }: { inicial: boolean }) {
  const t = useT();
  const [ligada, setLigada] = useState(inicial);
  const [salvo, setSalvo] = useState(inicial);
  const [isPending, startTransition] = useTransition();

  function salvar(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      try {
        await apiClient.patch("/api/v1/settings/confirmar-nome-do-contato", { ligado: ligada });
        setSalvo(ligada);
        toast.success(t("Confirmação do nome salva."));
      } catch {
        toast.error(t("Não consegui salvar."));
      }
    });
  }

  return (
    <form
      onSubmit={salvar}
      className="flex max-w-3xl flex-col gap-4"
      data-testid="form-confirmar-nome"
    >
      <Card className="space-y-4 p-4">
        <div>
          <h2 className="text-sm font-semibold">{t("Confirmar o nome que já está no contato")}</h2>
          <p className="text-xs text-muted-foreground">
            {t(
              "Ligada, a IA recebe o primeiro nome de quem escreve quando o nome do perfil do WhatsApp é nome de pessoa, e pode perguntar “Posso te chamar de Aline?” em vez de “Como posso te chamar?”. O sistema confere numa lista de nomes brasileiros: frase, elogio, emoji, apelido e nome de loja não passam, e aí a IA pergunta o nome como sempre. Só tem efeito se as instruções do agente usarem o campo nome_para_confirmar.",
            )}
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="confirmar-nome-ligado"
            checked={ligada}
            disabled={isPending}
            onChange={(e) => setLigada(e.target.checked)}
          />
          {t("Ligar nesta empresa")}
        </label>
      </Card>
      <div className="flex gap-2">
        <Button
          type="submit"
          disabled={ligada === salvo || isPending}
          data-testid="confirmar-nome-salvar"
        >
          {isPending ? t("Salvando…") : t("Salvar confirmação do nome")}
        </Button>
      </div>
    </form>
  );
}
