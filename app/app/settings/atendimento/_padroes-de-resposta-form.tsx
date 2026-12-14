"use client";
/**
 * PC-073: padrões de resposta no modelo menor — a chave da empresa e o cadastro
 * dos padrões. Só o administrador da instalação vê (a página nem desenha para
 * os demais) e só ele grava (as rotas conferem de novo).
 *
 * O caminho de um padrão é visível na tela: rascunho → observação → liberado;
 * "Suspender" para na hora. Mudar o texto de um padrão o devolve a rascunho.
 * Nasce tudo DESLIGADO.
 */
import { useEffect, useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import type { ConfigPadroesNoModeloMenor } from "@/lib/ai/padroes-de-resposta/config";
import type { PadraoDaTela } from "@/lib/ai/padroes-de-resposta/servidor";
import {
  FERRAMENTAS_PERMITIDAS_EM_PADRAO,
  MAX_EXEMPLOS,
  type EstadoDoPadrao,
} from "@/lib/ai/padroes-de-resposta/vocabulario";

export interface AgenteDaTela {
  id: string;
  name: string;
}

interface Rascunho {
  id: string | null;
  codigo: string;
  nome: string;
  quando_vale: string;
  quando_nao_vale: string;
  exemplos: Array<{ cliente: string; resposta: string }>;
  ferramentas: string[];
  agent_id: string | null;
}

const VAZIO: Rascunho = {
  id: null,
  codigo: "",
  nome: "",
  quando_vale: "",
  quando_nao_vale: "",
  exemplos: [{ cliente: "", resposta: "" }],
  ferramentas: [],
  agent_id: null,
};

function rascunhoDe(p: PadraoDaTela): Rascunho {
  return {
    id: p.id,
    codigo: p.codigo,
    nome: p.nome,
    quando_vale: p.quando_vale,
    quando_nao_vale: p.quando_nao_vale,
    exemplos: p.exemplos.map((e) => ({ cliente: e.cliente, resposta: e.resposta })),
    ferramentas: [...p.ferramentas],
    agent_id: p.agent_id,
  };
}

export function PadroesDeRespostaForm({
  inicial,
  agentes,
}: {
  inicial: ConfigPadroesNoModeloMenor;
  agentes: AgenteDaTela[];
}) {
  const t = useT();
  const [ligado, setLigado] = useState(inicial.ligado);
  const [salvo, setSalvo] = useState(inicial);
  const [padroes, setPadroes] = useState<PadraoDaTela[] | null>(null);
  const [editando, setEditando] = useState<Rascunho | null>(null);
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    let vivo = true;
    apiClient
      .get<{ data: PadraoDaTela[] }>("/api/v1/ai/padroes")
      .then((res) => {
        // A rota responde o envelope `{ data }` (`ok()`); o apiClient não desembrulha.
        if (vivo) setPadroes(Array.isArray(res?.data) ? res.data : []);
      })
      .catch(() => {
        if (vivo) setPadroes([]);
      });
    return () => {
      vivo = false;
    };
  }, []);

  function rotuloDoEstado(estado: EstadoDoPadrao): string {
    switch (estado) {
      case "rascunho":
        return t("Rascunho");
      case "observacao":
        return t("Em observação");
      case "liberado":
        return t("Liberado");
      case "suspenso":
        return t("Suspenso");
    }
  }

  function nomeDoAgente(id: string | null): string {
    if (id === null) return t("Todos os agentes");
    return agentes.find((a) => a.id === id)?.name ?? t("Agente removido");
  }

  function salvarChave() {
    startTransition(async () => {
      try {
        const nova = { ligado };
        await apiClient.patch("/api/v1/settings/padroes-de-resposta", nova);
        setSalvo(nova);
        toast.success(t("Padrões de resposta salvos."));
      } catch {
        toast.error(t("Não consegui salvar."));
      }
    });
  }

  function trocarEstado(p: PadraoDaTela, estado: EstadoDoPadrao) {
    startTransition(async () => {
      try {
        const { data: novo } = await apiClient.patch<{ data: PadraoDaTela }>(`/api/v1/ai/padroes/${p.id}`, { estado });
        setPadroes((lista) => (lista ?? []).map((x) => (x.id === novo.id ? novo : x)));
        toast.success(t("Estado do padrão salvo."));
      } catch {
        toast.error(t("Não consegui mudar o estado do padrão."));
      }
    });
  }

  function salvarPadrao() {
    if (editando === null) return;
    const r = editando;
    const texto = {
      nome: r.nome,
      quando_vale: r.quando_vale,
      quando_nao_vale: r.quando_nao_vale,
      exemplos: r.exemplos,
      ferramentas: r.ferramentas,
      agent_id: r.agent_id,
    };
    startTransition(async () => {
      try {
        const { data: novo } =
          r.id === null
            ? await apiClient.post<{ data: PadraoDaTela }>("/api/v1/ai/padroes", { ...texto, codigo: r.codigo })
            : await apiClient.patch<{ data: PadraoDaTela }>(`/api/v1/ai/padroes/${r.id}`, { texto });
        setPadroes((lista) => {
          const atual = lista ?? [];
          return atual.some((x) => x.id === novo.id)
            ? atual.map((x) => (x.id === novo.id ? novo : x))
            : [...atual, novo].sort((a, b) => a.codigo.localeCompare(b.codigo));
        });
        setEditando(null);
        toast.success(t("Padrão salvo em rascunho."));
      } catch {
        toast.error(t("Não consegui salvar o padrão. Confira os campos."));
      }
    });
  }

  const mudouChave = ligado !== salvo.ligado;

  return (
    <div className="flex max-w-3xl flex-col gap-4" data-testid="form-padroes-de-resposta">
      <Card className="space-y-4 p-4">
        <div>
          <h2 className="text-sm font-semibold">{t("Responder padrões pelo modelo menor")}</h2>
          <p className="text-xs text-muted-foreground">
            {t(
              "Ligada, a mensagem do cliente que cai num padrão liberado (um oi, um sim, uma despedida) é respondida pelo modelo escolhido para \"Responder situações de padrão\" no painel de provedores, com as instruções do agente e os exemplos aprovados. Uma conversa a cada 15 fica inteira com o modelo do agente, para comparar. Tudo o que não é padrão continua com o modelo do agente. Desligada, nada muda.",
            )}
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="padroes-ligado"
            checked={ligado}
            disabled={isPending}
            onChange={(e) => setLigado(e.target.checked)}
          />
          {t("Ligar nesta empresa")}
        </label>
        <div>
          <Button type="button" disabled={!mudouChave || isPending} onClick={salvarChave} data-testid="padroes-salvar-chave">
            {isPending ? t("Salvando…") : t("Salvar padrões de resposta")}
          </Button>
        </div>
      </Card>

      <Card className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">{t("Padrões desta empresa")}</h3>
          <Button
            type="button"
            variant="outline"
            disabled={isPending || editando !== null}
            onClick={() => setEditando({ ...VAZIO, exemplos: [{ cliente: "", resposta: "" }] })}
            data-testid="padroes-novo"
          >
            {t("Novo padrão")}
          </Button>
        </div>
        {padroes === null ? (
          <p className="text-xs text-muted-foreground">{t("Carregando…")}</p>
        ) : padroes.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("Nenhum padrão cadastrado.")}</p>
        ) : (
          <ul className="divide-y divide-border">
            {padroes.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2" data-testid={`padrao-${p.codigo}`}>
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {p.codigo} · {p.nome}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {rotuloDoEstado(p.estado)} · {t("versão")} {p.versao} · {nomeDoAgente(p.agent_id)}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1">
                  {p.estado === "rascunho" || p.estado === "suspenso" ? (
                    <Button type="button" size="sm" variant="outline" disabled={isPending} onClick={() => trocarEstado(p, "observacao")}>
                      {t("Pôr em observação")}
                    </Button>
                  ) : null}
                  {p.estado === "observacao" || p.estado === "suspenso" ? (
                    <Button type="button" size="sm" disabled={isPending} onClick={() => trocarEstado(p, "liberado")}>
                      {t("Liberar")}
                    </Button>
                  ) : null}
                  {p.estado !== "suspenso" ? (
                    <Button type="button" size="sm" variant="outline" disabled={isPending} onClick={() => trocarEstado(p, "suspenso")}>
                      {t("Suspender")}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={isPending || editando !== null}
                    onClick={() => setEditando(rascunhoDe(p))}
                  >
                    {t("Editar")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {editando !== null ? (
        <Card className="space-y-3 p-4" data-testid="padroes-editor">
          <h3 className="text-sm font-semibold">{editando.id === null ? t("Novo padrão") : t("Editar padrão")}</h3>
          {editando.id !== null ? (
            <p className="text-xs text-muted-foreground">
              {t("Salvar o texto novo devolve o padrão a rascunho: ele para de responder até ser liberado de novo.")}
            </p>
          ) : null}
          <label className="flex flex-col gap-1 text-sm">
            {t("Código (ex.: P1)")}
            <input
              className="rounded-md border border-input bg-background px-2 py-1"
              value={editando.codigo}
              disabled={editando.id !== null || isPending}
              maxLength={24}
              onChange={(e) => setEditando({ ...editando, codigo: e.target.value.toUpperCase() })}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t("Nome")}
            <input
              className="rounded-md border border-input bg-background px-2 py-1"
              value={editando.nome}
              maxLength={80}
              disabled={isPending}
              onChange={(e) => setEditando({ ...editando, nome: e.target.value })}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t("Quando vale")}
            <textarea
              className="rounded-md border border-input bg-background px-2 py-1"
              rows={2}
              value={editando.quando_vale}
              maxLength={600}
              disabled={isPending}
              onChange={(e) => setEditando({ ...editando, quando_vale: e.target.value })}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t("Quando NÃO vale")}
            <textarea
              className="rounded-md border border-input bg-background px-2 py-1"
              rows={2}
              value={editando.quando_nao_vale}
              maxLength={600}
              disabled={isPending}
              onChange={(e) => setEditando({ ...editando, quando_nao_vale: e.target.value })}
            />
          </label>
          <div className="space-y-2">
            <p className="text-sm">{t("Exemplos aprovados (sem nome, telefone, documento ou dado de saúde de cliente)")}</p>
            {editando.exemplos.map((ex, i) => (
              <div key={i} className="grid gap-1 md:grid-cols-2">
                <textarea
                  aria-label={t("O cliente escreveu")}
                  placeholder={t("O cliente escreveu")}
                  className="rounded-md border border-input bg-background px-2 py-1 text-sm"
                  rows={2}
                  maxLength={500}
                  value={ex.cliente}
                  disabled={isPending}
                  onChange={(e) => {
                    const exemplos = editando.exemplos.map((x, j) => (j === i ? { ...x, cliente: e.target.value } : x));
                    setEditando({ ...editando, exemplos });
                  }}
                />
                <textarea
                  aria-label={t("Resposta aprovada")}
                  placeholder={t("Resposta aprovada")}
                  className="rounded-md border border-input bg-background px-2 py-1 text-sm"
                  rows={2}
                  maxLength={500}
                  value={ex.resposta}
                  disabled={isPending}
                  onChange={(e) => {
                    const exemplos = editando.exemplos.map((x, j) => (j === i ? { ...x, resposta: e.target.value } : x));
                    setEditando({ ...editando, exemplos });
                  }}
                />
              </div>
            ))}
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isPending || editando.exemplos.length >= MAX_EXEMPLOS}
                onClick={() => setEditando({ ...editando, exemplos: [...editando.exemplos, { cliente: "", resposta: "" }] })}
              >
                {t("Mais um exemplo")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={isPending || editando.exemplos.length <= 1}
                onClick={() => setEditando({ ...editando, exemplos: editando.exemplos.slice(0, -1) })}
              >
                {t("Tirar o último exemplo")}
              </Button>
            </div>
          </div>
          <fieldset className="space-y-1">
            <legend className="text-sm">{t("Além de responder, o modelo menor pode")}</legend>
            {FERRAMENTAS_PERMITIDAS_EM_PADRAO.map((f) => (
              <label key={f} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={editando.ferramentas.includes(f)}
                  disabled={isPending}
                  onChange={(e) =>
                    setEditando({
                      ...editando,
                      ferramentas: e.target.checked
                        ? [...editando.ferramentas, f]
                        : editando.ferramentas.filter((x) => x !== f),
                    })
                  }
                />
                {f === "save_lead_note" ? t("Gravar nota do lead") : t("Ler nota do lead")}
              </label>
            ))}
          </fieldset>
          <label className="flex flex-col gap-1 text-sm">
            {t("Vale para")}
            <select
              className="rounded-md border border-input bg-background px-2 py-1"
              value={editando.agent_id ?? ""}
              disabled={isPending}
              onChange={(e) => setEditando({ ...editando, agent_id: e.target.value === "" ? null : e.target.value })}
            >
              <option value="">{t("Todos os agentes")}</option>
              {agentes.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <div className="flex gap-2">
            <Button type="button" disabled={isPending} onClick={salvarPadrao} data-testid="padroes-salvar-padrao">
              {isPending ? t("Salvando…") : t("Salvar em rascunho")}
            </Button>
            <Button type="button" variant="ghost" disabled={isPending} onClick={() => setEditando(null)}>
              {t("Cancelar")}
            </Button>
          </div>
        </Card>
      ) : null}
    </div>
  );
}
