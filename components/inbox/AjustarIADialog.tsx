"use client";
/**
 * PC-069 — a janela "Ajustar a IA", aberta pelo menu de uma mensagem da IA.
 *
 * O administrador lê a resposta, escreve o que ela não deve fazer (opcional) e
 * como deve fazer, e escolhe para quem vale. Salvar não chama IA nenhuma: o
 * texto é gravado e a resposta SEGUINTE do agente já o segue. A resposta que
 * motivou o ajuste não é refeita.
 *
 * Os campos nascem VAZIOS de propósito — não com o texto da mensagem: o ajuste
 * é uma regra de como responder e entra no prompt de toda conversa; copiar a
 * fala para dentro dele levaria junto o que o cliente contou.
 */
import { useState } from "react";
import { toast } from "sonner";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useCriarAjusteDaIA } from "@/hooks/ai/useAjustesPelaConversa";
import { useT } from "@/hooks/i18n/useT";
import { MAX_FACA, MAX_NAO_FACA } from "@/lib/ai/ajustes-pela-conversa/vocabulario";
import type { Message } from "@/lib/types/messaging";

/** O valor do seletor que quer dizer "todos os agentes desta empresa". */
const TODOS = "todos";

interface Props {
  /** A mensagem da IA que motivou o ajuste. */
  mensagem: Message;
  /** A última fala do cliente antes dela, quando está na tela — só contexto. */
  anterior: Message | null;
  agentes: Array<{ id: string; name: string }>;
  /** O agente que atende a conversa hoje, quando o CRM sabe. */
  agenteDaConversa: string | null;
  onFechar: () => void;
}

export function AjustarIADialog({ mensagem, anterior, agentes, agenteDaConversa, onFechar }: Props) {
  const t = useT();
  const criar = useCriarAjusteDaIA();
  const [naoFaca, setNaoFaca] = useState("");
  const [faca, setFaca] = useState("");
  // Sem saber quem respondeu (a conversa já passou à equipe, por exemplo): com um
  // agente só é ele; com vários, a escolha fica com quem ajusta, e o padrão é o
  // mais largo — errar para "todos" corrige a IA a mais, nunca a menos.
  const [alcance, setAlcance] = useState<string>(
    agenteDaConversa ?? (agentes.length === 1 ? agentes[0]!.id : TODOS),
  );

  const podeSalvar = faca.trim() !== "" && !criar.isPending;

  function salvar(e: React.FormEvent) {
    e.preventDefault();
    if (!podeSalvar) return;
    criar.mutate(
      {
        message_id: mensagem.id,
        agent_id: alcance === TODOS ? null : alcance,
        nao_faca: naoFaca.trim() === "" ? null : naoFaca.trim(),
        faca: faca.trim(),
      },
      {
        onSuccess: () => {
          toast.success(t("Ajuste salvo. A IA já segue na próxima resposta."));
          onFechar();
        },
        onError: (err) => showApiError(err),
      },
    );
  }

  return (
    <Dialog open onOpenChange={(aberto) => !aberto && onFechar()}>
      <DialogContent className="max-w-lg" data-testid="ajustar-ia-dialog">
        <form onSubmit={salvar} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{t("Ajustar a IA")}</DialogTitle>
            <DialogDescription>
              {t("O ajuste vale a partir da próxima resposta da IA. Esta resposta não é refeita.")}
            </DialogDescription>
          </DialogHeader>

          <div className="flex max-h-40 flex-col gap-2 overflow-y-auto rounded-md border border-border/60 bg-muted/40 p-3 text-sm">
            {anterior?.body ? (
              <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                <span className="font-medium">{t("Cliente")}: </span>
                {anterior.body}
              </p>
            ) : null}
            <p className="whitespace-pre-wrap wrap-anywhere">
              <span className="font-medium">{t("IA")}: </span>
              {mensagem.body}
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ajuste-nao-faca">{t("O que ela não deve fazer (opcional)")}</Label>
            <Textarea
              id="ajuste-nao-faca"
              data-testid="ajuste-nao-faca"
              value={naoFaca}
              maxLength={MAX_NAO_FACA}
              rows={2}
              disabled={criar.isPending}
              placeholder={t("Ex.: repetir o nome do cliente em toda resposta.")}
              onChange={(e) => setNaoFaca(e.target.value)}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ajuste-faca">{t("Como ela deve fazer")}</Label>
            <Textarea
              id="ajuste-faca"
              data-testid="ajuste-faca"
              value={faca}
              maxLength={MAX_FACA}
              rows={3}
              required
              disabled={criar.isPending}
              placeholder={t("Ex.: usar o nome só uma vez, no começo da conversa.")}
              onChange={(e) => setFaca(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {t("Escreva a regra, não o caso: sem nome, telefone, documento ou dado de saúde do cliente.")}
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ajuste-alcance">{t("Vale para")}</Label>
            <select
              id="ajuste-alcance"
              data-testid="ajuste-alcance"
              className="h-9 rounded-md border border-input bg-background px-2 text-sm"
              value={alcance}
              disabled={criar.isPending}
              onChange={(e) => setAlcance(e.target.value)}
            >
              {agentes.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
              <option value={TODOS}>{t("Todos os agentes desta empresa")}</option>
            </select>
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onFechar} disabled={criar.isPending}>
              {t("Cancelar")}
            </Button>
            <Button type="submit" disabled={!podeSalvar} data-testid="ajuste-salvar">
              {criar.isPending ? t("Salvando…") : t("Salvar ajuste")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
