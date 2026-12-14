/**
 * O ENVIO DA ABORDAGEM (PC-076): uma rodada do cron `abordagem-de-grupo`.
 *
 * Por organização com a chave ligada e a configuração pronta:
 *   1. só dentro da janela dela (fuso da organização) e com o espaço mínimo
 *      desde o último envio cumprido — uma pessoa por rodada;
 *   2. a próxima linha cuja hora chegou é REIVINDICADA (`enviando`) antes de
 *      qualquer chamada: duas rodadas sobrepostas nunca mandam a mesma
 *      mensagem duas vezes (envio em dobro é pior que não envio);
 *   3. antes do 1º toque, quem já é contato não recebe nada; antes dos
 *      seguintes, quem escreveu depois do 1º toque sai da sequência
 *      (`respondeu`) — a IA já está na conversa;
 *   4. o toque sai pela conexão OFICIAL da plataforma de atendimento: o 1º
 *      cadastra o chat já executando o diálogo (`chat_add`), os outros
 *      executam o diálogo do toque no chat (`dialog_execute`). O diálogo é quem
 *      manda o modelo aprovado da Meta.
 *
 * Falha da plataforma é final para aquela pessoa (`falhou`, sem reenvio).
 * Conexão sem credencial devolve a linha à fila e pula a organização.
 * O telefone é apagado quando a sequência termina. Nenhum telefone vai para log
 * nem para a auditoria.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { audit as auditReal } from "@/lib/audit";
import { chamarApi, semDigitosLongos } from "@/lib/channels/atendimento-externo/api";
import { resolverCredenciais } from "@/lib/channels/atendimento-externo/credenciais";
import { CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO } from "@/lib/channels/capabilities";
import { encontrarContatoPorTelefone, idsDoContatoEGemeos } from "@/lib/channels/contato-por-telefone";
import { logger } from "@/lib/logger";
import { idsDeOrgsParadas } from "@/lib/organizacao/operante";

import {
  configPronta,
  decidir,
  dentroDaJanela,
  depoisDoToque,
  espacoCumprido,
  lerConfig,
  type ConfigDaAbordagem,
} from "./regras";

/** Fuso de quem não declarou o seu — o mesmo padrão do resto do produto. */
const FUSO_PADRAO = "America/Sao_Paulo";
/** Organizações por rodada (o cron roda a cada minuto). */
const TETO_DE_ORGANIZACOES = 200;
/** O nome do chat novo na plataforma: o escritório renomeia quando quiser. */
const NOME_DO_CHAT_NOVO = "Contato do grupo";

export interface DepsDoEnvio {
  fetch?: typeof fetch;
  agora?: () => Date;
  audit?: typeof auditReal;
  /** Troca a leitura da credencial (testes); o padrão decifra a chave da conexão. */
  credenciais?: typeof resolverCredenciais;
}

export interface ResumoDaRodada {
  organizacoes: number;
  enviados: number;
  falhas: number;
  parados: Record<string, number>;
  pulados: Record<string, number>;
}

interface LinhaDaAbordagem {
  id: string;
  estado: "pendente" | "em_sequencia";
  toques: number;
  telefone: string | null;
  group_chat_id: string;
  primeiro_toque_em: string | null;
}

/** A pessoa escreveu para a organização depois do 1º toque? Considera o nono dígito. */
async function respondeuDesde(admin: SupabaseClient, org: string, telefone: string, desde: string | null): Promise<boolean> {
  const contato = await encontrarContatoPorTelefone(admin, org, `+${telefone}`);
  if (!contato) return false;
  const ids = await idsDoContatoEGemeos(admin, org, contato.id);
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
  await admin
    .from("abordagens_de_grupo")
    .update({ estado: linha.estado })
    .eq("organization_id", org)
    .eq("id", linha.id)
    .eq("estado", "enviando");
}

