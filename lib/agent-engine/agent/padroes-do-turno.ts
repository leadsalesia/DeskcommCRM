/**
 * PC-073 — resposta por padrão no modelo menor, do lado do turno.
 *
 * Com a chave da empresa (`settings.padroes_no_modelo_menor`) ligada, antes da
 * resposta ao cliente o turno:
 *
 *   1. confere as regras que não precisam de IA (`motivoDeInelegibilidade`):
 *      padrão liberado, modelo menor escolhido no painel, sem mídia, mensagem
 *      curta, equipe fora da conversa;
 *   2. pergunta ao modelo econômico (ponto `leitura_do_padrao`) se a mensagem
 *      cai num padrão liberado — só um código exato vale; na dúvida, nenhum;
 *   3. sorteia a amostra (1 conversa a cada 15 fica inteira no modelo do agente);
 *   4. tenta responder pelo modelo do ponto `agent_turn_padrao`, com o MESMO
 *      prefixo do agente, o bloco do padrão na abertura e só as ferramentas do
 *      padrão. O envio é o `send_message` do agente, com a cadeia de travas
 *      inteira — a conferência de promessa roda igual, no modelo de sempre.
 *
 * Se o modelo menor pede a subida, chama ferramenta fora do padrão, tem o envio
 * recusado ou falha ANTES de qualquer mensagem sair, a vez volta ao modelo do
 * agente no mesmo turno. Se alguma mensagem já saiu, nunca há subida: o cliente
 * não recebe duas respostas.
 *
 * Chave desligada = nenhuma consulta a mais e nenhuma chamada de modelo a mais:
 * o turno é o de antes.
 */
import type pg from 'pg';
import { z } from 'zod';

import { configPadroesNoModeloMenor } from '@/lib/ai/padroes-de-resposta/config';
import {
  blocoDoPadrao,
  desfechoDaTentativa,
  lerRespostaDaLeitura,
  motivoDeInelegibilidade,
  nomesDasFerramentasDoPadrao,
  passadaDoPadraoEncerra,
  promptDaLeitura,
  estaNaAmostra,
  type DesfechoDaTentativa,
  type ExemploDoPadrao,
  type MotivoDeInelegibilidade,
  type PadraoDoTurno,
} from '@/lib/ai/padroes-de-resposta/decisao';
import {
  FERRAMENTA_DE_RESPOSTA,
  FERRAMENTA_DE_SUBIDA,
  MAX_PASSADAS_DO_PADRAO,
  PONTO_RESPOSTA_POR_PADRAO,
  TETO_DE_LIBERADOS,
} from '@/lib/ai/padroes-de-resposta/vocabulario';

import type { Logger } from '../obs/logger';
import type { ProviderRegistry } from '../edge/llm/providers';
import {
  runModelCall,
  tool,
  type LlmEdgeConfig,
  type ModelMessage,
  type ToolSet,
} from '../edge/llm/run-model-call';
import { auxModelArgs, type AgenteParaAux } from './aux-model-args';

/** Quanto tempo uma mensagem da equipe na conversa tira o turno do padrão. */
const JANELA_DA_EQUIPE_HORAS = 24;

interface LinhaDoTurno {
  modelo_menor: boolean;
  id: string | null;
  codigo: string | null;
  nome: string | null;
  quando_vale: string | null;
  quando_nao_vale: string | null;
  exemplos: unknown;
  ferramentas: string[] | null;
  versao: number | null;
}

const exemplosSchema = z
  .array(z.object({ cliente: z.string().min(1), resposta: z.string().min(1) }))
  .min(1);

/** O que o turno leu da empresa para decidir. */
export interface PadroesDaEmpresa {
  modeloMenorEscolhido: boolean;
  padroes: PadraoDoTurno[];
}

/**
 * Os padrões LIBERADOS que valem para o agente (os dele e os de todos) e se há
 * escolha ligada para `agent_turn_padrao` no painel — uma consulta só.
 * Padrão com exemplos ilegíveis fica de fora (nunca vai ao prompt torto).
 */
