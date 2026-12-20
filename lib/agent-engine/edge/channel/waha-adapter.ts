/**
 * Adapter WAHA-via-CRM (F2-25) — o ÚNICO ChannelAdapter da v1. ENVOLVE (não
 * reescreve) o sink idempotente F2-06 (send-message.ts) e o espelho de saúde do
 * watchdog F2-14 (session-watchdog.ts). É o único ponto do daemon que fala com a
 * borda concreta do canal; o runtime/guardrails só enxergam a interface
 * ChannelAdapter (gate: scripts/lint-channel-adapter.ts).
 *
 * A migração para a WhatsApp Cloud API cria um novo adapter aqui e troca o
 * registro — o runtime não muda (prova: daemon/test/channel-adapter.test.ts). O
 * mapa método-a-método e os pré-requisitos estão em
 * docs/architecture/channel-adapter.md.
 */
import type pg from 'pg';

import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelCost,
  ChannelSendInput,
  ChannelSendResult,
  ChannelSessionHealth,
} from '../../channel-adapter';

import { AgendaDeferredError } from '@/lib/agenda/protecao-followup';
import { StaleServiceBoundaryError } from '@/lib/atendimento/fronteira';
import { sinalizarDigitando } from '@/lib/messaging/presenca';
import { logger } from '@/lib/logger';
import { JOBS_COM_AUDIO_PRONTO, audioAntesDaBolha, type AudioDaBolha } from '@/lib/voz/no-turno';

import { CrmTransportError, type CrmEdgeConfig } from '../crm/mcp-client';
import { sendTurnMessage, SendToolError } from '../crm/send-message';
import { SESSION_HEALTHY_STATUS } from '../crm/session-watchdog';

/** id do canal da v1 — o único adapter (WAHA através do sink do CRM). */
export const WAHA_VIA_CRM_CHANNEL = 'waha_via_crm';

export class WahaChannelAdapter implements ChannelAdapter {
  readonly channel = WAHA_VIA_CRM_CHANNEL;
  // Campos declarados + atribuídos no corpo (não parameter properties): o daemon
  // roda em `node --experimental-strip-types` (strip-only), que não transforma.
  private readonly db: pg.Pool;
  private readonly crmCfg: CrmEdgeConfig;

  constructor(db: pg.Pool, crmCfg: CrmEdgeConfig) {
    this.db = db;
    this.crmCfg = crmCfg;
  }

  async send(input: ChannelSendInput): Promise<ChannelSendResult> {
    const audio = await this.audioPronto(input);
    if (audio?.soAudio) {
      // PC-090: a própria bolha vira a nota de voz (mesmo seq, mesmo corpo). O
      // corpo fica só no CRM; o lead recebe só o áudio.
      const comoAudio = await this.enviar({
        ...input,
        template: undefined,
        media: { storagePath: audio.storagePath, mime: audio.mime, type: 'audio', legendaSoNoCrm: true },
      });
      if (comoAudio.kind !== 'failed') return comoAudio;
      // Falha do áudio = a mesma bolha em texto: o ledger gira a chave da
      // tentativa que falhou e manda o texto com a mesma identidade (job, seq).
      logger.warn('audio-pronto: a nota de voz falhou no lugar do texto; segue o texto');
    } else if (audio) {
      await this.audioAntes(input, audio);
    }
    return this.enviar(input);
  }

  private async enviar(input: Parameters<typeof sendTurnMessage>[2]): Promise<ChannelSendResult> {
    try {
      const outcome = await sendTurnMessage(this.db, this.crmCfg, input);
      switch (outcome.kind) {
        case 'sent':
          return { kind: 'sent', idempotencyKey: outcome.idempotencyKey, messageId: outcome.crmMessageId };
        case 'already_sent':
          return { kind: 'already_sent', idempotencyKey: outcome.idempotencyKey, messageId: outcome.crmMessageId };
        case 'queued':
          return { kind: 'queued', idempotencyKey: outcome.idempotencyKey, messageId: outcome.crmMessageId };
        case 'blocked':
          return { kind: 'blocked', idempotencyKey: outcome.idempotencyKey };
        case 'failed':
          return { kind: 'failed', idempotencyKey: outcome.idempotencyKey, messageId: outcome.crmMessageId };
      }
    } catch (err) {
      // Transporte/tool do CRM é transiente por contrato do sink (o ledger fica
      // 'requested' e o replay com a MESMA key dedupa — F2-06) → vira
      // 'unavailable', nunca exceção pro runtime. O reason não carrega PII (é só
      // o nome da classe de erro). Erro de PROGRAMAÇÃO propaga (bug, não retry).
      if (err instanceof CrmTransportError || err instanceof SendToolError) {
        return { kind: 'unavailable', reason: err.name };
      }
      throw err;
    }
  }

