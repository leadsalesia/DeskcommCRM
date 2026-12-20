"use client";
/**
 * A chave "não transcrever o áudio da equipe" — a porta de
 * `settings.audio_da_equipe.nao_transcrever`. A regra mora em
 * `lib/messaging/media/audio-da-equipe-config.ts`; a gravação, em
 * `/api/v1/settings/audio-da-equipe`. Nasce DESLIGADA.
 */
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiClient } from "@/lib/api/client";
import { useT } from "@/hooks/i18n/useT";

export function AudioDaEquipeForm({ inicial }: { inicial: boolean }) {
  const t = useT();
  const [ligada, setLigada] = useState(inicial);
  const [salvo, setSalvo] = useState(inicial);
  const [isPending, startTransition] = useTransition();

  function salvar(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      try {
        await apiClient.patch("/api/v1/settings/audio-da-equipe", { nao_transcrever: ligada });
        setSalvo(ligada);
        toast.success(t("Transcrição do áudio da equipe salva."));
      } catch {
        toast.error(t("Não consegui salvar."));
      }
    });
  }

  return (
    <form
      onSubmit={salvar}
      className="flex max-w-3xl flex-col gap-4"
      data-testid="form-audio-da-equipe"
    >
      <Card className="space-y-4 p-4">
        <div>
          <h2 className="text-sm font-semibold">{t("Não transcrever o áudio da equipe")}</h2>
          <p className="text-xs text-muted-foreground">
            {t(
              "Ligada, o áudio que a equipe manda ao cliente pelo celular do número conectado não vira texto. O áudio continua na conversa e toca normalmente; a IA só fica sabendo que a equipe mandou um áudio, sem saber o que foi dito. O áudio do cliente continua sendo transcrito sempre. Economiza a transcrição paga de cada áudio da equipe.",
            )}
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="audio-da-equipe-nao-transcrever"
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
          data-testid="audio-da-equipe-salvar"
        >
          {isPending ? t("Salvando…") : t("Salvar transcrição do áudio da equipe")}
        </Button>
      </div>
    </form>
  );
}
