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
import { bodyContainsDisclosure, loadDisclosureTemplate } from '../../guardrails/disclosure/template';
import { logger } from '@/lib/logger';
import { FUSO_PADRAO_DA_ABERTURA, bolhaPodeSerAbertura, fraseDaAbertura } from '@/lib/voz/abertura';
import { configAudioPronto } from '@/lib/voz/config';
import { JOBS_COM_AUDIO_PRONTO, audioAntesDaBolha } from '@/lib/voz/no-turno';
import { falaParaATurno, prepararNaConversa } from '@/lib/voz/servidor';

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
    let abertura: { frase: string; storagePath: string; mime: string } | null = null;
    try {
      abertura = await this.aberturaDaBolha(input);
    } catch (err) {
      // A decisão só lê (nada aqui envia). Se um dia passar a enviar, estas
      // duas não podem ser engolidas.
      if (err instanceof AgendaDeferredError || err instanceof StaleServiceBoundaryError) throw err;
      // Leitura que falhou ANTES de enviar: segue o caminho de sempre (texto).
      logger.warn('abertura-em-audio: não deu para decidir, segue o caminho de sempre', {
        erro: err instanceof Error ? err.name : 'desconhecido',
      });
    }
    if (abertura) {
      // Daqui em diante o áudio pode ter saído: erro NÃO cai no caminho do texto
      // (senão o áudio do PC-084 poderia sair de novo, no seq 1001).
      try {
        return await this.enviarAbertura(input, abertura);
      } catch (err) {
        if (err instanceof CrmTransportError || err instanceof SendToolError) {
          return { kind: 'unavailable', reason: err.name };
        }
        throw err;
      }
    }
    await this.audioProntoAntes(input);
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
   * PC-090 — decide se a bolha vira a abertura gravada. No primeiro contato de
   * um lead novo, a 1ª bolha sai SÓ como a nota
   * de voz da abertura gravada para a hora do dia, sem o texto (regra em
   * `lib/voz/abertura.ts`). Devolve `null` quando não se aplica — e então o
   * envio segue o caminho de sempre.
   *
   * O áudio vai com o MESMO `seq` da bolha: o ledger conta a bolha como
   * mandada, a nova tentativa (PC-083) não a repete e o replay do mesmo job
   * cai em `already_sent`. As mensagens que este job já mandou não contam como
   * "contato anterior" — senão o replay mandaria a abertura e depois o texto.
   */
  private async aberturaDaBolha(
    input: ChannelSendInput,
  ): Promise<{ frase: string; storagePath: string; mime: string } | null> {
    // O barato primeiro: a maioria das bolhas não é a 1ª de texto livre.
    if (input.seq !== 1 || input.template || input.media || !input.leadId) return null;
    const { rows: jobs } = await this.db.query<{ kind: string }>(
      'select kind from job_queue where id = $1 and organization_id = $2',
      [input.jobId, input.tenantId],
    );
    if (!bolhaPodeSerAbertura(input, jobs[0]?.kind ?? '')) return null;

    const { data: org } = await this.crmCfg.supabase
      .from('organizations')
      .select('settings, timezone')
      .eq('id', input.tenantId)
      .maybeSingle();
    const linha = org as { settings?: unknown; timezone?: string | null } | null;
    const frase = fraseDaAbertura(
      configAudioPronto(linha?.settings),
      new Date(),
      linha?.timezone || FUSO_PADRAO_DA_ABERTURA,
    );
    if (!frase) return null;

    // O aviso de IA (gate de disclosure): a 1ª mensagem é onde ele mora. Se a
    // organização tem o aviso e a frase gravada não o diz, a abertura não troca
    // a bolha — sai o texto do modelo, com o aviso, como hoje.
    const aviso = await loadDisclosureTemplate(this.db, input.tenantId);
    if (aviso && !bodyContainsDisclosure(frase, aviso.body)) return null;

    // Lead novo: nada do escritório para ele antes, fora o que este job já
    // mandou — nem mensagem, nem recibo de diálogo da plataforma (que só fica
    // no ledger, sem linha em messages).
    const { rows: antes } = await this.db.query<{ um: number }>(
      `select 1 as um where exists (
          select 1 from messages m
           where m.organization_id = $1 and m.contact_id = $2 and m.direction = 'outbound'
             and not exists (
               select 1 from send_ledger l
                where l.organization_id = m.organization_id and l.job_id = $3
                  and (l.crm_message_id = m.id or l.id = m.id)))
        or exists (
          select 1 from send_ledger l
           where l.organization_id = $1 and l.contact_id = $2 and l.job_id <> $3
             and l.status in ('accepted', 'queued'))`,
      [input.tenantId, input.leadId, input.jobId],
    );
    if (antes.length > 0) return null;

    const fala = await falaParaATurno(this.crmCfg.supabase, input.tenantId, frase);
    if (!fala) return null;
    const storagePath = await prepararNaConversa(this.crmCfg.supabase, input.tenantId, input.conversationId, fala);
    return { frase, storagePath, mime: fala.mime };
  }

  private async enviarAbertura(
    input: ChannelSendInput,
    abertura: { frase: string; storagePath: string; mime: string },
  ): Promise<ChannelSendResult> {
    // Rastro de que a bolha do modelo foi trocada (sem texto: só job e seq),
    // ANTES do envio: se o envio lançar, o rastro fica do mesmo jeito.
    logger.info('abertura-em-audio: 1ª bolha trocada pela abertura gravada', {
      job: input.jobId,
      seq: input.seq,
    });
    const outcome = await sendTurnMessage(this.db, this.crmCfg, {
      ...input,
      body: '',
      template: undefined,
      media: { storagePath: abertura.storagePath, mime: abertura.mime, type: 'audio' },
    });

    // O que foi dito fica como a transcrição do áudio: o histórico da IA lê o
    // texto exato (e não "[audio]"), e a equipe vê a frase no balão. Falhar aqui
    // não muda o que já foi enviado.
    if ((outcome.kind === 'sent' || outcome.kind === 'already_sent') && outcome.crmMessageId) {
      try {
        await this.db.query(
          `update messages set media_derived_text = $3, media_derived_status = 'ready'
            where id = $1 and organization_id = $2 and direction = 'outbound' and type = 'audio'
              and media_derived_text is null`,
          [outcome.crmMessageId, input.tenantId, abertura.frase],
        );
      } catch (err) {
        logger.warn('abertura-em-audio: a transcrição do áudio não foi gravada', {
          erro: err instanceof Error ? err.name : 'desconhecido',
        });
      }
    }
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
  }

  /**
   * PC-084 — a nota de voz gravada antes da bolha cujo texto é uma fala pronta.
   * Chave da organização desligada (o padrão) ou fala não encontrada = não faz
   * nada. Falha do áudio nunca segura a bolha: o texto sai de qualquer jeito.
   */
  private async audioProntoAntes(input: ChannelSendInput): Promise<void> {
    try {
      const audio = await audioAntesDaBolha(this.crmCfg.supabase, input);
      if (!audio) return;
      // Só no turno de atendimento: follow-up, resposta aprovada e entrega de
      // reunião têm regras próprias de corpo e de horário, e saem só em texto.
      const { rows } = await this.db.query<{ kind: string }>(
        'select kind from job_queue where id = $1 and organization_id = $2',
        [input.jobId, input.tenantId],
      );
      if (!JOBS_COM_AUDIO_PRONTO.includes(rows[0]?.kind ?? '')) return;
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
