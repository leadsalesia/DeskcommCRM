"use client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { ehEcoLocal } from "@/lib/kanban/local-echo";
import { useRealtimeChannel } from "@/hooks/realtime/useRealtimeChannel";
import { useRefetchDeSeguranca } from "@/hooks/realtime/useRefetchDeSeguranca";
import { apiClient } from "@/lib/api/client";
import { CARDS_POR_ETAPA, paramsDoPedido, type PedidoDoQuadro } from "@/lib/kanban/funil-por-etapa";
import type { BoardData } from "@/lib/kanban/types";

/**
 * Fetch board via API route (NOT direct supabase-js).
 *
 * Why: the auth cookie `sb-deskcomm-auth` is httpOnly so the browser Supabase
 * client cannot read it — auth.uid() ends up null, RLS hides the pipeline,
 * and PostgREST returns PGRST116. Routing through /api/v1/pipelines/[id]/board
 * uses the server-side cookie reader, identical to every other authed query.
 */
async function fetchBoard(pipelineId: string, pedido: PedidoDoQuadro | null): Promise<BoardData> {
  const res = await apiClient.get<{ data: BoardData }>(
    `/api/v1/pipelines/${pipelineId}/board${paramsDoPedido(pedido)}`,
  );
  // apiClient unwraps { data, meta } envelope already in some helpers;
  // ours returns the parsed JSON literally. Handle both shapes safely.
  if (res && typeof res === "object" && "data" in res) {
    return (res as { data: BoardData }).data;
  }
  return res as unknown as BoardData;
}

/**
 * Quanto tempo o card fica marcado como "acabou de chegar".
 *
 * NÃO é para bater com `--duration-slow` (320ms) do CSS, e a diferença é
 * DELIBERADA: com movimento normal a animação dura os 320ms e o resto da
 * janela é invisível; com `prefers-reduced-motion` o fundo estático fica os
 * 1200ms inteiros, que é o que torna a alternativa perceptível — 320ms de
 * fundo estático ninguém vê. Alinhar os dois números "para consertar a
 * divergência" apaga a pista de acessibilidade.
 */
const PULSE_MS = 1_200;

/** O id do lead dentro do payload do postgres_changes (new, ou old no delete). */
function idDoEvento(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as { new?: { id?: unknown }; old?: { id?: unknown } };
  const id = p.new?.id ?? p.old?.id;
  return typeof id === "string" ? id : null;
}

/**
 * A CHAVE DE CACHE DO QUADRO — uma só, e exportada.
 *
 * `useMotivosDePerdaDoFunil` lê o quadro pela cache em vez de buscar de novo. Com
 * a chave escrita como literal nos dois lados, mudar a daqui faria aquele hook
 * devolver `[]` em silêncio — a janela de perder voltaria ao padrão do produto,
 * que é exatamente o defeito da #918, e os testes continuariam verdes porque
 * cada um escreve a sua própria literal.
 */
export function chaveDoQuadro(pipelineId: string | null) {
  return ["board", pipelineId] as const;
}

/** O "ver mais" de alguma etapa pede card que ainda não veio? */
function faltaCard(board: BoardData | undefined, pedido: PedidoDoQuadro): boolean {
  if (!board?.recorte || board.recorte.completo) return false;
  return Object.entries(pedido.limites).some(([etapa, limite]) => {
    if (limite <= CARDS_POR_ETAPA) return false;
    const total = board.recorte?.etapas[etapa]?.total ?? 0;
    const naTela = board.leads.filter((l) => l.stage_id === etapa).length;
    return naTela < Math.min(limite, total);
  });
}

/**
 * `pedido` (PC-096) é o recorte por etapa: `null` = o quadro de sempre.
 *
 * A CHAVE DE CACHE CONTINUA UMA SÓ, com ou sem recorte. O arrasto, a edição e a
 * janela de perder escrevem e leem `chaveDoQuadro(pipelineId)`; uma chave por
 * recorte faria cada um deles mexer num quadro que não é o da tela. O que muda é
 * o que a releitura PEDE — e ela lê o pedido de uma ref, porque quem dispara a
 * releitura (Realtime, mutações, a rede de segurança) não conhece o pedido.
 */
