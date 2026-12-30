"use client";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";

/**
 * PC-076 — Abordar quem entra nos grupos, no canal de atendimento externo.
 *
 * Um número da empresa conectado por QR só OBSERVA os grupos escolhidos aqui.
 * Quem entra recebe, pela conexão OFICIAL, os diálogos da plataforma na ordem
 * (cada um manda um modelo aprovado da Meta), um por toque, até responder. Quem
 * responde segue com a IA pela entrada normal do canal. Desligada de fábrica.
 * A tela mostra só configuração e contagens: nenhum número de quem entrou.
 */
const ROTA = "/api/v1/channels/atendimento-externo/abordagem-de-grupo";

interface Config {
  ligada: boolean;
  conexao_oficial_id: string | null;
  dialogos: string[];
  dialogo_por_grupo: Record<string, string>;
  grupos: string[];
  janela_inicio: number;
  janela_fim: number;
  dias: number[];
  intervalo_envios_s: number;
  intervalo_toques_h: number;
  numeros_ignorados: string[];
  chama_sem_cadastro: boolean;
  rechama_apos_dias: number | null;
  dialogos_rechamada: string[];
  intervalo_rechamada_h: number | null;
}
interface Estado {
  config: Config;
  so_votos_novos: boolean;
  conexoes_oficiais: { id: string; nome: string | null }[];
  numeros_de_qr: { id: string; nome: string | null; status: string | null }[];
  grupos_vistos: { chat_id: string; nome: string | null; numero: string | null }[];
  contagens: Record<string, number>;
}

const ID_DE_DIALOGO = /^[0-9a-f]{24}$/;

