"use client";
import { useQuery } from "@tanstack/react-query";

import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import type { RespostaDosAgendamentos } from "@/lib/dados/agendamentos";
import { parametrosDoPeriodo, type PeriodoPedido } from "@/lib/dados/periodo";
import { cn } from "@/lib/utils";

import { CartaoDeNumero, Secao, type T } from "./pecas";

function horas(h: number | null, t: T): string {
  if (h === null) return "—";
  if (h < 24) return t("{n} h").replace("{n}", String(Math.round(h)));
  const d = h / 24;
  return d < 1.5 ? t("1 dia") : t("{n} dias").replace("{n}", d.toFixed(1).replace(".", ",").replace(",0", ""));
}

function pct(parte: number, todo: number): string {
  if (todo === 0) return "—";
  return `${Math.round((parte / todo) * 100)}%`;
}

function Barras({ itens, testid }: { itens: Array<{ rotulo: string; total: number }>; testid: string }) {
  const maior = Math.max(1, ...itens.map((i) => i.total));
  return (
    <div className="flex flex-col gap-2" data-testid={testid}>
      {itens.map((i) => (
        <div key={i.rotulo} className="flex items-center gap-3 text-xs">
          <span className="w-36 shrink-0 truncate font-semibold" title={i.rotulo}>
            {i.rotulo}
          </span>
          <span className="block h-2.5 flex-1 overflow-hidden rounded-sm bg-muted">
            <span className="block h-full bg-accent" style={{ width: `${(i.total / maior) * 100}%` }} />
          </span>
          <span className="w-8 text-right tabular-nums">{i.total}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * Aba "Agendamentos" de Dados: conversas novas × agendamentos (IA e equipe),
 * quem pediu outro horário, presença, desfecho e os recortes. Calculada na
 * hora, pelo período escolhido — não depende do retrato da manhã.
 */
export function AbaAgendamentos({ periodo }: { periodo: PeriodoPedido | null }) {
  const t = useT();
  const qs = new URLSearchParams(parametrosDoPeriodo(periodo)).toString();
  const q = useQuery({
    queryKey: ["dados", "agendamentos", qs],
    queryFn: () =>
      apiClient
        .get<{ data: RespostaDosAgendamentos }>(`/api/v1/dados/agendamentos${qs ? `?${qs}` : ""}`)
        .then((r) => r.data),
    staleTime: 60_000,
  });

  if (q.isLoading) return <p className="text-sm text-text-muted">{t("Carregando…")}</p>;
  if (q.isError || !q.data)
    return (
      <p className="rounded-lg border border-border bg-surface p-6 text-sm text-text-muted">
        {t("Não foi possível carregar os agendamentos agora. Recarregue a página.")}
      </p>
    );
  const d = q.data;
  const ativos = d.presenca.confirmada + d.presenca.aguardando + d.presenca.nao_vai + d.presenca.sem_registro;
  const semana = [t("Dom"), t("Seg"), t("Ter"), t("Qua"), t("Qui"), t("Sex"), t("Sáb")];
  const maiorDia = Math.max(1, ...d.por_dia.map((x) => x.ia + x.equipe + x.outros));
  // Com muitas barras, uma data a cada N (as outras ficam no "title").
  const passoDoRotulo = Math.max(1, Math.ceil(d.por_dia.length / 15));
  const horasComMarcacao = d.por_hora
    .map((total, h) => ({ rotulo: `${String(h).padStart(2, "0")}h`, total }))
    .filter((x) => x.total > 0);

  return (
    <div className="flex flex-col gap-5" data-testid="aba-agendamentos">
      <p className="text-sm text-text-muted" data-testid="agendamentos-legenda">
        {t(
          "Calculado agora. Um agendamento entra no período pelo dia em que foi marcado; uma remarcação, pelo dia em que foi remarcada (a feita pelo escritório no Google não conta); “Próximos” mostra a agenda daqui para frente.",
        )}
        {d.so_o_que_voce_ve ? ` ${t("Os números contam só o que você vê no CRM (os seus atendimentos).")}` : ""}
        {d.truncado ? ` ${t("Atenção: o período tem dados demais e a conta foi cortada; escolha um período menor.")}` : ""}
      </p>

      <section aria-label={t("Números dos agendamentos")} className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-4">
        <CartaoDeNumero
          testid="cartao-conversas-novas"
          rotulo={t("Conversas novas")}
          valor={d.conversas_novas}
          complemento={t("pessoas que escreveram pela 1ª vez")}
        />
        <CartaoDeNumero
          testid="cartao-agendamentos"
          rotulo={t("Agendamentos")}
          valor={d.agendamentos}
          complemento={t("{n} pessoas agendadas").replace("{n}", String(d.pessoas_agendadas))}
        />
        <CartaoDeNumero
          testid="cartao-agendados-pela-ia"
          rotulo={t("Marcados pela IA")}
          valor={d.pela_ia}
          complemento={
            d.por_outros > 0
              ? t("{n} pela equipe · {o} outros").replace("{n}", String(d.pela_equipe)).replace("{o}", String(d.por_outros))
              : t("{n} pela equipe").replace("{n}", String(d.pela_equipe))
          }
        />
        <CartaoDeNumero
          testid="cartao-conversao"
          rotulo={t("Conversa → agendamento (IA)")}
          valor={d.conversao_ia_pct === null ? "—" : `${String(d.conversao_ia_pct).replace(".", ",")}%`}
          complemento={t("{n} das pessoas novas foram agendadas pela IA").replace(
            "{n}",
            String(d.conversas_novas_agendadas_pela_ia),
          )}
        />
        <CartaoDeNumero
          testid="cartao-pediram-reagendamento"
          rotulo={t("Pediram outro horário")}
          valor={d.pessoas_pediram_outro_horario}
          complemento={t("{r} remarcados · {n} disseram que não vão")
            .replace("{r}", String(d.remarcados))
            .replace("{n}", String(d.disseram_que_nao_vao))}
        />
        <CartaoDeNumero
          testid="cartao-desmarcados"
          rotulo={t("Desmarcados")}
          valor={d.desmarcados}
          vermelho={d.desmarcados > 0 && d.desmarcados * 5 >= Math.max(1, d.agendamentos)}
          complemento={t("{p} dos agendamentos").replace("{p}", pct(d.desmarcados, d.agendamentos))}
        />
        <CartaoDeNumero
          testid="cartao-proximos"
          rotulo={t("Próximos")}
          valor={d.proximos.total}
          complemento={t("{h} hoje · {s} nos próximos 7 dias")
            .replace("{h}", String(d.proximos.hoje))
            .replace("{s}", String(d.proximos.proximos_7_dias))}
        />
        <CartaoDeNumero
          testid="cartao-antecedencia"
          rotulo={t("Antecedência (mediana)")}
          valor={horas(d.antecedencia_mediana_horas, t)}
          complemento={t("de marcar até o horário (sem os remarcados)")}
        />
      </section>

      <div className="flex flex-wrap items-start gap-5">
        <Secao
          className="min-w-0 flex-[999_1_560px]"
          rotulo={t("Agendamentos por dia")}
          titulo={t("Agendamentos por dia em que foram marcados")}
          extra={d.por_dia_cortado ? t("últimos 60 dias do período") : t("IA e equipe")}
        >
          <div className="flex h-44 items-end gap-1.5" data-testid="agendamentos-por-dia">
            {d.por_dia.map((x, i) => (
              <div
                key={x.dia}
                className="flex min-w-0 flex-1 flex-col items-center justify-end gap-1"
                title={`${x.dia.slice(8)}/${x.dia.slice(5, 7)}: ${t("IA")} ${x.ia} · ${t("equipe")} ${x.equipe} · ${t("outros")} ${x.outros}`}
              >
                <span className="text-xs tabular-nums text-text-muted">{x.ia + x.equipe + x.outros || ""}</span>
                <span
                  className="flex w-full flex-col justify-end overflow-hidden rounded-t-sm"
                  style={{ height: `${Math.max(2, ((x.ia + x.equipe + x.outros) / maiorDia) * 130)}px` }}
                >
                  <span className="block w-full bg-muted" style={{ flexGrow: x.outros }} />
                  <span className="block w-full bg-accent/40" style={{ flexGrow: x.equipe }} />
                  <span className="block w-full bg-accent" style={{ flexGrow: x.ia }} />
                </span>
                <span className="text-[10px] text-text-muted">
                  {i % passoDoRotulo === 0 || i === d.por_dia.length - 1 ? `${x.dia.slice(8)}/${x.dia.slice(5, 7)}` : "\u00a0"}
                </span>
              </div>
            ))}
          </div>
          <span className="flex gap-4 text-xs text-text-muted">
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block size-2.5 rounded-sm bg-accent" aria-hidden /> {t("Pela IA")}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block size-2.5 rounded-sm bg-accent/40" aria-hidden /> {t("Pela equipe")}
            </span>
          </span>
        </Secao>

        <Secao className="min-w-0 flex-[1_1_380px]" rotulo={t("Presença")} titulo={t("Presença e desfecho")}>
          <div className="flex flex-col gap-1.5 text-sm" data-testid="agendamentos-presenca">
            <Linha rotulo={t("Confirmaram")} valor={d.presenca.confirmada} de={ativos} />
            <Linha rotulo={t("Aguardando confirmação")} valor={d.presenca.aguardando} de={ativos} />
            <Linha rotulo={t("Disseram que não vão")} valor={d.presenca.nao_vai} de={ativos} destaque />
            {d.presenca.sem_registro > 0 && (
              <Linha rotulo={t("Sem registro de presença")} valor={d.presenca.sem_registro} de={ativos} />
            )}
          </div>
          <div className="mt-2 flex flex-col gap-1.5 border-t border-border pt-3 text-sm" data-testid="agendamentos-desfecho">
            <span className="text-xs font-semibold uppercase tracking-wide text-text-muted">
              {t("Já passaram: {n}").replace("{n}", String(d.desfecho.ja_passaram))}
            </span>
            <Linha rotulo={t("Compareceram")} valor={d.desfecho.compareceram} de={d.desfecho.ja_passaram} />
            <Linha rotulo={t("Faltaram")} valor={d.desfecho.faltaram} de={d.desfecho.ja_passaram} destaque />
            <Linha rotulo={t("Sem desfecho marcado")} valor={d.desfecho.sem_registro} de={d.desfecho.ja_passaram} />
          </div>
        </Secao>
      </div>

      <div className="flex flex-wrap items-start gap-5">
        <Secao className="min-w-0 flex-[1_1_300px]" rotulo={t("Por agenda")} titulo={t("Por agenda")}>
          <Barras
            testid="agendamentos-por-agenda"
            itens={d.por_agenda.map((a) => ({ rotulo: a.nome ?? (a.id ? t("Outra agenda") : t("Agenda padrão")), total: a.total }))}
          />
        </Secao>
        <Secao className="min-w-0 flex-[1_1_300px]" rotulo={t("Por tipo de atendimento")} titulo={t("Por tipo de atendimento")}>
          <Barras
            testid="agendamentos-por-tipo"
            itens={d.por_tipo.map((a) => ({ rotulo: a.nome ?? t("Sem tipo"), total: a.total }))}
          />
        </Secao>
        <Secao className="min-w-0 flex-[1_1_300px]" rotulo={t("Dia da semana")} titulo={t("Dia da semana do horário")}>
          <Barras testid="agendamentos-por-dia-da-semana" itens={d.por_dia_da_semana.map((total, i) => ({ rotulo: semana[i]!, total }))} />
        </Secao>
        <Secao className="min-w-0 flex-[1_1_300px]" rotulo={t("Horário")} titulo={t("Horário marcado")}>
          {horasComMarcacao.length > 0 ? (
            <Barras testid="agendamentos-por-hora" itens={horasComMarcacao} />
          ) : (
            <p className="text-xs text-text-muted">{t("Nenhum agendamento no período.")}</p>
          )}
        </Secao>
      </div>
    </div>
  );
}

function Linha({ rotulo, valor, de, destaque }: { rotulo: string; valor: number; de: number; destaque?: boolean }) {
  return (
    <span className="flex justify-between gap-3">
      <span className={cn(destaque && valor > 0 ? "font-semibold text-error-fg" : "text-text")}>{rotulo}</span>
      <span className="tabular-nums">
        <strong>{valor}</strong> <span className="text-text-muted">{pct(valor, de)}</span>
      </span>
    </span>
  );
}
