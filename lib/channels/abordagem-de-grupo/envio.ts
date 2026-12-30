/**
 * O ENVIO DA ABORDAGEM (PC-076): uma rodada do cron `abordagem-de-grupo`.
 *
 * Por organização que tem configuração (ligada ou não):
 *   0. ARRUMAÇÃO, sempre (auditada, agregada, quando muda alguma linha):
 *      linha `enviando` interrompida há mais de `ENVIANDO_PRESO_MIN` vira
 *      `falhou` (sem reenvio); quem espera o próximo toque há mais de
 *      `IDADE_MAXIMA_NA_FILA_H` sai da fila (`expirou`); com a configuração
 *      desligada ou incompleta, a fila é descartada (`sem_configuracao`). Em
 *      todos os casos o telefone é apagado: o número de quem entrou num grupo
 *      não fica guardado sem uso.
 *   Pedido de reler votos antigos (`recuperar_votos_desde`, PC-124): uma porção
 *   por rodada, na organização ativa e pronta, a qualquer hora (só põe na fila;
 *   quem respeita o horário é o envio).
 * Depois, só para a organização ativa, ligada e com a configuração pronta:
 *   1. só dentro da janela dela (fuso da organização), com o espaço mínimo
 *      desde o último envio cumprido e sem outra rodada no meio de um envio —
 *      uma pessoa por rodada;
 *   2. a próxima linha cuja hora chegou é REIVINDICADA (`enviando`) antes de
 *      qualquer chamada: duas rodadas sobrepostas nunca mandam a mesma
 *      mensagem duas vezes (envio em dobro é pior que não envio);
 *   3. em todo toque, contato bloqueado (ou que pediu para parar) não recebe;
 *      antes do 1º, quem já é contato não recebe; antes dos seguintes, quem
 *      escreveu depois do 1º toque sai da sequência (`respondeu`);
 *   4. o toque sai pela conexão OFICIAL da plataforma de atendimento: o 1º
 *      cadastra o chat já executando o diálogo (`chat_add`), os outros
 *      executam o diálogo do toque no chat (`dialog_execute`). O diálogo é quem
 *      manda o modelo aprovado da Meta.
 *
 * Falha da plataforma é final para aquela pessoa (`falhou`, sem reenvio).
 * Conexão sem credencial devolve a linha à fila e pula a organização.
 * Nenhum telefone vai para log nem para a auditoria.
 */
import { randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import { openSharedContactConversation } from "@/lib/messaging/open-shared-contact-conversation";
import { sendMessageSchema } from "@/lib/schemas/messaging";

import { audit as auditReal } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { idsDeOrgsParadas } from "@/lib/organizacao/operante";

import { chamarApi, semDigitosLongos } from "../atendimento-externo/api";
import { resolverCredenciais } from "../atendimento-externo/credenciais";
import { CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO } from "../capabilities";
import { canalDesativado } from "../desativado";
import { encontrarContatoPorTelefoneComBloqueio, idsDoContatoEGemeos } from "../contato-por-telefone";

import { contatoParadoPodeSerChamado, lerChaveContatoParado } from "./contato-parado";
import { recuperarVotos, type PedidoDeReleitura } from "./recuperar";

import {
  configPronta,
  decidir,
  dentroDaJanela,
  depoisDoToque,
  ENVIANDO_PRESO_MIN,
  espacoCumprido,
  IDADE_MAXIMA_NA_FILA_H,
  lerConfig,
  passosDaSequencia,
  roteiroDaPessoa,
  type ConfigDaAbordagem,
  type MensagemDoCanalProprio,
} from "./regras";

/** Fuso de quem não declarou o seu — o mesmo padrão do resto do produto. */
const FUSO_PADRAO = "America/Sao_Paulo";
/** Organizações por rodada (o cron roda a cada minuto). */
const TETO_DE_ORGANIZACOES = 500;
/** O nome do chat novo na plataforma: o escritório renomeia quando quiser. */
const NOME_DO_CHAT_NOVO = "Contato do grupo";
const TABELA = "abordagens_de_grupo";
/** Tempo que uma rodada pode gastar relendo votos antigos, somadas as organizações. */
const ORCAMENTO_DA_RELEITURA_MS = 20_000;

export interface DepsDoEnvio {
  fetch?: typeof fetch;
  agora?: () => Date;
  audit?: typeof auditReal;
  /** Troca a leitura da credencial (testes); o padrão decifra a chave da conexão. */
  credenciais?: typeof resolverCredenciais;
  /** Troca o envio pelo número próprio (testes); o padrão abre a conversa e manda pela porta de saída. */
  enviarPeloCanal?: typeof enviarPeloCanalProprio;
  /** Troca a releitura dos votos antigos (testes). */
  recuperarVotos?: typeof recuperarVotos;
}

/**
 * O toque pelo NÚMERO PRÓPRIO da organização (modo `canal_proprio`, PC-092):
 * abre (ou reaproveita) a conversa com a pessoa nesse número e manda a
 * mensagem do toque — texto, ou modelo aprovado quando o número é oficial —
 * pela porta de saída de toda mensagem (`sendMessageHandler`), com as travas
 * dela: organização parada, modo de teste do canal, conversa com humano,
 * bloqueio. O ator é de automação, nunca uma pessoa.
 */
export async function enviarPeloCanalProprio(
  admin: SupabaseClient,
  p: { org: string; canalId: string; telefone: string; mensagem: MensagemDoCanalProprio; linhaId: string },
): Promise<void> {
  const { data: canal } = await admin
    .from("channel_sessions")
    .select("id, archived_at, metadata")
    .eq("organization_id", p.org)
    .eq("id", p.canalId)
    .maybeSingle();
  if (!canal || canal.archived_at || canalDesativado(canal.metadata)) throw new Error("O número escolhido para chamar não está disponível.");
  const aberta = await openSharedContactConversation(admin, p.org, { channel_session_id: p.canalId, phone_number: `+${p.telefone}` });
  const entrada = sendMessageSchema.parse(
    "texto" in p.mensagem
      ? { conversation_id: aberta.conversation_id, type: "text", body: p.mensagem.texto }
      : {
          conversation_id: aberta.conversation_id,
          type: "template",
          template_name: p.mensagem.modelo,
          template_language: p.mensagem.idioma,
          ...(p.mensagem.valores ? { template_values: p.mensagem.valores } : {}),
        },
  );
  const enviada = await sendMessageHandler(
    admin,
    { organization_id: p.org, actor: { type: "webhook_source", id: p.linhaId }, requestId: randomUUID() },
    entrada,
  );
  if (enviada.status === "failed") throw new Error("O envio pelo número próprio falhou.");
}

export interface ResumoDaRodada {
  organizacoes: number;
  enviados: number;
  falhas: number;
  parados: Record<string, number>;
  pulados: Record<string, number>;
  arrumados: Record<string, number>;
  /** Pessoas que entraram na fila por um voto antigo relido (PC-124). */
  recuperados: number;
}

interface LinhaDaAbordagem {
  id: string;
  estado: "pendente" | "em_sequencia";
  toques: number;
  telefone: string | null;
  group_chat_id: string;
  primeiro_toque_em: string | null;
  /** Chamada de novo por um voto novo (PC-124): recebe a sequência própria. */
  rechamada: boolean;
}

function somar(mapa: Record<string, number>, chave: string, n = 1): void {
  if (n > 0) mapa[chave] = (mapa[chave] ?? 0) + n;
}

/**
 * A arrumação da organização (passo 0). Todo update filtra a organização e o
 * estado de origem: nunca alcança linha de outra organização nem desfaz um
 * envio que acabou de terminar.
 */
async function arrumar(
  admin: SupabaseClient,
  org: string,
  agora: Date,
  descartarFila: boolean,
  resumo: ResumoDaRodada,
): Promise<Record<string, number>> {
  const daOrganizacao: Record<string, number> = {};
  const contar = (chave: string, n: number) => {
    somar(daOrganizacao, chave, n);
    somar(resumo.arrumados, chave, n);
  };
  const presoDesde = new Date(agora.getTime() - ENVIANDO_PRESO_MIN * 60_000).toISOString();
  const { data: presos } = await admin
    .from(TABELA)
    .update({
      estado: "falhou",
      telefone: null,
      proximo_toque_em: null,
      ultimo_erro: "interrompido no meio do envio; não reenviado",
    })
    .eq("organization_id", org)
    .eq("estado", "enviando")
    .lte("updated_at", presoDesde)
    .select("id");
  contar("interrompido", presos?.length ?? 0);

  if (descartarFila) {
    const { data: descartadas } = await admin
      .from(TABELA)
      .update({ estado: "descartada", motivo: "sem_configuracao", telefone: null, proximo_toque_em: null })
      .eq("organization_id", org)
      .in("estado", ["pendente", "em_sequencia"])
      .select("id");
    contar("sem_configuracao", descartadas?.length ?? 0);
    return daOrganizacao;
  }

  const limite = new Date(agora.getTime() - IDADE_MAXIMA_NA_FILA_H * 3_600_000).toISOString();
  const expirar = { estado: "descartada", motivo: "expirou", telefone: null, proximo_toque_em: null };
  // `proximo_toque_em` e não `created_at`: quem saiu e voltou ao grupo tem a
  // hora da VOLTA ali (a entrada a regrava), e não pode expirar pela 1ª entrada.
  const { data: velhas } = await admin
    .from(TABELA)
    .update(expirar)
    .eq("organization_id", org)
    .in("estado", ["pendente", "em_sequencia"])
    .lte("proximo_toque_em", limite)
    .select("id");
  contar("expirou", velhas?.length ?? 0);
  return daOrganizacao;
}

/** A pessoa escreveu para a organização depois do 1º toque? Considera o nono dígito. */
async function respondeuDesde(admin: SupabaseClient, org: string, contatoId: string, desde: string | null): Promise<boolean> {
  const ids = await idsDoContatoEGemeos(admin, org, contatoId);
  let q = admin
    .from("messages")
    .select("id")
    .eq("organization_id", org)
    .in("contact_id", ids)
    .eq("direction", "inbound")
    .limit(1);
  if (desde) q = q.gte("created_at", desde);
  const { data, error } = await q;
  // Leitura que falhou conta como "respondeu": na dúvida, não manda de novo.
  if (error) return true;
  return (data ?? []).length > 0;
}

async function devolverAFila(admin: SupabaseClient, org: string, linha: LinhaDaAbordagem): Promise<void> {
  await admin.from(TABELA).update({ estado: linha.estado }).eq("organization_id", org).eq("id", linha.id).eq("estado", "enviando");
}

/** A releitura vem depois dos envios da rodada, com tempo contado: falhou, tenta na próxima. */
async function relerVotos(
  admin: SupabaseClient,
  org: string,
  config: ConfigDaAbordagem,
  pedido: PedidoDeReleitura,
  agora: Date,
  parar: number,
  deps: DepsDoEnvio,
  resumo: ResumoDaRodada,
): Promise<void> {
  try {
    const r = await (deps.recuperarVotos ?? recuperarVotos)(admin, { org, config, pedido, agora, parar });
    resumo.recuperados += r.chamados;
    if (r.chamados > 0) {
      void (deps.audit ?? auditReal)({
        action: "grupo.votos_recuperados",
        organizationId: org,
        resourceType: TABELA,
        metadata: { lidos: r.lidos, chamados: r.chamados },
      });
    }
  } catch (err) {
    logger.warn("abordagem-de-grupo: a releitura dos votos falhou", {
      organization_id: org,
      error: err instanceof Error ? err.message : String(err),
    });
    somar(resumo.pulados, "releitura_falhou");
  }
}

/** Uma organização ligada e pronta: no máximo UM envio por rodada. */
async function rodadaDaOrganizacao(
  admin: SupabaseClient,
  org: string,
  fuso: string,
  configDaOrg: ConfigDaAbordagem,
  agora: Date,
  deps: DepsDoEnvio,
  resumo: ResumoDaRodada,
): Promise<void> {
  if (!dentroDaJanela(agora, fuso, configDaOrg)) return somar(resumo.pulados, "fora_da_janela");

  // Outra rodada no meio de um envio desta organização: espera. É o que segura
  // o espaço entre envios quando duas rodadas se sobrepõem.
  const { data: emEnvio } = await admin.from(TABELA).select("id").eq("organization_id", org).eq("estado", "enviando").limit(1);
  if ((emEnvio ?? []).length > 0) return somar(resumo.pulados, "outra_rodada");

  const { data: ultimo } = await admin
    .from(TABELA)
    .select("ultimo_toque_em")
    .eq("organization_id", org)
    .not("ultimo_toque_em", "is", null)
    .order("ultimo_toque_em", { ascending: false })
    .limit(1)
    .maybeSingle();
  const ultimoEnvio = ultimo?.ultimo_toque_em ? new Date(ultimo.ultimo_toque_em as string) : null;
  if (!espacoCumprido(agora, ultimoEnvio, configDaOrg.intervalo_envios_s)) return somar(resumo.pulados, "espacamento");

  const { data: candidata, error: erroFila } = await admin
    .from(TABELA)
    .select("id, estado, toques, telefone, group_chat_id, primeiro_toque_em, rechamada")
    .eq("organization_id", org)
    .in("estado", ["pendente", "em_sequencia"])
    .lte("proximo_toque_em", agora.toISOString())
    .order("proximo_toque_em", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (erroFila) return somar(resumo.pulados, "leitura_falhou");
  if (!candidata) return;
  const linha = candidata as LinhaDaAbordagem;
  const config = roteiroDaPessoa(configDaOrg, linha.rechamada === true);

  // Número próprio: no máximo `limite_diario` 1ºs toques em 24 horas (anti-banimento).
  if (config.modo === "canal_proprio" && linha.toques === 0) {
    const { count } = await admin
      .from(TABELA)
      .select("id", { count: "exact", head: true })
      .eq("organization_id", org)
      .gte("primeiro_toque_em", new Date(agora.getTime() - 86_400_000).toISOString());
    if ((count ?? 0) >= config.limite_diario) return somar(resumo.pulados, "limite_diario");
  }

  // A reivindicação: só quem trocar o estado desta linha segue.
  const { data: reivindicada, error: erroReivindicar } = await admin
    .from(TABELA)
    .update({ estado: "enviando" })
    .eq("organization_id", org)
    .eq("id", linha.id)
    .eq("estado", linha.estado)
    .select("id");
  // 23505 = o índice único de "um envio por organização": outra rodada chegou antes.
  if (erroReivindicar || !reivindicada || reivindicada.length === 0) return somar(resumo.pulados, "outra_rodada");

  let decisao;
  try {
    const contato = linha.telefone ? await encontrarContatoPorTelefoneComBloqueio(admin, org, `+${linha.telefone}`) : null;
    const respondeu = linha.toques > 0 && contato ? await respondeuDesde(admin, org, contato.id, linha.primeiro_toque_em) : false;
    // PC-093: com a chave da organização, quem já é contato, não é cliente e está
    // há 24 h sem conversa conta como "não é contato" no 1º toque.
    let jaEContato = contato !== null;
    // Na segunda chamada (PC-124) a escolha já foi feita ao configurá-la, e a
    // conversa precisa estar parada pelo mesmo prazo: a mensagem diz que ainda não
    // conseguimos falar com a pessoa.
    if (contato && linha.toques === 0 && (linha.rechamada === true || (await lerChaveContatoParado(admin, org)))) {
      jaEContato = !(await contatoParadoPodeSerChamado(admin, org, contato.id, agora, {
        semCompromisso: linha.rechamada === true || config.chama_sem_cadastro,
        ...(linha.rechamada === true ? { horas: 24 * (config.rechama_apos_dias ?? 1) } : {}),
      }));
    }
    decisao = decidir(linha, { config, jaEContato, respondeu, bloqueado: contato?.is_blocked === true });
  } catch (err) {
    await devolverAFila(admin, org, linha);
    logger.warn("abordagem-de-grupo: não consegui decidir", {
      organization_id: org,
      error: err instanceof Error ? err.message : String(err),
    });
    return somar(resumo.pulados, "leitura_falhou");
  }

  if (decisao.faz === "parar") {
    const { error } = await admin
      .from(TABELA)
      .update({ estado: decisao.estado, motivo: decisao.motivo, telefone: null, proximo_toque_em: null })
      .eq("organization_id", org)
      .eq("id", linha.id)
      .eq("estado", "enviando");
    if (error) {
      // Fica `enviando`; a arrumação da próxima rodada a leva a `falhou` sem reenviar.
      logger.warn("abordagem-de-grupo: não gravei a parada", { organization_id: org, error: error.message });
      return somar(resumo.pulados, "gravacao_falhou");
    }
    somar(resumo.parados, decisao.motivo ?? decisao.estado);
    return;
  }

  const telefoneDoToque = linha.telefone!;
  const registrarAudit = deps.audit ?? auditReal;
  if (decisao.acao === "mensagem") {
    try {
      if (!config.canal_proprio_id) throw new Error("Sem número próprio escolhido.");
      await (deps.enviarPeloCanal ?? enviarPeloCanalProprio)(admin, {
        org,
        canalId: config.canal_proprio_id,
        telefone: telefoneDoToque,
        mensagem: decisao.mensagem,
        linhaId: linha.id,
      });
    } catch (err) {
      await falharToque(admin, org, linha, agora, err);
      resumo.falhas += 1;
      void registrarAudit({
        action: "grupo.abordagem_falhou",
        organizationId: org,
        resourceType: TABELA,
        resourceId: linha.id,
        metadata: { toque: decisao.toque, acao: decisao.acao, motivo: motivoDoErro(err) },
      });
      return;
    }
    await gravarToque(admin, org, linha, agora, config, decisao.toque, resumo, registrarAudit, decisao.acao);
    return;
  }

  // A conexão oficial e a credencial dela, sempre DENTRO da organização.
  const { data: conexao } = await admin
    .from("channel_sessions")
    .select("provider, chatguru_phone_id")
    .eq("organization_id", org)
    .eq("id", config.conexao_oficial_id!)
    .maybeSingle();
  const creds =
    conexao && conexao.provider === CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO && conexao.chatguru_phone_id
      ? await (deps.credenciais ?? resolverCredenciais)(admin, {
          organizationId: org,
          phoneId: conexao.chatguru_phone_id as string,
        }).catch(() => null)
      : null;
  if (!creds) {
    await devolverAFila(admin, org, linha);
    logger.warn("abordagem-de-grupo: conexão oficial sem credencial", { organization_id: org });
    return somar(resumo.pulados, "sem_credencial");
  }

  const telefone = linha.telefone!;
  const audit = deps.audit ?? auditReal;
  try {
    if (decisao.acao === "chat_add") {
      // Medido em 15/12 com número interno: quando a pessoa JÁ tem conversa na
      // plataforma, o cadastro responde "contato já cadastrado" e o diálogo não
      // roda. Por isso o 1º toque tenta primeiro executar o diálogo no chat que
      // existe; só quando não há chat é que cadastra (já com o diálogo).
      try {
        await chamarApi(creds, "dialog_execute", { chat_number: telefone, dialog_id: decisao.dialogo }, { fetch: deps.fetch });
      } catch (err) {
        // Só a RECUSA da plataforma (4xx: chat que não existe) leva ao cadastro.
        // Rede, tempo esgotado e 5xx podem ter rodado o diálogo do lado de lá:
        // aí o erro sobe e a pessoa vai a `falhou` — mensagem em dobro é pior
        // que mensagem nenhuma.
        if (!/^chatguru_4\d\d:/.test(err instanceof Error ? err.message : "")) throw err;
        // `text` vazio vira um espaço: a plataforma exige o campo; quem fala é o diálogo.
        await chamarApi(
          creds,
          "chat_add",
          { chat_number: telefone, name: NOME_DO_CHAT_NOVO, text: " ", dialog_id: decisao.dialogo },
          { fetch: deps.fetch },
        );
      }
    } else {
      await chamarApi(creds, "dialog_execute", { chat_number: telefone, dialog_id: decisao.dialogo }, { fetch: deps.fetch });
    }
  } catch (err) {
    await falharToque(admin, org, linha, agora, err);
    resumo.falhas += 1;
    void audit({
      action: "grupo.abordagem_falhou",
      organizationId: org,
      resourceType: TABELA,
      resourceId: linha.id,
      metadata: { toque: decisao.toque, acao: decisao.acao, motivo: motivoDoErro(err) },
    });
    return;
  }

  await gravarToque(admin, org, linha, agora, config, decisao.toque, resumo, audit, decisao.acao);
}

function motivoDoErro(err: unknown): string {
  return semDigitosLongos(err instanceof Error ? err.message : String(err)).slice(0, 300);
}

async function falharToque(admin: SupabaseClient, org: string, linha: LinhaDaAbordagem, agora: Date, err: unknown): Promise<void> {
  const { error } = await admin
    .from(TABELA)
    .update({ estado: "falhou", ultimo_erro: motivoDoErro(err), telefone: null, proximo_toque_em: null, ultimo_toque_em: agora.toISOString() })
    .eq("organization_id", org)
    .eq("id", linha.id)
    .eq("estado", "enviando");
  if (error) logger.warn("abordagem-de-grupo: não gravei a falha", { organization_id: org, error: error.message });
}

async function gravarToque(
  admin: SupabaseClient,
  org: string,
  linha: LinhaDaAbordagem,
  agora: Date,
  config: ConfigDaAbordagem,
  toque: number,
  resumo: ResumoDaRodada,
  audit: typeof auditReal,
  acao: string,
): Promise<void> {
  const depois = depoisDoToque(toque, agora, config);
  const quando = agora.toISOString();
  const { error: erroGravar } = await admin
    .from(TABELA)
    .update({
      estado: depois.estado,
      toques: toque,
      ultimo_toque_em: quando,
      primeiro_toque_em: linha.primeiro_toque_em ?? quando,
      proximo_toque_em: depois.proximo?.toISOString() ?? null,
      ultimo_erro: null,
      ...(depois.estado === "concluida" ? { telefone: null } : {}),
    })
    .eq("organization_id", org)
    .eq("id", linha.id)
    .eq("estado", "enviando");
  // O toque SAIU mesmo se a gravação falhar: conta, audita e deixa a linha
  // `enviando` — a arrumação a leva a `falhou` sem reenviar, e enquanto isso a
  // organização não manda mais ninguém (o espaço entre envios não fura).
  if (erroGravar) logger.warn("abordagem-de-grupo: toque saiu, mas não gravei", { organization_id: org, error: erroGravar.message });
  resumo.enviados += 1;
  void audit({
    action: "grupo.abordagem_enviada",
    organizationId: org,
    resourceType: TABELA,
    resourceId: linha.id,
    // Só a forma: nada do número de quem recebeu.
    metadata: { toque, acao, de: passosDaSequencia(config), modo: config.modo, ...(linha.rechamada ? { rechamada: true } : {}) },
  });
}

/** Uma rodada inteira. Não lança por organização. */
export async function rodadaDaAbordagem(admin: SupabaseClient, deps: DepsDoEnvio = {}): Promise<ResumoDaRodada> {
  const agora = deps.agora?.() ?? new Date();
  const resumo: ResumoDaRodada = { organizacoes: 0, enviados: 0, falhas: 0, parados: {}, pulados: {}, arrumados: {}, recuperados: 0 };

  const { data: configs, error } = await admin.from("abordagem_grupo_config").select("*").limit(TETO_DE_ORGANIZACOES);
  if (error) throw new Error(`abordagem_config_leitura: ${error.message}`);
  if (!configs || configs.length === 0) return resumo;

  const paradas = new Set(await idsDeOrgsParadas(admin));
  const orgs = configs.map((c) => c.organization_id as string);
  const { data: organizacoes } = await admin.from("organizations").select("id, timezone").in("id", orgs);
  const fusoDe = new Map(
    ((organizacoes ?? []) as Array<{ id: string; timezone: string | null }>).map((o) => [o.id, o.timezone ?? FUSO_PADRAO]),
  );

  const releituras: Array<(parar: number) => Promise<void>> = [];
  for (const linha of configs) {
    const org = linha.organization_id as string;
    const config = lerConfig(linha);
    const pronta = configPronta(config);
    try {
      // Organização parada: só a arrumação por idade (a fila volta a andar se ela voltar logo).
      const arrumados = await arrumar(admin, org, agora, !pronta, resumo);
      // A arrumação mudou linhas: rastro agregado na organização, só com contagens.
      if (Object.keys(arrumados).length > 0) {
        void (deps.audit ?? auditReal)({
          action: "grupo.abordagem_arrumada",
          organizationId: org,
          resourceType: TABELA,
          metadata: { ...arrumados },
        });
      }
      if (!pronta || paradas.has(org)) continue;
      resumo.organizacoes += 1;
      if (typeof linha.recuperar_votos_desde === "string") {
        const pedido: PedidoDeReleitura = {
          desde: linha.recuperar_votos_desde,
          falhaDesde: (linha.recuperar_votos_falha_desde as string | null) ?? null,
          tentativas: Number(linha.recuperar_votos_tentativas ?? 0),
          valemDesde: (linha.votos_valem_desde as string | null) ?? null,
        };
        releituras.push((parar) => relerVotos(admin, org, config, pedido, agora, parar, deps, resumo));
      }
      await rodadaDaOrganizacao(admin, org, fusoDe.get(org) ?? FUSO_PADRAO, config, agora, deps, resumo);
    } catch (err) {
      logger.warn("abordagem-de-grupo: rodada da organização falhou", {
        organization_id: org,
        error: err instanceof Error ? err.message : String(err),
      });
      somar(resumo.pulados, "erro");
    }
  }

  const parar = Date.now() + ORCAMENTO_DA_RELEITURA_MS;
  for (const reler of releituras) {
    if (Date.now() >= parar) break;
    await reler(parar);
  }
  return resumo;
}
