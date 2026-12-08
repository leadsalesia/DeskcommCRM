"use client";
/**
 * PC-068: a chave "cliente que volta não abre card novo" — a porta de
 * `settings.cliente_que_volta`. A regra mora em `lib/leads/cliente-que-volta.ts`;
 * a gravação, em `/api/v1/settings/cliente-que-volta`. Nasce DESLIGADA.
 */
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiClient } from "@/lib/api/client";
import { useT } from "@/hooks/i18n/useT";
import type { ConfigClienteQueVolta } from "@/lib/leads/cliente-que-volta-config";

function paraTexto(motivos: string[]): string {
  return motivos.join("\n");
}

function paraLista(texto: string): string[] {
  return texto
    .split("\n")
    .map((m) => m.trim())
    .filter((m) => m.length > 0);
}

export function ClienteQueVoltaForm({ inicial }: { inicial: ConfigClienteQueVolta }) {
  const t = useT();
  const [ligado, setLigado] = useState(inicial.ligado);
  const [motivos, setMotivos] = useState(paraTexto(inicial.motivos_que_voltam_a_entrada));
  const [salvo, setSalvo] = useState({ ligado: inicial.ligado, motivos: paraTexto(inicial.motivos_que_voltam_a_entrada) });
  const [isPending, startTransition] = useTransition();

  const mudou = ligado !== salvo.ligado || paraTexto(paraLista(motivos)) !== salvo.motivos;

  function salvar(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      try {
        const lista = paraLista(motivos);
        await apiClient.patch("/api/v1/settings/cliente-que-volta", {
          ligado,
          motivos_que_voltam_a_entrada: lista,
        });
        setSalvo({ ligado, motivos: paraTexto(lista) });
        setMotivos(paraTexto(lista));
        toast.success(t("Regra de quem volta a escrever salva."));
      } catch {
        toast.error(t("Não consegui salvar."));
      }
    });
  }

  return (
    <form onSubmit={salvar} className="flex max-w-3xl flex-col gap-4" data-testid="form-cliente-que-volta">
      <Card className="space-y-4 p-4">
        <div>
          <h2 className="text-sm font-semibold">{t("Quem já tem história não volta para o começo do funil")}</h2>
          <p className="text-xs text-muted-foreground">
            {t(
              "Ligada, quem volta a escrever sem card aberto e já tem história com a empresa não ganha card novo no funil de entrada, e a IA não responde: a conversa fica no Inbox, com a equipe. Tem história quem tem o último card ganho, quem tem o último card perdido por um motivo que não está na lista abaixo, e quem a equipe já atende por um número que não abre card. Desligada, todo mundo sem card aberto ganha card novo, como antes.",
            )}
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="cliente-que-volta-ligado"
            checked={ligado}
            disabled={isPending}
            onChange={(e) => setLigado(e.target.checked)}
          />
          {t("Ligar nesta empresa")}
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>{t("Motivos de perda que voltam para o começo do funil (um por linha)")}</span>
          <span className="text-xs text-muted-foreground">
            {t("Quem foi perdido por um destes motivos e volta a escrever é tratado como demanda nova, com card e IA, como antes. Use para quem só sumiu.")}
          </span>
          <textarea
            data-testid="cliente-que-volta-motivos"
            className="min-h-20 rounded-md border bg-background p-2 text-sm"
            value={motivos}
            disabled={isPending}
            onChange={(e) => setMotivos(e.target.value)}
          />
        </label>
      </Card>
      <div className="flex gap-2">
        <Button type="submit" disabled={!mudou || isPending} data-testid="cliente-que-volta-salvar">
          {isPending ? t("Salvando…") : t("Salvar regra de quem volta a escrever")}
        </Button>
      </div>
    </form>
  );
}