  /**
   * PC-084 — a fala gravada cujo texto é o desta bolha, ou `null`. Chave da
   * organização desligada (o padrão), fala não encontrada, job que não é de
   * atendimento ou qualquer falha = `null`: sai só o texto.
   */
  private async audioPronto(input: ChannelSendInput): Promise<AudioDaBolha | null> {
    try {
      const audio = await audioAntesDaBolha(this.crmCfg.supabase, input);
      if (!audio) return null;
      // Só no turno de atendimento: follow-up, resposta aprovada e entrega de
      // reunião têm regras próprias de corpo e de horário, e saem só em texto.
      const { rows } = await this.db.query<{ kind: string }>(
        'select kind from job_queue where id = $1 and organization_id = $2',
        [input.jobId, input.tenantId],
      );
      return JOBS_COM_AUDIO_PRONTO.includes(rows[0]?.kind ?? '') ? audio : null;
    } catch (err) {
      logger.warn('audio-pronto: a fala não foi preparada, segue só o texto', {
        erro: err instanceof Error ? err.name : 'desconhecido',
      });
      return null;
    }
  }

  /**
   * PC-084 — a nota de voz antes da bolha (chave `so_audio` desligada). Falha
   * do áudio nunca segura a bolha: o texto sai de qualquer jeito.
   */
  private async audioAntes(input: ChannelSendInput, audio: AudioDaBolha): Promise<void> {
    try {
      await sendTurnMessage(this.db, this.crmCfg, {
        ...input,
        seq: audio.seq,
        body: "",
        template: undefined,
        media: { storagePath: audio.storagePath, mime: audio.mime, type: "audio" },
      });
      // O ritmo de uma pessoa: a nota de voz e o texto não saem colados.
      await new Promise((r) => setTimeout(r, 1200 + Math.floor(Math.random() * 800)));
    } catch (err) {
      if (err instanceof AgendaDeferredError || err instanceof StaleServiceBoundaryError) throw err;
      // O texto segue; o erro fica no log do worker sem corpo de mensagem.
      logger.warn('audio-pronto: o áudio não saiu, segue só o texto', {
        erro: err instanceof Error ? err.name : 'desconhecido',
      });
    }
  }

  /**
   * "digitando…" antes da 1ª bolha do turno.
   *
   * Mesma disciplina do `send`: o message-plane NÃO fala com o transporte
   * direto (regra dura nº 4) — quem resolve sessão e endereço é a borda do CRM,
   * pelas mesmas funções que o envio usa. Duas maneiras de descobrir por qual
   * número falar divergiriam, e o sintoma seria o indicador numa conversa e a
   * mensagem noutra.
   *
   * Sem `try/catch` aqui de propósito: o ponto único de falha-macio é
   * `esperarComoHumano`, que engole e loga. Engolir nos dois lugares esconderia
   * o erro do log que o vigia.
   */
  async signalTyping(input: { tenantId: string; conversationId: string }): Promise<void> {
    await sinalizarDigitando(this.crmCfg.supabase, {
      organizationId: input.tenantId,
      conversationId: input.conversationId,
    });
  }

  async sessionHealth(channelSessionId: string): Promise<ChannelSessionHealth> {
    // Regra dura nº 4: message-plane NUNCA fala com WAHA — lê o espelho durável
    // que o watchdog (F2-14) mantém a partir do CRM. channel_session_id é um UUID
    // do CRM, globalmente único; sem linha no espelho = ainda não observada.
    const { rows } = await this.db.query<{ status: string; changed_at: string | null }>(
      `select status, status_changed_at::text as changed_at
       from channel_session_health where channel_session_id = $1`,
      [channelSessionId],
    );
    const row = rows[0];
    if (row === undefined) {
      return { healthy: false, status: 'unknown', since: null };
    }
    return {
      healthy: row.status === SESSION_HEALTHY_STATUS,
      status: row.status,
      since: row.changed_at ? new Date(row.changed_at).getTime() : null,
    };
  }

  capabilities(): ChannelCapabilities {
    // WAHA entrega texto livre a qualquer hora — sem janela de serviço nem
    // aprovação de template (contraste com a Cloud API, ver doc).
    return { freeformAnytime: true, serviceWindowHours: null };
  }

  costPerMessage(): ChannelCost {
    // WAHA = custo flat de infra (0 por mensagem). A Cloud API cobra per-message
    // a partir de out/2026 — quando esse adapter existir, o preço é knob de config.
    return { perMessageUsdCents: 0, model: 'flat' };
  }
}
