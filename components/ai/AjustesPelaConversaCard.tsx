"use client";
/**
 * PC-069 — a lista dos ajustes feitos pela conversa (IA › Memória).
 *
 * É a "superfície" do recurso: tudo o que foi ensinado à IA clicando numa
 * resposta dela aparece aqui, com quem ensinou, quando e para qual agente — e
 * cada ajuste se desliga com um clique. Desligar vale na resposta seguinte.
 *
 * O cartão só aparece para quem pode ajustar (a resposta é do servidor); para
 * os demais o gancho nem pergunta e nada é desenhado.
 */
import Link from "next/link";
import { toast } from "sonner";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useTagDeIdioma } from "@/hooks/i18n/useLocaleDeData";
import { useT } from "@/hooks/i18n/useT";
import {
  useAjustesPelaConversa,
  useMudarEstadoDoAjusteDaIA,
  type AjusteDaIA,
} from "@/hooks/ai/useAjustesPelaConversa";
import { TETO_DE_AJUSTES_ATIVOS_POR_AGENTE } from "@/lib/ai/ajustes-pela-conversa/vocabulario";

function quando(iso: string, idioma: string): string {
  return new Date(iso).toLocaleString(idioma, {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function AjustesPelaConversaCard() {
  const t = useT();
  const idioma = useTagDeIdioma();
  const ajustes = useAjustesPelaConversa(null);
  const mudar = useMudarEstadoDoAjusteDaIA();

  if (!ajustes.data?.pode) return null;
  const { itens, agentes } = ajustes.data;
  const nomeDoAgente = new Map(agentes.map((a) => [a.id, a.name]));
  const ativos = itens.filter((i) => i.estado === "ativo").length;

  function alternar(ajuste: AjusteDaIA) {
    const estado = ajuste.estado === "ativo" ? "desligado" : "ativo";
    mudar.mutate(
      { id: ajuste.id, estado },
      {
        onSuccess: () =>
          toast.success(
            estado === "ativo"
              ? t("Ajuste religado. Vale na próxima resposta da IA.")
              : t("Ajuste desligado. A IA deixa de segui-lo na próxima resposta."),
          ),
        onError: (err) => showApiError(err),
      },
    );
  }

  return (
    <Card data-testid="ajustes-pela-conversa">
      <CardHeader>
        <CardTitle>{t("Ajustes pela conversa")}</CardTitle>
        <CardDescription>
          {t(
            "O que foi ensinado à IA clicando numa resposta dela no Inbox. Cada ajuste ativo vale em toda conversa, a partir da resposta seguinte. Quando um ajuste já faz parte do texto do agente, desligue-o aqui.",
          )}{" "}
          {t("Ativos: {n} (máximo de {teto} por agente).")
            .replace("{n}", String(ativos))
            .replace("{teto}", String(TETO_DE_AJUSTES_ATIVOS_POR_AGENTE))}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {itens.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t('Nenhum ajuste ainda. No Inbox, abra o menu de uma mensagem da IA e escolha "Ajustar a IA".')}
          </p>
        ) : (
          <ol className="flex flex-col gap-3">
            {itens.map((ajuste) => (
              <li
                key={ajuste.id}
                data-testid="ajuste-item"
                className="flex flex-col gap-1.5 rounded-md border border-border/60 p-3 text-sm"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={ajuste.estado === "ativo" ? "info" : "neutral"} className="text-[10px]">
                    {ajuste.estado === "ativo"
                      ? t("ativo")
                      : ajuste.estado === "incorporado"
                        ? t("no texto do agente")
                        : t("desligado")}
                  </Badge>
                  <span className="font-medium">
                    {ajuste.agent_id === null
                      ? t("Todos os agentes desta empresa")
                      : (nomeDoAgente.get(ajuste.agent_id) ?? t("Agente arquivado"))}
                  </span>
                  <span className="ml-auto text-xs text-muted-foreground">
                    {ajuste.autor_nome ? `${ajuste.autor_nome} · ` : ""}
                    {quando(ajuste.created_at, idioma)}
                  </span>
                </div>
                {ajuste.nao_faca ? (
                  <p className="whitespace-pre-wrap wrap-anywhere text-text-muted">
                    <span className="font-medium">{t("Não faça")}: </span>
                    {ajuste.nao_faca}
                  </p>
                ) : null}
                <p className="whitespace-pre-wrap wrap-anywhere">
                  <span className="font-medium">{t("Faça")}: </span>
                  {ajuste.faca}
                </p>
                <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                  {ajuste.conversation_id ? (
                    <Button asChild variant="ghost" size="sm">
                      <Link href={`/app/inbox?id=${ajuste.conversation_id}`}>{t("Ver a conversa de origem")}</Link>
                    </Button>
                  ) : null}
                  {ajuste.estado !== "incorporado" ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={mudar.isPending}
                      data-testid="ajuste-alternar"
                      onClick={() => alternar(ajuste)}
                    >
                      {ajuste.estado === "ativo" ? t("Desligar") : t("Religar")}
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}
