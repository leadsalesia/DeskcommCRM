"use client";
/**
 * PC-097: a chave "fechar sozinha a conversa parada" — a porta de
 * `settings.conversa_parada`. A regra mora no banco (`fn_conversas_paradas`); a
 * gravação, em `/api/v1/settings/conversa-parada`. Nasce DESLIGADA.
 */
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import { DIAS_MAXIMO, DIAS_MINIMO, type ConfigConversaParada } from "@/lib/atendimento/conversa-parada";

export function ConversaParadaForm({ inicial }: { inicial: ConfigConversaParada }) {
  const t = useT();
  const [ligado, setLigado] = useState(inicial.ligado);
  const [dias, setDias] = useState(String(inicial.dias));
  const [salvo, setSalvo] = useState(inicial);
  /** `undefined` = ainda não perguntou; `null` = a contagem falhou. */
  const [quantas, setQuantas] = useState<number | null | undefined>(undefined);
  const [isPending, startTransition] = useTransition();

  const n = Number(dias);
  const valido = Number.isInteger(n) && n >= DIAS_MINIMO && n <= DIAS_MAXIMO;
  const mudou = ligado !== salvo.ligado || n !== salvo.dias;

  function salvar(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      try {
        await apiClient.patch("/api/v1/settings/conversa-parada", { ligado, dias: n });
        setSalvo({ ligado, dias: n });
        toast.success(t("Fechamento da conversa parada salvo."));
      } catch {
        toast.error(t("Não consegui salvar."));
      }
    });
  }

  function contar() {
    startTransition(async () => {
      try {
        const r = await apiClient.get<{ data: { fechariam_hoje: number | null } }>(
          `/api/v1/settings/conversa-parada?dias=${n}`,
        );
        setQuantas(r.data.fechariam_hoje);
      } catch {
        setQuantas(null);
      }
    });
  }

  return (
    <form onSubmit={salvar} className="flex max-w-3xl flex-col gap-4" data-testid="form-conversa-parada">
      <Card className="space-y-4 p-4">
        <div>
          <h2 className="text-sm font-semibold">{t("Fechar sozinha a conversa parada")}</h2>
          <p className="text-xs text-muted-foreground">
            {t(
              "Ligada, a conversa que passa este prazo sem nenhuma mensagem fecha sozinha, como no botão Fechar. Ela continua na aba Fechadas com o histórico inteiro e reabre quando o cliente escreve. Não fecha: cliente que falou por último e está sem resposta, conversa que espera a equipe, follow-up em andamento, compromisso, mensagem ou retorno marcado, e grupo. O card do funil não muda de etapa.",
            )}
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="conversa-parada-ligado"
            checked={ligado}
            disabled={isPending}
            onChange={(e) => setLigado(e.target.checked)}
          />
          {t("Ligar nesta empresa")}
        </label>
        <div className="space-y-1">
          <Label htmlFor="conversa-parada-dias">{t("Dias sem mensagem")}</Label>
          <Input
            id="conversa-parada-dias"
            data-testid="conversa-parada-dias"
            type="number"
            min={DIAS_MINIMO}
            max={DIAS_MAXIMO}
            className="w-28"
            value={dias}
            disabled={isPending}
            onChange={(e) => {
              setDias(e.target.value);
              setQuantas(undefined);
            }}
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" disabled={!valido || isPending} onClick={contar} data-testid="conversa-parada-contar">
            {t("Ver quantas fechariam hoje")}
          </Button>
          {quantas !== undefined ? (
            <span role="status" className="text-sm" data-testid="conversa-parada-quantas">
              {quantas === null
                ? t("Não consegui contar agora.")
                : quantas === 1
                  ? t("1 conversa fecharia hoje.")
                  : t("{n} conversas fechariam hoje.").replace("{n}", String(quantas))}
            </span>
          ) : null}
        </div>
      </Card>
      <div className="flex gap-2">
        <Button type="submit" disabled={!mudou || !valido || isPending} data-testid="conversa-parada-salvar">
          {isPending ? t("Salvando…") : t("Salvar fechamento da conversa parada")}
        </Button>
      </div>
    </form>
  );
}