export async function carregarPadroesDaEmpresa(
  db: pg.Pool,
  tenantId: string,
  agentId: string | null,
): Promise<PadroesDaEmpresa> {
  const { rows } = await db.query<LinhaDoTurno>(
    `select exists (
              select 1 from ai_purpose_bindings b
               where b.organization_id = o.id and b.purpose = $3 and b.is_enabled
            ) as modelo_menor,
            p.id, p.codigo, p.nome, p.quando_vale, p.quando_nao_vale, p.exemplos, p.ferramentas, p.versao
       from organizations o
       left join ai_padroes_de_resposta p
         on p.organization_id = o.id
        and p.estado = 'liberado'
        and (p.agent_id is null or p.agent_id = $2)
      where o.id = $1
      order by p.codigo asc nulls last
      limit $4`,
    [tenantId, agentId, PONTO_RESPOSTA_POR_PADRAO, TETO_DE_LIBERADOS],
  );
  const padroes: PadraoDoTurno[] = [];
  for (const r of rows) {
    if (r.id === null || r.codigo === null) continue;
    const exemplos = exemplosSchema.safeParse(r.exemplos);
    if (!exemplos.success) continue;
    padroes.push({
      id: r.id,
      codigo: r.codigo,
      nome: r.nome ?? r.codigo,
      quando_vale: r.quando_vale ?? '',
      quando_nao_vale: r.quando_nao_vale ?? '',
      exemplos: exemplos.data as ExemploDoPadrao[],
      ferramentas: r.ferramentas ?? [],
      versao: r.versao ?? 1,
    });
  }
  return { modeloMenorEscolhido: rows[0]?.modelo_menor === true, padroes };
}

/** Alguém da equipe (pelo CRM ou pelo celular) falou nesta conversa nas últimas 24 h? */
export async function equipeFalouNaConversa(db: pg.Pool, tenantId: string, conversationId: string): Promise<boolean> {
  const { rows } = await db.query<{ falou: boolean }>(
    `select exists (
       select 1 from messages
        where organization_id = $1
          and conversation_id = $2
          and direction = 'outbound'
          and sent_via in ('user', 'external_device')
          and created_at > now() - make_interval(hours => $3)
     ) as falou`,
    [tenantId, conversationId, JANELA_DA_EQUIPE_HORAS],
  );
  return rows[0]?.falou === true;
}

interface DepsDoPadrao {
  registry?: ProviderRegistry;
  log: Logger;
}

/**
 * A leitura da situação: um código liberado, ou `null`. Falha da leitura =
 * `null` (o modelo do agente responde, como antes) — nunca derruba o turno.
 */
