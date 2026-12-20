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
  sem_nome?: boolean;
  so_audio?: boolean;
  abertura?: Abertura;
  voz: VozDaTela;
}

interface Abertura {
  ligada: boolean;
  manha: string;
  tarde: string;
  noite: string;
}

const PERIODOS = ["manha", "tarde", "noite"] as const;

const ABERTURA_VAZIA: Abertura = { ligada: false, manha: "", tarde: "", noite: "" };

/** A frase tem fala gravada e ativa? Mesma régua do turno: espaço e maiúscula não contam. */
function temFalaAtiva(falas: AudioProntoDaTela[], frase: string): boolean {
  const n = (x: string) => x.normalize("NFC").replace(/\s+/g, " ").trim().toLocaleLowerCase("pt-BR");
  return frase.trim() !== "" && falas.some((f) => f.ativo && n(f.texto) === n(frase));
}

/** 0 a 1 no banco; a tela mostra 0 a 100. Vazio = padrão da voz. */
function emPorcento(v: number | null): string {
  return v === null ? "" : String(Math.round(v * 100));
}
function dePorcento(v: string): number | null {
  if (v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) / 100 : null;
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
  const [ajustes, setAjustes] = useState({ estabilidade: "", similaridade: "", estilo: "", idioma: "" });
  const [textoDoArquivo, setTextoDoArquivo] = useState("");
  const [arquivo, setArquivo] = useState<File | null>(null);
  const [abertura, setAbertura] = useState<Abertura>(ABERTURA_VAZIA);
  const rotulosDoPeriodo = { manha: t("Manhã (até 11h59)"), tarde: t("Tarde (até 17h59)"), noite: t("Noite") };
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
        setAbertura(cfg.data.abertura ?? ABERTURA_VAZIA);
        setAjustes({
          estabilidade: emPorcento(cfg.data.voz.estabilidade),
          similaridade: emPorcento(cfg.data.voz.similaridade),
          estilo: emPorcento(cfg.data.voz.estilo),
          idioma: cfg.data.voz.idioma ?? "",
        });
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
        setAbertura(data.abertura ?? ABERTURA_VAZIA);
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

  function salvarAjustes() {
    gravarConta(
      {
        estabilidade: dePorcento(ajustes.estabilidade),
        similaridade: dePorcento(ajustes.similaridade),
        estilo: dePorcento(ajustes.estilo),
        idioma: ajustes.idioma || null,
      },
      t("Ajustes salvos. Valem para as próximas gravações."),
    );
  }

  function enviarArquivo() {
    if (!arquivo || !textoDoArquivo.trim()) return;
    startTransition(async () => {
      try {
        const form = new FormData();
        form.append("texto", textoDoArquivo.trim());
        form.append("arquivo", arquivo);
        const res = await fetch("/api/v1/ai/audios-prontos/arquivo", { method: "POST", body: form });
        const corpo = (await res.json().catch(() => null)) as
          | { data?: AudioProntoDaTela; error?: { message?: string } }
          | null;
        if (!res.ok || !corpo?.data) {
          toast.error(corpo?.error?.message ?? t("Não consegui enviar o arquivo."));
          return;
        }
        const nova = corpo.data;
        setFalas((lista) => [...lista.filter((f) => f.id !== nova.id), nova]);
        setTextoDoArquivo("");
        setArquivo(null);
        toast.success(t("Fala enviada."));
      } catch {
        toast.error(t("Não consegui enviar o arquivo."));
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
        <h3 className="text-sm font-medium">{t("Ajustes da voz")}</h3>
        <p className="text-sm text-muted-foreground">
          {t("Os mesmos do site da ElevenLabs, de 0 a 100. Em branco, vale o padrão da voz. Valem para as próximas gravações.")}
        </p>
        <div className="flex flex-wrap items-end gap-3">
          {(
            [
              ["estabilidade", t("Estabilidade")],
              ["similaridade", t("Similaridade")],
              ["estilo", t("Estilo")],
            ] as const
          ).map(([campo, rotulo]) => (
            <label key={campo} className="flex flex-col gap-1 text-sm">
              {rotulo}
              <input
                type="number"
                min={0}
                max={100}
                className="h-9 w-24 rounded-md border px-2 text-sm"
                value={ajustes[campo]}
                onChange={(e) => setAjustes((a) => ({ ...a, [campo]: e.target.value }))}
              />
            </label>
          ))}
          <label className="flex flex-col gap-1 text-sm">
            {t("Idioma")}
            <select
              className="h-9 rounded-md border px-2 text-sm"
              value={ajustes.idioma}
              onChange={(e) => setAjustes((a) => ({ ...a, idioma: e.target.value }))}
            >
              <option value="">{t("Automático")}</option>
              <option value="pt">{t("Português")}</option>
              <option value="es">{t("Espanhol")}</option>
              <option value="en">{t("Inglês")}</option>
            </select>
          </label>
          <Button type="button" size="sm" variant="outline" disabled={isPending} onClick={salvarAjustes}>
            {t("Salvar ajustes")}
          </Button>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={voz.efeito_celular}
            disabled={isPending}
            onChange={(e) =>
              gravarConta(
                { efeito_celular: e.target.checked },
                e.target.checked ? t("Efeito de celular ligado.") : t("Efeito de celular desligado."),
              )
            }
          />
          {t("Efeito de microfone de celular (a voz soa como um áudio gravado no celular)")}
        </label>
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
        <div className="flex flex-col gap-2 rounded-md border p-2">
          <p className="text-sm text-muted-foreground">
            {t("Ou envie um áudio gravado fora (ex.: no site da ElevenLabs). Escreva a frase exata que ele fala. Não desconta da franquia.")}
          </p>
          <input
            className="h-9 rounded-md border px-3 text-sm"
            aria-label={t("Frase do arquivo")}
            placeholder={t("Frase exata do áudio")}
            value={textoDoArquivo}
            onChange={(e) => setTextoDoArquivo(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="file"
              accept="audio/*"
              aria-label={t("Arquivo de áudio")}
              className="text-sm"
              onChange={(e) => setArquivo(e.target.files?.[0] ?? null)}
            />
            <Button
              type="button"
              size="sm"
              disabled={isPending || !arquivo || !textoDoArquivo.trim()}
              onClick={enviarArquivo}
            >
              {t("Enviar áudio")}
            </Button>
          </div>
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

      <section className="flex items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={estado.sem_nome === true}
            disabled={isPending}
            onChange={(e) =>
              gravarConta(
                { sem_nome: e.target.checked },
                e.target.checked ? t("Áudio sem nome ligado.") : t("Áudio sem nome desligado."),
              )
            }
          />
          {t("Quando o nome do lead não estiver gravado, mandar o áudio da mesma frase sem o nome")}
        </label>
      </section>

      <section className="flex items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={estado.so_audio === true}
            disabled={isPending}
            onChange={(e) =>
              gravarConta(
                { so_audio: e.target.checked },
                e.target.checked ? t("Só o áudio ligado.") : t("Só o áudio desligado."),
              )
            }
          />
          {t("Mandar só o áudio, sem o texto (o texto fica só aqui no CRM)")}
        </label>
      </section>
      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">{t("Abertura garantida no primeiro contato")}</h3>
        <p className="text-muted-foreground text-sm">
          {t(
            "Para o lead novo, a primeira resposta da IA vira a abertura da hora, a frase gravada, seja qual for o texto que a IA escreveu. Com \"só o áudio\" ligado, o lead recebe só a nota de voz. Grave as três frases antes de ligar.",
          )}
        </p>
        {PERIODOS.map((campo) => (
          <label key={campo} className="flex flex-col gap-1 text-sm">
            <span>{rotulosDoPeriodo[campo]}</span>
            <input
              className="rounded-md border px-2 py-1"
              value={abertura[campo]}
              disabled={isPending}
              onChange={(e) => setAbertura({ ...abertura, [campo]: e.target.value })}
            />
            {abertura[campo].trim() !== "" && !temFalaAtiva(falas, abertura[campo]) ? (
              <span className="text-destructive text-xs">{t("Esta frase ainda não tem áudio gravado e ativo.")}</span>
            ) : null}
          </label>
        ))}
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={abertura.ligada}
            disabled={isPending}
            onChange={(e) => setAbertura({ ...abertura, ligada: e.target.checked })}
          />
          {t("Ligar a abertura garantida")}
        </label>
        <div>
          <Button
            type="button"
            size="sm"
            disabled={
              isPending ||
              !abertura.manha.trim() ||
              !abertura.tarde.trim() ||
              !abertura.noite.trim() ||
              (abertura.ligada &&
                ![abertura.manha, abertura.tarde, abertura.noite].every((f) => temFalaAtiva(falas, f)))
            }
            onClick={() => gravarConta({ abertura }, t("Abertura salva."))}
          >
            {t("Salvar a abertura")}
          </Button>
        </div>
      </section>
    </Card>
  );
}