export function useBoard(pipelineId: string | null, pedido: PedidoDoQuadro | null = null) {
  const qc = useQueryClient();
  const queryKey = chaveDoQuadro(pipelineId);
  const pedidoRef = useRef(pedido);

  /**
   * Cards que acabaram de mudar POR EVENTO REMOTO — o pulso da Wave 3.
   *
   * Só entra aqui o que veio de fora: a própria ação já tem feedback (o card se
   * move sob o cursor) e pulsar nela seria ruído com cara de novidade. Cada id
   * sai sozinho depois de PULSE_MS: o pulso acontece UMA vez e cessa, em vez de
   * virar destaque persistente.
   */
  const [pulses, setPulses] = useState<Map<string, number>>(new Map());
  const timers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const query = useQuery({
    queryKey,
    queryFn: () => fetchBoard(pipelineId as string, pedidoRef.current),
    enabled: !!pipelineId,
  });

  useEffect(() => {
    pedidoRef.current = pedido;
    if (!pipelineId || !pedido) return;
    const chave = chaveDoQuadro(pipelineId);
    if (faltaCard(qc.getQueryData<BoardData>(chave), pedido)) {
      void qc.invalidateQueries({ queryKey: chave });
    }
  }, [qc, pipelineId, pedido]);

  // Olha para o DADO, e não só para o pedido: o filtro pode ser ligado com a
  // primeira leitura ainda no ar, e ela volta com o recorte pequeno. Um booleano
  // na lista de dependências (e não o quadro) é o que impede releitura em laço:
  // o que não se resolve (card de outro funil no link) relê uma vez e para.
  const naTela = query.data;
  const faltaOInteiro = pedido?.inteiro === true && naTela?.recorte?.completo === false;
  // O quadro GUARDADO vale 30 s (`lib/query/client.ts`), e quem volta ao funil
  // nesse meio-tempo recebe o de antes: sem o card do link que acabou de clicar,
  // ou do modo antigo da chave que acabou de mudar. Nos dois casos ele é relido.
  const faltaIncluido =
    naTela?.recorte?.completo === false &&
    (pedido?.incluir ?? []).some((id) => !naTela.leads.some((l) => l.id === id));
  const outroModo = naTela !== undefined && (naTela.recorte !== undefined) !== (pedido !== null);
  useEffect(() => {
    if (!pipelineId || !(faltaOInteiro || faltaIncluido || outroModo)) return;
    void qc.invalidateQueries({ queryKey: chaveDoQuadro(pipelineId) });
  }, [qc, pipelineId, faltaOInteiro, faltaIncluido, outroModo]);

  const onChange = useCallback(
    (payload: unknown) => {
      // Conservative: invalidate the board on any change. Optimistic patches
      // arrive faster via useMoveCard's onMutate; this just reconciles
      // cross-user changes within ~250ms.
      qc.invalidateQueries({ queryKey });

      const leadId = idDoEvento(payload);
      // Janela, não marca gasta por evento: uma ação minha chega aqui em DUAS
      // parcelas (o movimento e o carimbo de `last_activity_at` da atividade).
      if (!leadId || ehEcoLocal(leadId)) return;

      // CONTADOR, não booleano. Com um Set, o segundo evento remoto no mesmo
      // card dentro da janela não mudava nada: o id já estava lá, a classe
      // nunca saía do elemento e a animação CSS não reinicia sem a classe
      // sair — pior, o timeout do primeiro evento apagava tudo no meio do
      // segundo. Chegava coisa de fora e a tela não dizia nada, que é o pecado
      // que esta peça existe para matar.
      setPulses((atual) => {
        const proximo = new Map(atual);
        proximo.set(leadId, (proximo.get(leadId) ?? 0) + 1);
        return proximo;
      });

      // Cada evento reinicia a contagem: a janela é do ÚLTIMO evento.
      const anterior = timers.current.get(leadId);
      if (anterior) clearTimeout(anterior);
      timers.current.set(
        leadId,
        setTimeout(() => {
          timers.current.delete(leadId);
          setPulses((atual) => {
            if (!atual.has(leadId)) return atual;
            const proximo = new Map(atual);
            proximo.delete(leadId);
            return proximo;
          });
        }, PULSE_MS),
      );
    },
    [qc, queryKey],
  );

  // O STATUS DO CANAL NÃO PODE SER DESCARTADO. `useRealtimeChannel` calcula
  // SUBSCRIBED / CHANNEL_ERROR / TIMED_OUT / CLOSED e, sem atribuir o retorno,
  // esse valor morria na linha seguinte — enquanto ele é o único que separa
  // DUAS FAMÍLIAS INTEIRAS de causa: "a assinatura morreu" e "nada aconteceu"
  // têm exatamente a mesma aparência na tela, que é silêncio.
  //
  // Assinatura que morre calada é peça sem sinal de vida: o "log morto" do
  // checklist do sistema vivo, na versão cara, porque a tela continua parecendo
  // certa enquanto o board já não escuta mais nada.
  const { status: realtimeStatus, ultimaEntrega } = useRealtimeChannel({
    name: pipelineId ? `kanban-${pipelineId}` : "kanban-disabled",
    postgresChanges: pipelineId
      ? {
          event: "*",
          schema: "public",
          table: "crm_leads",
          filter: `pipeline_id=eq.${pipelineId}`,
        }
      : undefined,
    onChange,
    enabled: !!pipelineId,
  });

  // Timers pendentes morrem com o componente — senão um setState chega depois
  // do unmount e o React reclama (e o Map de timers vaza).
  useEffect(() => {
    const pendentes = timers.current;
    return () => {
      for (const t of pendentes.values()) clearTimeout(t);
      pendentes.clear();
    };
  }, []);

  // A REDE DE SEGURANÇA. Sem ela, um canal que para de entregar deixa o board
  // congelado num passado que parece presente — e nem voltar para a aba
  // conserta. A assinatura é a contagem de leads mais o maior `updated_at`: é
  // sensível a exatamente o que o canal deveria ter trazido (lead novo, lead
  // movido, lead editado) e barata de calcular a cada verificação.
  const seguranca = useRefetchDeSeguranca<BoardData>({
    queryKey,
    assinatura: (d) => {
      const leads = d?.leads ?? [];
      let maior = "";
      for (const l of leads) {
        const u = (l as { updated_at?: string }).updated_at ?? "";
        if (u > maior) maior = u;
      }
      return `${leads.length}:${maior}`;
    },
    ultimaEntrega,
    enabled: !!pipelineId,
  });

  return { ...query, pulses, realtimeStatus, seguranca };
}