export async function lerSituacaoDoPadrao(
  db: pg.Pool,
  llmCfg: LlmEdgeConfig,
  deps: DepsDoPadrao,
  a: {
    tenantId: string;
    leadId: string | null;
    jobId: string | null;
    agentId: string | null;
    agente: AgenteParaAux | null;
    padroes: readonly PadraoDoTurno[];
    ultimaDaIa: string | null;
    textoDoCliente: string;
  },
): Promise<PadraoDoTurno | null> {
  const { system, user } = promptDaLeitura(a.padroes, a.ultimaDaIa, a.textoDoCliente);
  try {
    const chamada = await runModelCall(
      db,
      llmCfg,
      {
        tenantId: a.tenantId,
        leadId: a.leadId,
        jobId: a.jobId,
        agentId: a.agentId,
        purpose: 'leitura_do_padrao',
        system,
        messages: [{ role: 'user', content: user }],
        reasoning: 'none',
        maxOutputTokens: 16,
        ...auxModelArgs(undefined, a.agente),
      },
      { ...(deps.registry ? { registry: deps.registry } : {}), log: deps.log },
    );
    return lerRespostaDaLeitura(chamada.result.text ?? '', a.padroes);
  } catch (err) {
    deps.log.warn('padrão: a leitura da situação falhou — o modelo do agente responde', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
    return null;
  }
}

/** Acrescenta o bloco do padrão ao fim da abertura (sufixo volátil, por lead). */
export function aberturaComOPadrao(abertura: readonly ModelMessage[], bloco: string): ModelMessage[] {
  const msgs = [...abertura];
  const ultima = msgs[msgs.length - 1];
  if (ultima?.role === 'user') {
    msgs[msgs.length - 1] =
      typeof ultima.content === 'string'
        ? { role: 'user', content: `${ultima.content}\n\n${bloco}` }
        : { role: 'user', content: [...ultima.content, { type: 'text', text: bloco }] };
  } else {
    msgs.push({ role: 'user', content: bloco });
  }
  return msgs;
}

/** Espera os irmãos da mesma passada começarem (as ferramentas de uma passada rodam juntas). */
const proximaVolta = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export type ResultadoDoTurno = Awaited<ReturnType<typeof runModelCall>>;

/**
 * A tentativa pelo modelo menor. Devolve o desfecho e, quando ele respondeu, o
 * resultado da chamada (o turno segue com ele, como seguiria com o do agente).
 *
 * O `send_message` é o DO AGENTE (mesma cadeia de travas), embrulhado para:
 *  - não enviar nada depois de o modelo pedir a subida na mesma passada;
 *  - contar os envios ACEITOS — é a contagem real, e não a leitura das
 *    passadas, que decide se ainda dá para subir sem o cliente receber duas
 *    respostas.
 */
export async function tentarPeloPadrao(
  db: pg.Pool,
  llmCfg: LlmEdgeConfig,
  deps: DepsDoPadrao,
  a: {
    tenantId: string;
    leadId: string | null;
    jobId: string | null;
    agentId: string | null;
    padrao: PadraoDoTurno;
    system: string;
    abertura: readonly ModelMessage[];
    ferramentasDoAgente: ToolSet;
  },
): Promise<{ desfecho: DesfechoDaTentativa; turn: ResultadoDoTurno | null }> {
  const envio = a.ferramentasDoAgente[FERRAMENTA_DE_RESPOSTA];
  if (envio?.execute === undefined) {
    return { desfecho: { tipo: 'subiu', motivo: 'nao_respondeu' }, turn: null };
  }
  const executarEnvio = envio.execute;
  const nomes = nomesDasFerramentasDoPadrao(a.padrao, new Set(Object.keys(a.ferramentasDoAgente)));
  const permitidas = new Set(nomes);

  let subidaPedida = false;
  let enviosAceitos = 0;
  const conjunto: ToolSet = {};
  conjunto[FERRAMENTA_DE_RESPOSTA] = {
    ...envio,
    execute: async (entrada: unknown, opcoes: Parameters<typeof executarEnvio>[1]) => {
      await proximaVolta();
      if (subidaPedida) {
        return {
          ok: false,
          error: 'Mensagem não enviada: você devolveu esta conversa ao modelo principal.',
        };
      }
      const saida: unknown = await executarEnvio(entrada as never, opcoes);
      if (saida !== null && typeof saida === 'object' && (saida as { ok?: unknown }).ok === true) {
        enviosAceitos += 1;
      }
      return saida;
    },
  } as ToolSet[string];
  for (const nome of nomes) {
    if (nome === FERRAMENTA_DE_RESPOSTA || nome === FERRAMENTA_DE_SUBIDA) continue;
    const ferramenta = a.ferramentasDoAgente[nome];
    if (ferramenta !== undefined) conjunto[nome] = ferramenta;
  }
  conjunto[FERRAMENTA_DE_SUBIDA] = tool({
    description:
      'Devolve esta conversa ao modelo principal. Chame SOZINHA, sem enviar mensagem, quando a mensagem do cliente não for exatamente a situação descrita, ou quando ela pedir qualquer coisa além de responder.',
    inputSchema: z.object({ motivo: z.string().max(160).optional() }),
    execute: async () => {
      subidaPedida = true;
      return { ok: true, devolvido: true };
    },
  });

  const situacao = `padrao:${a.padrao.codigo}`;
  let turn: ResultadoDoTurno;
  try {
    turn = await runModelCall(
      db,
      llmCfg,
      {
        tenantId: a.tenantId,
        leadId: a.leadId,
        jobId: a.jobId,
        agentId: a.agentId,
        purpose: 'agent_turn_padrao',
        situacaoDoPadrao: situacao,
        system: a.system,
        messages: aberturaComOPadrao(a.abertura, blocoDoPadrao(a.padrao)),
        tools: conjunto,
        maxSteps: MAX_PASSADAS_DO_PADRAO,
        pararQuando: ({ steps }) => passadaDoPadraoEncerra(steps[steps.length - 1], permitidas),
      },
      { ...(deps.registry ? { registry: deps.registry } : {}), log: deps.log },
    );
  } catch (err) {
    // Mensagem já saiu: subir agora seria a segunda resposta. A falha segue o
    // caminho de qualquer falha do turno depois de enviar.
    if (enviosAceitos > 0) throw err;
    deps.log.warn('padrão: o modelo menor falhou antes de responder — o modelo do agente responde', {
      padrao: a.padrao.codigo,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
    return { desfecho: desfechoDaTentativa(0, [], permitidas, true), turn: null };
  }

  const desfecho = desfechoDaTentativa(enviosAceitos, turn.result.steps, permitidas, false);
  if (desfecho.tipo === 'respondeu' && desfecho.subidaTardia) {
    deps.log.warn('padrão: subida pedida depois de a resposta sair — ficou a resposta do modelo menor', {
      padrao: a.padrao.codigo,
    });
  }
  return { desfecho, turn: desfecho.tipo === 'respondeu' ? turn : null };
}

/** O que o turno decide antes da resposta, e por quê (vai para o log). */
export type CaminhoDoTurno =
  | { tipo: 'sem_padrao'; motivo: MotivoDeInelegibilidade | 'leitura_sem_padrao'; situacao: string | null }
  | { tipo: 'amostra'; padrao: PadraoDoTurno; situacao: string }
  | { tipo: 'padrao'; padrao: PadraoDoTurno };

/**
 * Decide o caminho do turno. Faz as consultas e a leitura só quando a chave
 * está ligada — chave desligada devolve na hora, sem banco e sem modelo.
 */
export async function caminhoDoTurno(
  db: pg.Pool,
  llmCfg: LlmEdgeConfig,
  deps: DepsDoPadrao,
  a: {
    settingsDaOrg: unknown;
    tenantId: string;
    leadId: string | null;
    jobId: string | null;
    agentId: string | null;
    agente: AgenteParaAux | null;
    conversationId: string;
    ehTeste: boolean;
    textoDoCliente: string | null;
    temMidia: boolean;
    ultimaDaIa: string | null;
  },
): Promise<CaminhoDoTurno> {
  const chaveLigada = configPadroesNoModeloMenor(a.settingsDaOrg).ligado;
  if (!chaveLigada) return { tipo: 'sem_padrao', motivo: 'chave_desligada', situacao: null };

  let empresa: PadroesDaEmpresa;
  let equipe = false;
  try {
    empresa = await carregarPadroesDaEmpresa(db, a.tenantId, a.agentId);
    if (empresa.padroes.length > 0 && !a.ehTeste) {
      equipe = await equipeFalouNaConversa(db, a.tenantId, a.conversationId);
    }
  } catch (err) {
    deps.log.warn('padrão: padrões não lidos — o modelo do agente responde', {
      error: (err instanceof Error ? err.message : String(err)).slice(0, 120),
    });
    return { tipo: 'sem_padrao', motivo: 'sem_padrao_liberado', situacao: null };
  }

  const motivo = motivoDeInelegibilidade({
    chaveLigada,
    padroesLiberados: empresa.padroes.length,
    modeloMenorEscolhido: empresa.modeloMenorEscolhido,
    ehTeste: a.ehTeste,
    textoDoCliente: a.textoDoCliente,
    temMidia: a.temMidia,
    equipeNaConversa: equipe,
  });
  if (motivo !== null) return { tipo: 'sem_padrao', motivo, situacao: null };

  const padrao = await lerSituacaoDoPadrao(db, llmCfg, deps, {
    tenantId: a.tenantId,
    leadId: a.leadId,
    jobId: a.jobId,
    agentId: a.agentId,
    agente: a.agente,
    padroes: empresa.padroes,
    ultimaDaIa: a.ultimaDaIa,
    textoDoCliente: (a.textoDoCliente ?? '').trim(),
  });
  if (padrao === null) return { tipo: 'sem_padrao', motivo: 'leitura_sem_padrao', situacao: 'fora_do_padrao' };
  if (a.leadId !== null && estaNaAmostra(a.leadId)) {
    return { tipo: 'amostra', padrao, situacao: `amostra:${padrao.codigo}` };
  }
  return { tipo: 'padrao', padrao };
}