export function AbordagemDoGrupo() {
  const t = useT();
  const [estado, setEstado] = useState<Estado | null>(null);
  const [leituraFalhou, setLeituraFalhou] = useState(false);
  const [salvando, setSalvando] = useState(false);
  // Os campos de texto ficam como o usuário digitou até salvar.
  const [dialogosTexto, setDialogosTexto] = useState<string[]>(["", "", ""]);
  const [deNovoTexto, setDeNovoTexto] = useState<string[]>(["", "", ""]);
  const [ignoradosTexto, setIgnoradosTexto] = useState("");
  // Pergunta de quem está LIGANDO a leitura sem cadastro; depois de salva, some.
  const [jaValia, setJaValia] = useState(false);
  const [relerVotos, setRelerVotos] = useState(true);

  useEffect(() => {
    let vivo = true;
    apiClient
      .get<{ data: Estado }>(ROTA)
      .then(({ data }) => {
        if (!vivo) return;
        setEstado(data);
        setJaValia(data.config.ligada && data.config.chama_sem_cadastro);
        setRelerVotos(!data.so_votos_novos);
        const d = [...data.config.dialogos];
        while (d.length < 3) d.push("");
        setDialogosTexto(d);
        const deNovo = [...data.config.dialogos_rechamada];
        while (deNovo.length < 3) deNovo.push("");
        setDeNovoTexto(deNovo);
        setIgnoradosTexto(data.config.numeros_ignorados.join("\n"));
      })
      .catch(() => {
        if (vivo) setLeituraFalhou(true);
      });
    return () => {
      vivo = false;
    };
  }, []);

  if (leituraFalhou) {
    return (
      <Card className="p-4 text-sm text-muted-foreground" data-testid="abordagem-do-grupo">
        {t("Não foi possível ler a abordagem de quem entra nos grupos. Recarregue a tela.")}
      </Card>
    );
  }
  if (!estado) return null;
  const c = estado.config;
  const mudar = (parte: Partial<Config>) => setEstado({ ...estado, config: { ...c, ...parte } });

  const dialogos = dialogosTexto.map((d) => d.trim()).filter((d) => d !== "");
  const deNovo = deNovoTexto.map((d) => d.trim()).filter((d) => d !== "");
  const deNovoInvalido = deNovo.some((d) => !ID_DE_DIALOGO.test(d));
  const porGrupo = Object.fromEntries(
    Object.entries(c.dialogo_por_grupo ?? {})
      .map(([g, d]) => [g, d.trim()] as const)
      .filter(([g, d]) => d !== "" && c.grupos.includes(g)),
  );
  const dialogoInvalido =
    dialogos.some((d) => !ID_DE_DIALOGO.test(d)) || Object.values(porGrupo).some((d) => !ID_DE_DIALOGO.test(d));
  const ignorados = ignoradosTexto
    .split(/[\s,;]+/)
    .map((n) => n.replace(/\D/g, ""))
    .filter((n) => n !== "");

  // Grupo escolhido que o número não mostra agora continua na lista (e pode sair).
  const gruposNaTela = [
    ...estado.grupos_vistos,
    ...c.grupos
      .filter((g) => !estado.grupos_vistos.some((v) => v.chat_id === g))
      .map((g) => ({ chat_id: g, nome: null, numero: null })),
  ];

  const DIAS = [t("Dom"), t("Seg"), t("Ter"), t("Qua"), t("Qui"), t("Sex"), t("Sáb")];

  async function salvar() {
    setSalvando(true);
    try {
      await apiClient.put(ROTA, { ...c, dialogos, dialogo_por_grupo: porGrupo, dialogos_rechamada: deNovo, numeros_ignorados: ignorados, reler_votos: relerVotos });
      setJaValia(c.ligada && c.chama_sem_cadastro);
      toast.success(t("Abordagem de grupo salva."));
    } catch (e) {
      showApiError(e);
    } finally {
      setSalvando(false);
    }
  }

  const n = estado.contagens;
  const qrConectado = estado.numeros_de_qr.some((q) => q.status === "WORKING");

  return (
    <Card className="flex flex-col gap-4 p-4" data-testid="abordagem-do-grupo">
      <div>
        <h3 className="text-sm font-semibold">{t("Abordar quem entra nos grupos")}</h3>
        <p className="text-xs text-muted-foreground">
          {t("Um número da empresa conectado por QR só observa os grupos marcados abaixo. Quem entra recebe, pela conexão oficial, os diálogos da plataforma na ordem (cada diálogo manda um modelo aprovado da Meta), um por toque, até responder. Quem responde segue com a IA. Nada sai pelo número de QR.")}
        </p>
      </div>

      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={c.ligada} onChange={(e) => mudar({ ligada: e.target.checked })} />
        {t("Ligar a abordagem de quem entra nos grupos")}
      </label>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="abordagem-conexao">{t("Conexão oficial por onde a mensagem sai")}</Label>
        <select
          id="abordagem-conexao"
          className="h-9 w-full rounded-md border bg-background px-2 text-sm"
          value={c.conexao_oficial_id ?? ""}
          onChange={(e) => mudar({ conexao_oficial_id: e.target.value === "" ? null : e.target.value })}
        >
          <option value="">{t("Escolha a conexão")}</option>
          {estado.conexoes_oficiais.map((x) => (
            <option key={x.id} value={x.id}>
              {x.nome ?? x.id}
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label>{t("Diálogos da plataforma, na ordem dos toques")}</Label>
        {dialogosTexto.map((d, i) => (
          <Input
            key={i}
            aria-label={t("Id do diálogo do toque")}
            placeholder={i === 0 ? t("1º toque: id do diálogo (24 letras e números)") : t("Toque seguinte (opcional)")}
            value={d}
            onChange={(e) => setDialogosTexto(dialogosTexto.map((x, j) => (j === i ? e.target.value : x)))}
          />
        ))}
        {dialogosTexto.length < 5 && (
          <div>
            <Button variant="outline" size="sm" onClick={() => setDialogosTexto([...dialogosTexto, ""])}>
              {t("Adicionar toque")}
            </Button>
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          {dialogoInvalido
            ? t("Um dos ids não tem o formato do diálogo da plataforma (24 letras de a a f e números).")
            : t("O id aparece no endereço da tela do diálogo na plataforma. Cada diálogo manda o modelo do toque e deixa o chat pronto para a resposta ir à IA.")}
        </p>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label>{t("Grupos observados")}</Label>
        {!qrConectado && (
          <p className="text-xs text-muted-foreground" role="status">
            {t("Nenhum número de QR desta empresa está conectado: conecte um número que esteja nos grupos para vê-los aqui.")}
          </p>
        )}
        {gruposNaTela.map((g) => (
          <div key={g.chat_id} className="flex flex-col gap-1">
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={c.grupos.includes(g.chat_id)}
                onChange={(e) =>
                  mudar({ grupos: e.target.checked ? [...c.grupos, g.chat_id] : c.grupos.filter((x) => x !== g.chat_id) })
                }
              />
              <span>{g.nome ?? t("Grupo que o número não mostra agora")}</span>
            </label>
            {c.grupos.includes(g.chat_id) && (
              <Input
                className="ml-6 max-w-sm"
                aria-label={t("Diálogo do 1º toque deste grupo")}
                placeholder={t("Diálogo do 1º toque deste grupo (opcional)")}
                value={c.dialogo_por_grupo?.[g.chat_id] ?? ""}
                onChange={(e) => mudar({ dialogo_por_grupo: { ...(c.dialogo_por_grupo ?? {}), [g.chat_id]: e.target.value } })}
              />
            )}
          </div>
        ))}
        <p className="text-xs text-muted-foreground">
          {t("Com um diálogo próprio por grupo, o 1º toque pode etiquetar e anotar de qual grupo a pessoa veio. Sem ele, vale o 1º diálogo da lista.")}
        </p>
      </div>

      <div className="flex flex-col gap-2 rounded-md border border-border p-3">
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={c.chama_sem_cadastro}
            onChange={(e) => mudar({ chama_sem_cadastro: e.target.checked })}
          />
          <span>{t("Chamar quem vota em qualquer enquete destes grupos, mesmo sem cadastrar")}</span>
        </label>
        <p className="text-xs text-muted-foreground">
          {t("Vale para enquete postada pelo próprio número ou por um administrador do grupo. Quem vota numa opção de recusa (\"não\", \"prefiro particular\") não é chamado. O número precisa estar conectado na hora em que a enquete é postada.")}
        </p>
        {c.chama_sem_cadastro && !jaValia && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={relerVotos} onChange={(e) => setRelerVotos(e.target.checked)} />
            <span>{t("Chamar também quem votou nos últimos 7 dias (desmarque se a equipe já chamou essas pessoas)")}</span>
          </label>
        )}
        <div className="flex flex-col gap-1.5 sm:max-w-sm">
          <Label htmlFor="abordagem-rechamar">{t("Votou de novo: chamar quem já recebeu a sequência depois de (dias)")}</Label>
          <Input
            id="abordagem-rechamar"
            type="number"
            min={1}
            max={90}
            placeholder={t("Vazio = nunca chama de novo")}
            value={c.rechama_apos_dias ?? ""}
            onChange={(e) => mudar({ rechama_apos_dias: e.target.value === "" ? null : Number(e.target.value) })}
          />
        </div>
        <div className="flex flex-col gap-1.5 sm:max-w-sm">
          <Label htmlFor="abordagem-rechamada-toques">{t("Segunda chamada: espaço entre um toque e o seguinte (horas)")}</Label>
          <Input
            id="abordagem-rechamada-toques"
            type="number"
            min={12}
            max={168}
            placeholder={t("Vazio = o mesmo da primeira")}
            value={c.intervalo_rechamada_h ?? ""}
            onChange={(e) => mudar({ intervalo_rechamada_h: e.target.value === "" ? null : Number(e.target.value) })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label>{t("Diálogos da segunda chamada, na ordem dos toques")}</Label>
          {deNovoTexto.map((d, i) => (
            <Input
              key={i}
              aria-label={t("Id do diálogo da segunda chamada")}
              placeholder={i === 0 ? t("1º toque: id do diálogo (24 letras e números)") : t("Toque seguinte (opcional)")}
              value={d}
              onChange={(e) => setDeNovoTexto(deNovoTexto.map((x, j) => (j === i ? e.target.value : x)))}
            />
          ))}
          <p className="text-xs text-muted-foreground">
            {deNovoInvalido
              ? t("Um dos ids não tem o formato do diálogo da plataforma (24 letras de a a f e números).")
              : t("Quem já recebeu a primeira sequência recebe estes diálogos, nunca os mesmos outra vez, e no máximo uma vez a cada 30 dias. Cliente, contato bloqueado, quem conversou dentro desse prazo e quem tem compromisso marcado não são chamados.")}
          </p>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="abordagem-inicio">{t("Horário: das (hora)")}</Label>
          <Input
            id="abordagem-inicio"
            type="number"
            min={0}
            max={23}
            value={c.janela_inicio}
            onChange={(e) => mudar({ janela_inicio: Number(e.target.value) })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="abordagem-fim">{t("até as (hora)")}</Label>
          <Input
            id="abordagem-fim"
            type="number"
            min={1}
            max={24}
            value={c.janela_fim}
            onChange={(e) => mudar({ janela_fim: Number(e.target.value) })}
          />
        </div>
      </div>
      <div className="flex flex-wrap gap-3">
        {DIAS.map((rotulo, dia) => (
          <label key={dia} className="flex items-center gap-1 text-xs">
            <input
              type="checkbox"
              checked={c.dias.includes(dia)}
              onChange={(e) => mudar({ dias: e.target.checked ? [...c.dias, dia] : c.dias.filter((x) => x !== dia) })}
            />
            {rotulo}
          </label>
        ))}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="abordagem-espaco">{t("Espaço entre dois envios (segundos)")}</Label>
          <Input
            id="abordagem-espaco"
            type="number"
            min={120}
            max={3600}
            value={c.intervalo_envios_s}
            onChange={(e) => mudar({ intervalo_envios_s: Number(e.target.value) })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="abordagem-toques">{t("Espaço entre um toque e o seguinte (horas)")}</Label>
          <Input
            id="abordagem-toques"
            type="number"
            min={12}
            max={168}
            value={c.intervalo_toques_h}
            onChange={(e) => mudar({ intervalo_toques_h: Number(e.target.value) })}
          />
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="abordagem-ignorados">{t("Números que nunca recebem (equipe e administradores do grupo)")}</Label>
        <textarea
          id="abordagem-ignorados"
          className="min-h-20 w-full rounded-md border bg-background px-2 py-1 text-sm"
          placeholder={t("Um por linha, com DDD (ex.: 31999990000)")}
          value={ignoradosTexto}
          onChange={(e) => setIgnoradosTexto(e.target.value)}
        />
      </div>

      <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4" data-testid="abordagem-contagens">
        <div>
          <dt className="text-muted-foreground">{t("Na fila")}</dt>
          <dd className="font-semibold">{(n.pendente ?? 0) + (n.enviando ?? 0)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("Em sequência")}</dt>
          <dd className="font-semibold">{n.em_sequencia ?? 0}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("Responderam")}</dt>
          <dd className="font-semibold">{n.respondeu ?? 0}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("Sequência completa")}</dt>
          <dd className="font-semibold">{n.concluida ?? 0}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("Não abordados")}</dt>
          <dd className="font-semibold">{n.descartada ?? 0}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("Falharam")}</dt>
          <dd className="font-semibold">{n.falhou ?? 0}</dd>
        </div>
      </dl>

      <div>
        <Button onClick={salvar} disabled={salvando || dialogoInvalido || deNovoInvalido}>
          {salvando ? t("Salvando…") : t("Salvar abordagem")}
        </Button>
      </div>
    </Card>
  );
}
