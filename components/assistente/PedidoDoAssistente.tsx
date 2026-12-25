"use client";
/**
 * PC-107 — a prévia de UMA mudança. Regra do dono (25/12/2026): antes de fazer
 * qualquer coisa, mostrar o que vai ser escrito e perguntar; se houver, dar uma
 * sugestão. O texto vem pronto do servidor (`lib/assistente/desenho.ts`).
 */
import type { PedidoGuardado } from "@/lib/assistente/servidor";
import { Button } from "@/components/ui/button";
import { useT } from "@/hooks/i18n/useT";

const HORAS_DE_VALIDADE = 24;

export function PedidoDoAssistente({
  pedido,
  sugestao,
  ocupado,
  agora,
  onConfirmar,
  onMudar,
  onSugestao,
  onDesfazer,
}: {
  pedido: PedidoGuardado;
  sugestao: { texto: string; pedido: string } | null;
  ocupado: boolean;
  agora: number;
  onConfirmar: () => void;
  onMudar: () => void;
  onSugestao: () => void;
  onDesfazer: () => void;
}) {
  const t = useT();
  const d = pedido.desenho;
  const venceu = pedido.status === "proposto" && agora - new Date(pedido.created_at).getTime() > HORAS_DE_VALIDADE * 3_600_000;
  const esperando = pedido.status === "proposto" && !venceu;
  const doTime = pedido.tipo === "chamar_o_time";

  return (
    <section
      className="space-y-4 rounded-xl border bg-card p-4 text-card-foreground"
      aria-label={d.titulo}
      data-testid="assistente-pedido"
      data-status={pedido.status}
    >
      <h3 className="font-semibold">{d.titulo}</h3>
      <dl className="space-y-2">
        {d.linhas.map((l, i) => (
          <div key={i} className="grid grid-cols-[6.5rem_1fr] gap-x-3">
            <dt className="text-muted-foreground">{l.rotulo}</dt>
            <dd className="min-w-0 break-words font-medium">{l.texto}</dd>
          </div>
        ))}
      </dl>

      {d.mensagens.length > 0 ? (
        <div className="space-y-2">
          <p className="text-muted-foreground">{t("Vai sair escrito assim:")}</p>
          {d.mensagens.map((m, i) => (
            <div key={i} className="rounded-lg bg-success-bg p-3 text-success-fg" data-testid="assistente-texto-exato">
              <p className="whitespace-pre-wrap break-words">{m}</p>
              {d.opcoes.length > 0 ? (
                <ul className="mt-2 space-y-1">
                  {d.opcoes.map((o) => (
                    <li key={o} className="rounded-md border border-current/20 px-3 py-2">
                      {o}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {esperando && d.alcance ? <p>{d.alcance}</p> : null}
      {esperando && d.avisos.length > 0 ? (
        <ul className="space-y-2 rounded-lg bg-warning-bg p-3 text-sm text-warning-fg" aria-label={t("Antes de confirmar")}>
          {d.avisos.map((a) => (
            <li key={a}>{a}</li>
          ))}
        </ul>
      ) : null}

      {esperando && sugestao ? (
        <div className="space-y-2 rounded-lg border border-dashed p-3">
          <p>
            <span className="font-medium">{t("Sugestão:")}</span> {sugestao.texto}
          </p>
          <Button variant="outline" className="h-11" disabled={ocupado} onClick={onSugestao} data-testid="assistente-usar-sugestao">
            {t("Usar a sugestão")}
          </Button>
        </div>
      ) : null}

      {esperando ? (
        <div className="space-y-3 border-t pt-4">
          <p className="font-medium">{d.pergunta}</p>
          <div className="grid grid-cols-2 gap-2">
            <Button className="h-11" disabled={ocupado} onClick={onConfirmar} data-testid="assistente-confirmar">
              {ocupado ? t("Fazendo…") : t("Confirmar")}
            </Button>
            <Button variant="outline" className="h-11" disabled={ocupado} onClick={onMudar} data-testid="assistente-mudar">
              {t("Mudar algo")}
            </Button>
          </div>
        </div>
      ) : null}

      {venceu ? <p className="text-muted-foreground">{t("Esta prévia venceu. Peça de novo.")}</p> : null}
      {pedido.status === "executando" || pedido.status === "desfazendo" ? <p role="status">{t("Fazendo…")}</p> : null}
      {pedido.status === "feito" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-4">
          <p role="status" className="font-medium">
            {t("Pronto, está feito.")}
          </p>
          {d.da_para_desfazer ? (
            <Button variant="outline" className="h-11" disabled={ocupado} onClick={onDesfazer} data-testid="assistente-desfazer">
              {t("Desfazer")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {pedido.status === "desfeito" ? <p role="status">{t("Pronto, voltou a ser como era antes.")}</p> : null}
      {pedido.status === "trocado" ? <p className="text-muted-foreground">{t("Você trocou este pedido por outro.")}</p> : null}
      {pedido.status === "falhou" ? <p className="font-medium">{t("Não deu certo.")}</p> : null}
      {doTime && pedido.status === "enviado" ? <p role="status">{t("Mandei para o time. A resposta aparece aqui.")}</p> : null}
      {pedido.resposta ? (
        <div className="rounded-lg bg-muted p-3">
          <p className="text-sm text-muted-foreground">{t("O time respondeu")}</p>
          <p className="whitespace-pre-wrap break-words">{pedido.resposta}</p>
        </div>
      ) : null}
      {pedido.erro ? (
        <p role="alert" className="rounded-lg bg-error-bg p-3 text-sm text-error-fg">
          {pedido.erro}
        </p>
      ) : null}
    </section>
  );
}