/** Uma organização: no máximo UM envio por rodada. */
async function rodadaDaOrganizacao(
  admin: SupabaseClient,
  org: string,
  fuso: string,
  config: ConfigDaAbordagem,
  agora: Date,
  deps: DepsDoEnvio,
  resumo: ResumoDaRodada,
): Promise<void> {
  const pular = (m: string) => {
    resumo.pulados[m] = (resumo.pulados[m] ?? 0) + 1;
  };
  if (!dentroDaJanela(agora, fuso, config)) return pular("fora_da_janela");

  const { data: ultimo } = await admin
    .from("abordagens_de_grupo")
    .select("ultimo_toque_em")
    .eq("organization_id", org)
    .not("ultimo_toque_em", "is", null)
    .order("ultimo_toque_em", { ascending: false })
    .limit(1)
    .maybeSingle();
  const ultimoEnvio = ultimo?.ultimo_toque_em ? new Date(ultimo.ultimo_toque_em as string) : null;
  if (!espacoCumprido(agora, ultimoEnvio, config.intervalo_envios_s)) return pular("espacamento");

  const { data: candidata, error: erroFila } = await admin
    .from("abordagens_de_grupo")
    .select("id, estado, toques, telefone, group_chat_id, primeiro_toque_em")
    .eq("organization_id", org)
    .in("estado", ["pendente", "em_sequencia"])
    .lte("proximo_toque_em", agora.toISOString())
    .order("proximo_toque_em", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (erroFila) return pular("leitura_falhou");
  if (!candidata) return;
  const linha = candidata as LinhaDaAbordagem;

  // A reivindicação: só quem trocar o estado desta linha segue.
  const { data: reivindicada } = await admin
    .from("abordagens_de_grupo")
    .update({ estado: "enviando" })
    .eq("organization_id", org)
    .eq("id", linha.id)
    .eq("estado", linha.estado)
    .select("id");
  if (!reivindicada || reivindicada.length === 0) return pular("outra_rodada");

  let decisao;
  try {
    const jaEContato = linha.toques === 0 && linha.telefone
      ? (await encontrarContatoPorTelefone(admin, org, `+${linha.telefone}`)) !== null
      : false;
    const respondeu = linha.toques > 0 && linha.telefone
      ? await respondeuDesde(admin, org, linha.telefone, linha.primeiro_toque_em)
      : false;
    decisao = decidir(linha, { config, jaEContato, respondeu });
  } catch (err) {
    await devolverAFila(admin, org, linha);
    logger.warn("abordagem-de-grupo: não consegui decidir", {
      organization_id: org,
      error: err instanceof Error ? err.message : String(err),
    });
    return pular("leitura_falhou");
  }

  if (decisao.faz === "parar") {
    await admin
      .from("abordagens_de_grupo")
      .update({ estado: decisao.estado, motivo: decisao.motivo, telefone: null, proximo_toque_em: null })
      .eq("organization_id", org)
      .eq("id", linha.id)
      .eq("estado", "enviando");
    const chave = decisao.motivo ?? decisao.estado;
    resumo.parados[chave] = (resumo.parados[chave] ?? 0) + 1;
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
    return pular("sem_credencial");
  }

  const telefone = linha.telefone!;
  const audit = deps.audit ?? auditReal;
  try {
    if (decisao.acao === "chat_add") {
      // `text` vazio vira um espaço: a plataforma exige o campo; quem fala é o diálogo.
      await chamarApi(
        creds,
        "chat_add",
        { chat_number: telefone, name: NOME_DO_CHAT_NOVO, text: " ", dialog_id: decisao.dialogo },
        { fetch: deps.fetch },
      );
    } else {
      await chamarApi(creds, "dialog_execute", { chat_number: telefone, dialog_id: decisao.dialogo }, { fetch: deps.fetch });
    }
  } catch (err) {
    const motivo = semDigitosLongos(err instanceof Error ? err.message : String(err)).slice(0, 300);
    await admin
      .from("abordagens_de_grupo")
      .update({ estado: "falhou", ultimo_erro: motivo, telefone: null, proximo_toque_em: null, ultimo_toque_em: agora.toISOString() })
      .eq("organization_id", org)
      .eq("id", linha.id)
      .eq("estado", "enviando");
    resumo.falhas += 1;
    void audit({
      action: "grupo.abordagem_falhou",
      organizationId: org,
      resourceType: "abordagens_de_grupo",
      resourceId: linha.id,
      metadata: { toque: decisao.toque, acao: decisao.acao, motivo },
    });
    return;
  }

  const depois = depoisDoToque(decisao.toque, agora, config);
  const quando = agora.toISOString();
  await admin
    .from("abordagens_de_grupo")
    .update({
      estado: depois.estado,
      toques: decisao.toque,
      ultimo_toque_em: quando,
      primeiro_toque_em: linha.primeiro_toque_em ?? quando,
      proximo_toque_em: depois.proximo?.toISOString() ?? null,
      ultimo_erro: null,
      ...(depois.estado === "concluida" ? { telefone: null } : {}),
    })
    .eq("organization_id", org)
    .eq("id", linha.id)
    .eq("estado", "enviando");
  resumo.enviados += 1;
  void audit({
    action: "grupo.abordagem_enviada",
    organizationId: org,
    resourceType: "abordagens_de_grupo",
    resourceId: linha.id,
    // Só a forma: nada do número de quem recebeu.
    metadata: { toque: decisao.toque, acao: decisao.acao, de: config.dialogos.length },
  });
}

/** Uma rodada inteira (todas as organizações com a chave ligada). Não lança por organização. */
export async function rodadaDaAbordagem(admin: SupabaseClient, deps: DepsDoEnvio = {}): Promise<ResumoDaRodada> {
  const agora = deps.agora?.() ?? new Date();
  const resumo: ResumoDaRodada = { organizacoes: 0, enviados: 0, falhas: 0, parados: {}, pulados: {} };

  const { data: configs, error } = await admin
    .from("abordagem_grupo_config")
    .select("*")
    .eq("ligada", true)
    .limit(TETO_DE_ORGANIZACOES);
  if (error) throw new Error(`abordagem_config_leitura: ${error.message}`);
  if (!configs || configs.length === 0) return resumo;

  const paradas = new Set(await idsDeOrgsParadas(admin));
  const orgs = configs.map((c) => c.organization_id as string).filter((o) => !paradas.has(o));
  if (orgs.length === 0) return resumo;
  const { data: organizacoes } = await admin.from("organizations").select("id, timezone").in("id", orgs);
  const fusoDe = new Map(((organizacoes ?? []) as Array<{ id: string; timezone: string | null }>).map((o) => [o.id, o.timezone ?? FUSO_PADRAO]));

  for (const linha of configs) {
    const org = linha.organization_id as string;
    if (paradas.has(org)) continue;
    const config = lerConfig(linha);
    if (!configPronta(config)) continue;
    resumo.organizacoes += 1;
    try {
      await rodadaDaOrganizacao(admin, org, fusoDe.get(org) ?? FUSO_PADRAO, config, agora, deps, resumo);
    } catch (err) {
      logger.warn("abordagem-de-grupo: rodada da organização falhou", {
        organization_id: org,
        error: err instanceof Error ? err.message : String(err),
      });
      resumo.pulados.erro = (resumo.pulados.erro ?? 0) + 1;
    }
  }
  return resumo;
}
