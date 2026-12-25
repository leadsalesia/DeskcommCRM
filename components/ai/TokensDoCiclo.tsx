import Link from "next/link";

import { Card } from "@/components/ui/card";
import type { TokensDoCiclo } from "@/lib/cobranca/credito-ia";
import { formatadorDeData } from "@/lib/cobranca/fuso";
import { traduzir } from "@/lib/i18n/dicionario";
import type { Idioma } from "@/lib/i18n/idiomas";

/**
 * Migration 9054 — a conta de tokens do ciclo na tela Uso de IA, no lugar do
 * cartão de orçamento (que é em dinheiro) quando o plano da empresa é em
 * tokens. Os números são os mesmos de Plano e cobrança (`lerTokensDoCiclo`).
 * Nunca custo, nunca reais, nunca dólar: é o que o dono decidiu mostrar a quem
 * compra o pacote (16/12/2026).
 */
export function TokensDoCicloCard({ ciclo, idioma, fuso }: { ciclo: TokensDoCiclo; idioma: Idioma; fuso: string | null }) {
  const t = (texto: string) => traduzir(texto, idioma);
  const numero = new Intl.NumberFormat(idioma);
  const tokens = (n: number) => `${numero.format(n)} ${t("tokens")}`;
  const desde = formatadorDeData(idioma, fuso, { dateStyle: "short" }).format(new Date(ciclo.ciclo_desde));
  const total = ciclo.franquia + ciclo.credito;
  const pct = total > 0 ? Math.min(100, Math.round((ciclo.usados / total) * 100)) : 100;
  const acabou = ciclo.para_no_limite && ciclo.restantes <= 0;

  return (
    <Card className="flex flex-col gap-3 p-5" data-testid="tokens-do-ciclo-uso">
      <div>
        <h2 className="text-lg font-semibold">{t("Tokens de IA do ciclo")}</h2>
        <p className="text-sm text-muted-foreground">
          {t("Ciclo desde")} {desde}. {ciclo.para_no_limite
            ? t("Quando os tokens do ciclo acabam, as conversas vão para a equipe até a recarga.")
            : t("A IA continua atendendo quando os tokens do ciclo acabam. O que passar da franquia só é cobrado quando você compra tokens. Nada é cobrado automaticamente.")}
        </p>
      </div>
      <div
        className="h-2 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label={t("Tokens usados no ciclo")}
      >
        <div className={acabou ? "h-full bg-destructive" : "h-full bg-primary"} style={{ width: `${pct}%` }} />
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">{t("Franquia do plano")}</dt>
        <dd className="text-right tabular-nums">{tokens(ciclo.franquia)}</dd>
        {ciclo.credito > 0 && (
          <>
            <dt className="text-muted-foreground">{t("Crédito comprado")}</dt>
            <dd className="text-right tabular-nums">{tokens(ciclo.credito)}</dd>
          </>
        )}
        <dt className="text-muted-foreground">{t("Usados no ciclo")}</dt>
        <dd className="text-right tabular-nums" data-testid="uso-tokens-usados">
          {tokens(ciclo.usados)} ({pct}%)
        </dd>
        <dt className="font-medium">{t("Restantes")}</dt>
        <dd className="text-right font-medium tabular-nums" data-testid="uso-tokens-restantes">
          {tokens(ciclo.restantes)}
        </dd>
        {!ciclo.para_no_limite && ciclo.excedente > 0 && (
          <>
            <dt className="font-medium">{t("Além da franquia")}</dt>
            <dd className="text-right font-medium tabular-nums" data-testid="uso-tokens-excedente">
              {tokens(ciclo.excedente)}
            </dd>
          </>
        )}
      </dl>
      <Link href="/app/settings/billing" className="text-sm font-medium text-primary underline-offset-4 hover:underline">
        {t("Recarregar em Plano e cobrança")}
      </Link>
    </Card>
  );
}
