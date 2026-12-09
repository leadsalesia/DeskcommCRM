"use client";
/**
 * PC-069 — ajustar a IA pela conversa, do lado da tela.
 *
 * Uma leitura (`GET /api/v1/ai/ajustes`) responde três coisas de uma vez: quem
 * lê pode ajustar, quais agentes a empresa tem e quais ajustes existem (os da
 * conversa aberta, ou todos sem o filtro).
 *
 * A leitura SÓ sai para quem pode vir a ajustar — administrador da instalação
 * ou da empresa. Atendente e gerente nunca ajustam, e pedir isso ao servidor a
 * cada conversa aberta por eles seria uma chamada a mais em toda a operação
 * para ouvir sempre "não". A resposta que vale continua sendo a do servidor: o
 * teste daqui só decide se vale a pena perguntar.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useActiveOrg, useUser } from "@/hooks/auth/AuthProvider";
import { apiClient } from "@/lib/api/client";
import type { EstadoDoAjuste } from "@/lib/ai/ajustes-pela-conversa/vocabulario";

export interface AjusteDaIA {
  id: string;
  agent_id: string | null;
  conversation_id: string | null;
  message_id: string | null;
  nao_faca: string | null;
  faca: string;
  estado: EstadoDoAjuste;
  incorporado_na_versao: number | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  autor_nome?: string | null;
}

export interface AjustesDaIAState {
  pode: boolean;
  agentes: Array<{ id: string; name: string }>;
  agente_da_conversa: string | null;
  itens: AjusteDaIA[];
}

const RAIZ = ["ai-ajustes"] as const;

/** Vale a pena perguntar ao servidor? Só administrador (da instalação ou da empresa). */
export function usePodeVirAAjustarAIA(): boolean {
  const user = useUser();
  const activeOrg = useActiveOrg();
  if (!activeOrg || user.support) return false;
  return user.is_platform_admin || activeOrg.role === "admin";
}

/**
 * `conversationId`: string = os ajustes daquela conversa; `null` = todos os da
 * empresa (a lista de IA › Memória); `undefined` = não buscar (nenhuma conversa aberta).
 */
export function useAjustesPelaConversa(conversationId: string | null | undefined) {
  const candidato = usePodeVirAAjustarAIA();
  return useQuery({
    queryKey: [...RAIZ, conversationId ?? "todos"],
    enabled: candidato && conversationId !== undefined,
    staleTime: 60_000,
    queryFn: () =>
      apiClient
        .get<{ data: AjustesDaIAState }>(
          conversationId ? `/api/v1/ai/ajustes?conversation_id=${conversationId}` : "/api/v1/ai/ajustes",
          // Leitura ambiente: abrir uma conversa não pode desviar a página.
          { semDesvioDeSuspensao: true },
        )
        .then((r) => r.data),
  });
}

export function useCriarAjusteDaIA() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { message_id: string; agent_id: string | null; nao_faca: string | null; faca: string }) =>
      apiClient.post<{ data: AjusteDaIA }>("/api/v1/ai/ajustes", input).then((r) => r.data),
    onSuccess: () => void qc.invalidateQueries({ queryKey: RAIZ }),
  });
}

export function useMudarEstadoDoAjusteDaIA() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; estado: EstadoDoAjuste }) =>
      apiClient.patch<{ data: AjusteDaIA }>(`/api/v1/ai/ajustes/${input.id}`, { estado: input.estado }).then((r) => r.data),
    onSuccess: () => void qc.invalidateQueries({ queryKey: RAIZ }),
  });
}
