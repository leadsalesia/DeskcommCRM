/**
 * PC-084 — o áudio pronto no turno da IA.
 *
 * Antes de cada bolha de TEXTO livre (sem modelo da Meta, sem mídia), procura
 * uma fala gravada com o mesmo texto. Achou, e a chave da organização está
 * ligada: a nota de voz sai antes, e o texto sai depois, como sempre (quem não
 * pode ouvir naquela hora lê).
 *
 * O áudio passa pelo MESMO envio da bolha (`sendTurnMessage`), com o ledger de
 * intenção única: `seq` próprio (`SEQ_BASE_DO_AUDIO + seq da bolha`), então o
 * turno refeito não manda o áudio duas vezes. A faixa fica acima de
 * `SEQ_DO_DIALOGO_DA_PLATAFORMA` (101) para a nova tentativa (PC-083) não
 * contar o áudio como bolha do modelo.
 *
 * Nunca derruba a bolha: qualquer falha do áudio = só o texto.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { falaParaATurno, prepararNaConversa } from "@/lib/voz/servidor";

export const SEQ_BASE_DO_AUDIO = 1000;

/**
 * Os jobs em que a fala gravada pode sair: o turno de atendimento. Follow-up,
 * resposta aprovada (que confere o corpo exato) e entrega de reunião saem só em
 * texto.
 */
export const JOBS_COM_AUDIO_PRONTO: readonly string[] = ["inbound_turn", "case_reply_turn"];

export interface BolhaDoTurno {
  tenantId: string;
  conversationId: string;
  seq: number;
  body: string;
  template?: unknown;
  media?: unknown;
}

export interface AudioDaBolha {
  seq: number;
  storagePath: string;
  mime: string;
}

/** Só texto livre do modelo vira áudio — nunca modelo da Meta nem mídia. */
export function bolhaPodeVirarAudio(b: BolhaDoTurno): boolean {
  return !b.template && !b.media && b.body.trim().length > 0 && b.seq >= 1 && b.seq < 100;
}

/** O áudio a mandar antes desta bolha, ou `null` (o comum: só o texto). */
export async function audioAntesDaBolha(
  admin: SupabaseClient,
  b: BolhaDoTurno,
): Promise<AudioDaBolha | null> {
  if (!bolhaPodeVirarAudio(b)) return null;
  const fala = await falaParaATurno(admin, b.tenantId, b.body);
  if (!fala) return null;
  const storagePath = await prepararNaConversa(admin, b.tenantId, b.conversationId, fala);
  return { seq: SEQ_BASE_DO_AUDIO + b.seq, storagePath, mime: fala.mime };
}
