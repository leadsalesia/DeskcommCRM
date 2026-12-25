"use client";
/**
 * PC-107 — a conversa com o assistente do CRM. A mesma peça na página
 * `/app/assistente` (celular e busca) e no painel lateral aberto pelo topo.
 *
 * Quem usa é leigo e está com pressa: exemplos prontos para tocar, uma pergunta
 * por vez, e o CRM só muda depois do "Confirmar".
 */
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import type { MensagemGuardada, PedidoGuardado } from "@/lib/assistente/servidor";
import { PedidoDoAssistente } from "@/components/assistente/PedidoDoAssistente";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import { ApiError } from "@/lib/api/types";
import { cn } from "@/lib/utils";

interface Uso {
  pedidos_do_mes: number;
  pedidos_usados: number;
  acabou: boolean;
}
type Estado =
  | { ligado: false }
  | {
      ligado: true;
      nome: string | null;
      pode_mudar: boolean;
      posta_em_grupo: boolean;
      esperando: number | null;
      uso: Uso;
      mensagens: MensagemGuardada[];
      pedidos: PedidoGuardado[];
    };

/** O modelo pode ler o CRM antes de responder: passa dos 10 s do cliente padrão. */
const ESPERA_DA_RESPOSTA_MS = 120_000;
const JA_MUDOU = new Set(["feito", "desfeito", "enviado", "respondido"]);

