"use client";
/**
 * PC-084: áudio pronto da IA — a conta da ElevenLabs, a voz, as falas gravadas
 * e a chave da empresa. Só o administrador da instalação vê (a página nem
 * desenha para os demais) e só ele grava (as rotas conferem de novo).
 *
 * O caminho: cadastrar a chave → escolher a voz → gravar as frases (uma por
 * linha; frase já gravada não gasta crédito) → ouvir → ligar a chave. Nasce
 * DESLIGADO: até ligar, a IA manda só texto.
 */
import { useEffect, useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import type { AudioProntoDaTela, VozDaTela } from "@/lib/voz/servidor";

interface Estado {
  ligado: boolean;
  voz: VozDaTela;
}

interface VozDaConta {
  voice_id: string;
  nome: string;
  idioma: string | null;
  genero: string | null;
}

interface RespostaDaGravacao {
  gravados: AudioProntoDaTela[];
  novos: number;
  caracteres: number;
  falhas: Array<{ texto: string; motivo: string }>;
}

export function AudioProntoForm() {
  const t = useT();
  const [estado, setEstado] = useState<Estado | null>(null);
  const [chave, setChave] = useState("");
  const [vozes, setVozes] = useState<VozDaConta[] | null>(null);
  const [falas, setFalas] = useState<AudioProntoDaTela[]>([]);
  const [frases, setFrases] = useState("");
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    let vivo = true;
    Promise.all([
      apiClient.get<{ data: Estado }>("/api/v1/settings/audio-pronto"),
      apiClient.get<{ data: AudioProntoDaTela[] }>("/api/v1/ai/audios-prontos"),
    ])
      .then(([cfg, lista]) => {
        if (!vivo) return;
        setEstado(cfg.data);
        setFalas(Array.isArray(lista?.data) ? lista.data : []);
      })
      .catch(() => {
        if (vivo) toast.error(t("Não consegui carregar o áudio pronto."));
      });
    return () => {
      vivo = false;
    };
  }, [t]);

  function gravarConta(corpo: Record<string, unknown>, sucesso: string) {
    startTransition(async () => {
      try {
        const { data } = await apiClient.patch<{ data: Estado }>("/api/v1/settings/audio-pronto", corpo);
        setEstado(data);
        setChave("");
        toast.success(sucesso);
      } catch (e) {
        toast.error(e instanceof Error && e.message ? e.message : t("Não consegui salvar."));
      }
    });
  }

  function carregarVozes() {
    startTransition(async () => {
      try {
        const { data } = await apiClient.get<{ data: VozDaConta[] }>("/api/v1/ai/voz/vozes");
        setVozes(data);
      } catch (e) {
        toast.error(e instanceof Error && e.message ? e.message : t("Não consegui listar as vozes."));
      }
    });
  }

  function gravarFrases(substituir: boolean) {
    const textos = frases
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (textos.length === 0) return;
    startTransition(async () => {
      try {
        // A gravação desconta da franquia de tokens: mostra a conta antes.
        const { data: conta } = await apiClient.post<{
          data: { frases_novas: number; tokens: number; tokens_restantes: number | null };
        }>("/api/v1/ai/audios-prontos", { textos, substituir, estimar: true });
        if (conta.frases_novas === 0) {
          toast.success(t("Essas frases já estão gravadas."));
          return;
        }
        const aviso =
          `${conta.frases_novas} ${t("frases novas")} · ${conta.tokens.toLocaleString("pt-BR")} ${t("tokens da franquia")}` +
          (conta.tokens_restantes !== null
            ? ` (${t("restam")} ${conta.tokens_restantes.toLocaleString("pt-BR")})`
            : "");
        if (!window.confirm(`${t("Gravar agora?")}\n${aviso}`)) return;
        const { data } = await apiClient.post<{ data: RespostaDaGravacao }>("/api/v1/ai/audios-prontos", {
          textos,
          substituir,
        });
        setFalas((lista) => {
          const porId = new Map(lista.map((f) => [f.id, f]));
          for (const g of data.gravados) porId.set(g.id, g);
          return [...porId.values()];
        });
        if (data.falhas.length > 0) toast.error(data.falhas[0]!.motivo);
        else toast.success(t("Falas gravadas."));
        if (data.falhas.length === 0) setFrases("");
      } catch (e) {
        toast.error(e instanceof Error && e.message ? e.message : t("Não consegui gravar."));
      }
    });
  }

  function ouvir(f: AudioProntoDaTela) {
    startTransition(async () => {
      try {
        const { data } = await apiClient.get<{ data: { url: string } }>(`/api/v1/ai/audios-prontos/${f.id}`);
        await new Audio(data.url).play();
      } catch {
        toast.error(t("Não consegui tocar a fala."));
      }
    });
  }

  function trocarAtivo(f: AudioProntoDaTela) {
    startTransition(async () => {
      try {
        const { data } = await apiClient.patch<{ data: AudioProntoDaTela }>(`/api/v1/ai/audios-prontos/${f.id}`, {
          ativo: !f.ativo,
        });
        setFalas((lista) => lista.map((x) => (x.id === data.id ? data : x)));
      } catch {
        toast.error(t("Não consegui salvar."));
      }
    });
  }

  if (estado === null) return null;
  const voz = estado.voz;

  return (
    <Card className="flex flex-col gap-4 p-4" data-testid="audio-pronto">
      <div>
        <h2 className="text-base font-semibold">{t("Áudio pronto da IA")}</h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          {t(
            "Frases gravadas uma vez na ElevenLabs. Quando a IA for mandar exatamente uma delas, a nota de voz sai antes do texto. A ElevenLabs só cobra ao gravar; no atendimento o custo é zero.",
          )}
        </p>
      </div>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">{t("1. Chave da ElevenLabs")}</h3>
        <p className="text-sm text-muted-foreground">
          {voz.tem_chave
            ? `${t("Chave cadastrada, final")} ${voz.api_key_last4 ?? ""}`
            : t("Nenhuma chave cadastrada.")}
        </p>
        <div className="flex flex-wrap gap-2">
          <input
            type="password"
            autoComplete="off"
            className="h-9 min-w-64 rounded-md border px-3 text-sm"
            placeholder="sk_…"
            aria-label={t("Chave da ElevenLabs")}
            value={chave}
            onChange={(e) => setChave(e.target.value)}
          />
          <Button
            type="button"
            size="sm"
            disabled={isPending || chave.trim().length < 10}
            onClick={() => gravarConta({ chave: chave.trim() }, t("Chave salva."))}
          >
            {voz.tem_chave ? t("Trocar chave") : t("Salvar chave")}
          </Button>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">{t("2. Voz")}</h3>
        <p className="text-sm text-muted-foreground">
          {voz.voice_id ? `${t("Voz escolhida:")} ${voz.voice_nome ?? voz.voice_id}` : t("Nenhuma voz escolhida.")}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={isPending || !voz.tem_chave} onClick={carregarVozes}>
            {t("Ver vozes da conta")}
          </Button>
          {vozes !== null ? (
            <select
              className="h-9 rounded-md border px-2 text-sm"
              aria-label={t("Voz")}
              value={voz.voice_id ?? ""}
              onChange={(e) => {
                const v = vozes.find((x) => x.voice_id === e.target.value);
                if (v) gravarConta({ voice_id: v.voice_id, voice_nome: v.nome }, t("Voz salva."));
              }}
            >
              <option value="">{t("Escolha uma voz")}</option>
              {vozes.map((v) => (
                <option key={v.voice_id} value={v.voice_id}>
                  {[v.nome, v.genero, v.idioma].filter(Boolean).join(" · ")}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">{t("3. Frases")}</h3>
        <p className="text-sm text-muted-foreground">
          {t("Uma frase por linha, exatamente como a IA escreve. Frase já gravada não gasta crédito.")}
        </p>
        <textarea
          className="min-h-28 rounded-md border p-2 text-sm"
          aria-label={t("Frases para gravar")}
          value={frases}
          onChange={(e) => setFrases(e.target.value)}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            disabled={isPending || !voz.tem_chave || !voz.voice_id || !frases.trim()}
            onClick={() => gravarFrases(false)}
          >
            {t("Gravar frases")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={isPending || !voz.tem_chave || !voz.voice_id || !frases.trim()}
            onClick={() => gravarFrases(true)}
          >
            {t("Gravar de novo com a voz atual")}
          </Button>
        </div>
        {falas.length > 0 ? (
          <ul className="flex flex-col gap-1 text-sm">
            {falas.map((f) => (
              <li key={f.id} className="flex items-center gap-2">
                <Button type="button" size="sm" variant="ghost" disabled={isPending} onClick={() => ouvir(f)}>
                  {t("Ouvir")}
                </Button>
                <span className={f.ativo ? "" : "text-muted-foreground line-through"}>{f.texto}</span>
                <Button type="button" size="sm" variant="ghost" disabled={isPending} onClick={() => trocarAtivo(f)}>
                  {f.ativo ? t("Desativar") : t("Reativar")}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="flex items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={estado.ligado}
            disabled={isPending}
            onChange={(e) =>
              gravarConta(
                { ligado: e.target.checked },
                e.target.checked ? t("Áudio pronto ligado.") : t("Áudio pronto desligado."),
              )
            }
          />
          {t("Mandar a nota de voz quando a IA escrever uma frase gravada")}
        </label>
      </section>
    </Card>
  );
}
