"use client";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Card } from "@/components/ui/card";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";

/**
 * PC-124 — As enquetes que o CRM leu nos grupos sem ninguém cadastrar.
 *
 * Cada opção diz se a IA chama quem votar nela, e a escolha vale na hora: ligar
 * uma opção também chama quem já tinha votado. Nenhum nome nem número aqui, só a
 * enquete e quantas pessoas ela pôs na fila. Sem enquete lida, nada aparece.
 */
const ROTA = "/api/v1/channels/atendimento-externo/enquetes-vistas";

interface Opcao {
  valor: string;
  chamar: boolean;
}
interface Enquete {
  id: string;
  grupo: string | null;
  pergunta: string | null;
  opcoes: Opcao[];
  autor: "proprio" | "administrador" | "participante" | "nao_confirmado";
  vale: boolean;
  segue_cadastro: boolean;
  vista_em: string;
  pessoas_na_fila: number;
}

export function EnquetesVistas() {
  const t = useT();
  const [enquetes, setEnquetes] = useState<Enquete[]>([]);
  const [leituraFalhou, setLeituraFalhou] = useState(false);
  const [salvando, setSalvando] = useState<string | null>(null);

  useEffect(() => {
    let vivo = true;
    apiClient
      .get<{ data: { enquetes: Enquete[] } }>(ROTA)
      .then(({ data }) => {
        if (vivo) setEnquetes(data.enquetes);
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
      <Card className="p-4 text-sm text-muted-foreground" data-testid="enquetes-vistas">
        {t("Não foi possível ler as enquetes dos grupos. Recarregue a tela.")}
      </Card>
    );
  }
  if (enquetes.length === 0) return null;

  async function trocar(enquete: Enquete, k: number, chamar: boolean) {
    const opcoes = enquete.opcoes.map((o, j) => (j === k ? { ...o, chamar } : o));
    setSalvando(enquete.id);
    try {
      await apiClient.patch(ROTA, { id: enquete.id, opcoes });
      setEnquetes((atuais) => atuais.map((e) => (e.id === enquete.id ? { ...e, opcoes } : e)));
      toast.success(
        chamar ? t("A IA vai chamar quem vota nesta opção, inclusive quem já votou.") : t("A IA não chama mais quem vota nesta opção."),
      );
    } catch (e) {
      showApiError(e);
    } finally {
      setSalvando(null);
    }
  }

  const situacao = (e: Enquete): string | null => {
    if (e.segue_cadastro) return t("Esta enquete está cadastrada: vale o que está no quadro Enquetes do grupo.");
    if (e.autor === "participante") return t("Quem postou não administra o grupo: a IA não chama ninguém por ela.");
    if (e.autor === "nao_confirmado") return t("Ainda não deu para confirmar se quem postou administra o grupo: a IA não chama ninguém por ela até confirmar.");
    if (e.opcoes.length === 0) return t("O WhatsApp não entregou os votos desta enquete: o número não estava conectado quando ela foi postada. Poste de novo para a IA poder chamar.");
    return null;
  };

  return (
    <Card className="flex flex-col gap-4 p-4" data-testid="enquetes-vistas">
      <div>
        <h3 className="text-sm font-semibold">{t("Enquetes lidas nos grupos")}</h3>
        <p className="text-xs text-muted-foreground">
          {t("Enquetes dos últimos 30 dias que o CRM reconheceu sozinho. Marque as opções em que a IA deve chamar quem vota. A mudança vale na hora.")}
        </p>
      </div>
      {enquetes.map((e) => {
        const aviso = situacao(e);
        return (
          <div key={e.id} className="flex flex-col gap-2 rounded-md border border-border p-3">
            <div>
              <p className="text-sm font-medium">{e.pergunta ?? t("Enquete sem a pergunta (postada antes de o CRM acompanhar)")}</p>
              <p className="text-xs text-muted-foreground">
                {e.grupo ?? t("Grupo sem nome no CRM")} · {t("Pessoas que entraram na fila")}: {e.pessoas_na_fila}
              </p>
            </div>
            {aviso && (
              <p className="text-xs text-muted-foreground" role="status">
                {aviso}
              </p>
            )}
            {!e.segue_cadastro &&
              e.opcoes.map((o, k) => (
                <label key={o.valor} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={o.chamar}
                    disabled={salvando === e.id || !e.vale}
                    onChange={(v) => void trocar(e, k, v.target.checked)}
                  />
                  <span>{o.valor}</span>
                </label>
              ))}
          </div>
        );
      })}
    </Card>
  );
}