export function ConversaDoAssistente({ aoSair }: { aoSair?: () => void }) {
  const t = useT();
  const [estado, setEstado] = useState<Estado | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [texto, setTexto] = useState("");
  const [enviando, setEnviando] = useState<string | null>(null);
  const [mudando, setMudando] = useState<string | null>(null);
  const [ocupado, setOcupado] = useState<string | null>(null);
  const [vendo, setVendo] = useState<"conversa" | "mudancas">("conversa");
  // Só decide se uma prévia ANTIGA venceu: o relógio de quando a tela abriu basta.
  const [agora] = useState(() => Date.now());
  const fim = useRef<HTMLDivElement>(null);
  const campo = useRef<HTMLTextAreaElement>(null);

  const mensagemDe = useCallback(
    (e: unknown) => (e instanceof ApiError && e.message ? e.message : t("Sem conexão agora. Tente de novo em um minuto.")),
    [t],
  );

  const carregar = useCallback(async () => {
    try {
      const r = await apiClient.get<{ data: Estado }>("/api/v1/assistente/mensagens");
      setEstado(r.data);
      setErro(null);
    } catch (e) {
      setErro(mensagemDe(e));
    }
  }, [mensagemDe]);

  useEffect(() => {
    let vivo = true;
    void apiClient
      .get<{ data: Estado }>("/api/v1/assistente/mensagens")
      .then((r) => vivo && setEstado(r.data))
      .catch((e: unknown) => vivo && setErro(mensagemDe(e)));
    return () => {
      vivo = false;
    };
  }, [mensagemDe]);

  const quantas = estado?.ligado ? estado.mensagens.length : 0;
  useEffect(() => {
    if (quantas > 0 || enviando) fim.current?.scrollIntoView({ block: "end" });
  }, [quantas, enviando, vendo]);

  async function mandar(oQue: string, noLugarDe?: string) {
    const limpo = oQue.trim();
    if (!limpo || enviando || !estado?.ligado) return;
    setEnviando(limpo);
    setErro(null);
    setVendo("conversa");
    try {
      const r = await apiClient.post<{ data: { mensagens: MensagemGuardada[]; pedido: PedidoGuardado | null; uso: Uso } }>(
        "/api/v1/assistente/mensagens",
        { texto: limpo, ...(noLugarDe ? { no_lugar_de: noLugarDe } : {}) },
        { timeoutMs: ESPERA_DA_RESPOSTA_MS },
      );
      setEstado((s) =>
        s?.ligado
          ? {
              ...s,
              uso: r.data.uso,
              mensagens: [...s.mensagens, ...r.data.mensagens],
              pedidos: [
                ...(r.data.pedido ? [r.data.pedido] : []),
                ...s.pedidos.map((p) => (p.id === noLugarDe && p.status === "proposto" ? { ...p, status: "trocado" } : p)),
              ],
            }
          : s,
      );
      setTexto("");
      setMudando(null);
    } catch (e) {
      // O texto volta para o campo: ninguém digita duas vezes.
      setTexto(limpo);
      setErro(mensagemDe(e));
    } finally {
      setEnviando(null);
    }
  }

  async function agir(id: string, oQue: "confirmar" | "desfazer") {
    if (ocupado) return;
    setOcupado(id);
    setErro(null);
    try {
      const r = await apiClient.post<{ data: { pedido: PedidoGuardado | null } }>(
        `/api/v1/assistente/pedidos/${id}/${oQue}`,
        {},
        { timeoutMs: 60_000 },
      );
      const novo = r.data.pedido;
      if (novo) setEstado((s) => (s?.ligado ? { ...s, pedidos: s.pedidos.map((p) => (p.id === id ? novo : p)) } : s));
    } catch (e) {
      setErro(mensagemDe(e));
      // Pode ter sido feito mesmo com a resposta perdida: mostra o estado real.
      await carregar();
    } finally {
      setOcupado(null);
    }
  }

  function enviar(e: FormEvent) {
    e.preventDefault();
    void mandar(texto, mudando ?? undefined);
  }
  function tecla(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void mandar(texto, mudando ?? undefined);
    }
  }

  if (!estado) {
    return (
      <div className="p-4" role="status">
        {erro ?? t("Abrindo o assistente…")}
      </div>
    );
  }
  if (!estado.ligado) {
    return <p className="p-4">{t("O assistente ainda não está ligado neste escritório. Fale com quem cuida do seu CRM.")}</p>;
  }

  const primeiroNome = estado.nome?.trim().split(/\s+/)[0] ?? "";
  const exemplos = estado.pode_mudar
    ? [
        t("Quando alguém marcar uma reunião, mude o card de etapa sozinho"),
        t("Feche minha agenda amanhã de manhã"),
        ...(estado.posta_em_grupo ? [t("Programe uma enquete no grupo para amanhã às 10h")] : []),
        t("Crie uma tarefa para eu ligar para um cliente amanhã às 10h"),
        t("O que eu tenho para hoje?"),
        t("Como eu importo contatos de uma planilha?"),
      ]
    : [t("O que eu tenho para hoje?"), t("Quem está esperando resposta?"), t("Como eu transfiro uma conversa para outra pessoa?")];

  const porId = new Map(estado.pedidos.map((p) => [p.id, p]));
  const cartao = (p: PedidoGuardado, sugestao: { texto: string; pedido: string } | null) => (
    <PedidoDoAssistente
      pedido={p}
      sugestao={sugestao}
      ocupado={ocupado === p.id || enviando !== null}
      agora={agora}
      onConfirmar={() => void agir(p.id, "confirmar")}
      onDesfazer={() => void agir(p.id, "desfazer")}
      onMudar={() => {
        setMudando(p.id);
        campo.current?.focus();
      }}
      onSugestao={() => sugestao && void mandar(sugestao.pedido, p.id)}
    />
  );
  const mudancas = estado.pedidos.filter((p) => JA_MUDOU.has(p.status));

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="assistente">
      <div className="flex gap-2 border-b px-4 py-2" role="group" aria-label={t("O que ver")}>
        {(
          [
            ["conversa", t("Conversa")],
            ["mudancas", t("O que já mudei para você")],
          ] as const
        ).map(([qual, rotulo]) => (
          <Button key={qual} variant={vendo === qual ? "secondary" : "ghost"} className="h-11" aria-pressed={vendo === qual} onClick={() => setVendo(qual)}>
            {rotulo}
          </Button>
        ))}
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-base">
        {vendo === "mudancas" ? (
          mudancas.length === 0 ? (
            <p className="text-muted-foreground">{t("Nada ainda. O que você confirmar aparece aqui, e dá para desfazer.")}</p>
          ) : (
            mudancas.map((p) => <div key={p.id}>{cartao(p, null)}</div>)
          )
        ) : (
          <>
            <div className="space-y-3">
              <h2 className="text-2xl leading-tight font-semibold">
                {primeiroNome ? `${t("Oi")}, ${primeiroNome}. ${t("O que você precisa?")}` : t("O que você precisa?")}
              </h2>
              <p className="text-muted-foreground">{t("Escreva do seu jeito. Eu sempre mostro antes de mudar.")}</p>
              {estado.esperando ? (
                <Link
                  href="/app/inbox"
                  onClick={aoSair}
                  className="flex min-h-14 items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3 hover:bg-muted"
                >
                  <span className="font-medium">
                    {estado.esperando === 1
                      ? t("1 pessoa espera resposta desde ontem ou hoje")
                      : t("{n} pessoas esperam resposta desde ontem ou hoje").replace("{n}", String(estado.esperando))}
                  </span>
                  <span className="shrink-0 underline">{t("Ver")}</span>
                </Link>
              ) : null}
              {quantas === 0 ? (
                <div className="space-y-2">
                  <p className="text-sm font-medium text-muted-foreground">{t("Toque em um exemplo")}</p>
                  {exemplos.map((ex) => (
                    <button
                      key={ex}
                      type="button"
                      disabled={enviando !== null}
                      onClick={() => void mandar(ex)}
                      data-testid="assistente-exemplo"
                      className="block min-h-14 w-full rounded-xl border bg-card px-4 py-3 text-left hover:bg-muted disabled:opacity-60"
                    >
                      {ex}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="space-y-4" aria-live="polite">
              {estado.mensagens.map((m, i) => {
                const c = m.conteudo;
                const ultima = i === estado.mensagens.length - 1;
                if (c.tipo === "pessoa") return <Fala key={m.id} minha texto={c.texto} />;
                if (c.tipo === "pedido") {
                  const p = m.pedido_id ? porId.get(m.pedido_id) : undefined;
                  return p ? <div key={m.id}>{cartao(p, c.sugestao)}</div> : null;
                }
                return (
                  <div key={m.id} className="space-y-3">
                    <Fala texto={c.texto} />
                    {c.tipo === "resposta" && c.link ? (
                      <Button asChild variant="outline" className="h-11">
                        <Link href={c.link} onClick={aoSair}>
                          {t("Abrir a tela")}
                        </Link>
                      </Button>
                    ) : null}
                    {c.tipo === "pergunta" && ultima && !enviando ? (
                      <div className="flex flex-wrap gap-2">
                        {c.opcoes.map((o) => (
                          <Button key={o} variant="outline" className="h-auto min-h-11 whitespace-normal" onClick={() => void mandar(o)}>
                            {o}
                          </Button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })}
              {enviando ? (
                <>
                  <Fala minha texto={enviando} />
                  <p role="status" className="animate-pulse text-muted-foreground motion-reduce:animate-none">
                    {t("Vendo isso para você…")}
                  </p>
                </>
              ) : null}
            </div>
          </>
        )}
        <div ref={fim} />
      </div>

      <form onSubmit={enviar} className="space-y-2 border-t p-4">
        {erro ? (
          <p role="alert" className="rounded-lg bg-error-bg p-3 text-sm text-error-fg">
            {erro}
          </p>
        ) : null}
        {mudando ? (
          <div className="flex items-center justify-between gap-2 text-sm">
            <span>{t("Diga o que mudar neste pedido.")}</span>
            <Button type="button" variant="ghost" className="h-11" onClick={() => setMudando(null)}>
              {t("Deixar como está")}
            </Button>
          </div>
        ) : null}
        <div className="flex items-end gap-2">
          <Textarea
            ref={campo}
            value={texto}
            onChange={(e) => setTexto(e.target.value)}
            onKeyDown={tecla}
            rows={2}
            maxLength={1500}
            aria-label={t("Escreva para o assistente")}
            placeholder={mudando ? t("Ex.: mande às 14h") : t("Escreva o que você precisa")}
            className="min-h-11 flex-1 resize-none text-base"
            data-testid="assistente-campo"
          />
          <Button type="submit" className="h-11" disabled={!texto.trim() || enviando !== null} data-testid="assistente-enviar">
            {t("Enviar")}
          </Button>
        </div>
        {estado.pode_mudar ? (
          <p className="text-xs text-muted-foreground" data-testid="assistente-uso">
            {estado.uso.acabou
              ? t("Os pedidos deste mês acabaram. Ainda tiro dúvidas, e a IA que atende seus clientes continua normal.")
              : t("Este mês: {usados} de {total} pedidos usados. Tirar dúvida não conta.")
                  .replace("{usados}", String(estado.uso.pedidos_usados))
                  .replace("{total}", String(estado.uso.pedidos_do_mes))}
          </p>
        ) : null}
      </form>
    </div>
  );
}

function Fala({ texto, minha = false }: { texto: string; minha?: boolean }) {
  return (
    <p
      className={cn(
        "w-fit max-w-[88%] whitespace-pre-wrap break-words",
        minha ? "ml-auto rounded-2xl rounded-br-sm bg-primary px-4 py-3 text-primary-foreground" : "",
      )}
    >
      {texto}
    </p>
  );
}
