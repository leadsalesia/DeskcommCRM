/**
 * O VOTO NA ENQUETE DO GRUPO ENTRA NA ABORDAGEM (PC-086).
 *
 * A pessoa que vota numa enquete de um grupo observado, numa opção cadastrada
 * com "chamar", entra na MESMA fila de quem entra no grupo (`abordagens_de_grupo`,
 * PC-076): uma linha `pendente`, com o 1º toque `ATRASO_DO_PRIMEIRO_TOQUE_S`
 * depois. Quem envia é o cron, na janela da organização, pelo número oficial.
 *
 * - A organização é a da SESSÃO que recebeu o aviso (token do caminho do
 *   webhook, fonte confiável); o grupo precisa estar na lista dela e a chave
 *   da abordagem ligada. Fora disso, NADA é escrito.
 * - Só contam opções de enquetes ATIVAS cadastradas em `enquetes_do_grupo`
 *   (PC-050). Sem enquete cadastrada com aquela opção, nada acontece.
 * - Enquete postada pela agenda: o aviso traz o id da mensagem, e ele diz QUAL
 *   enquete recebeu o voto. Só a postada à mão é achada pelo texto da opção.
 * - Enquete que é só postagem (PC-107, criada pelo assistente) nunca chama nem
 *   tira ninguém da fila: "Sim" nela não é o "Sim" da campanha.
 * - Voto numa opção sem "chamar" antes do 1º toque tira a pessoa da fila
 *   (neste grupo). Depois do 1º toque a sequência segue as regras de sempre
 *   (respondeu, bloqueou, pediu para parar).
 * - Voto com mais de uma opção é ignorado: medido em 18/12, na troca de voto o
 *   WhatsApp manda um aviso passageiro com as duas opções e, em seguida, o aviso
 *   final só com a nova.
 * - Quem votou vem como `@lid` na maior parte das vezes: o telefone sai da
 *   tradução do canal (`resolvePhoneForLid`), que só responde com "Guardar o
 *   histórico" ligado no número. Sem telefone, ninguém é abordado.
 *
 * Nenhum telefone vai para o log. Não lança: o aviso já está no arquivo de webhooks.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { lerEnquetes, type EnqueteCadastrada, type OpcaoDaEnquete } from "@/lib/channels/atendimento-externo/enquete";
import { logger } from "@/lib/logger";

import { enfileirarNaAbordagem } from "./fila";
import { CHAT_ID_DE_GRUPO, hashDoTelefone, lerConfig, SO_DIGITOS } from "./regras";
import { segredoDoServidor } from "./segredo";

// ─── O aviso do WhatsApp (puro) ─────────────────────────────────────────────

const votoSchema = z.looseObject({
  vote: z.looseObject({
    from: z.string().nullish(),
    to: z.string().nullish(),
    participant: z.string().nullish(),
    author: z.string().nullish(),
    fromMe: z.boolean().nullish(),
    selectedOptions: z.array(z.string()).max(20),
  }),
  poll: z
    .looseObject({
      id: z.string().nullish(),
      from: z.string().nullish(),
      to: z.string().nullish(),
    })
    .nullish(),
});

export interface VotoNoGrupo {
  grupo: string;
  /** O jid de quem votou (`…@c.us` ou `…@lid`), como o canal mandou. */
  quem: string;
  opcoes: string[];
  /** O id da mensagem da enquete, como o canal mandou. */
  mensagem: string | null;
}

const ehGrupo = (v: string | null | undefined): v is string => !!v && CHAT_ID_DE_GRUPO.test(v.trim());
const ehPessoa = (v: string | null | undefined): v is string =>
  !!v && /^[0-9]{5,20}@(c\.us|s\.whatsapp\.net|lid)$/.test(v.trim());

/**
 * O aviso `poll.vote` → grupo, quem votou e as opções. `null` para o que não é
 * voto legível de um grupo (inclusive o `poll.vote.failed`, que chega sem opção).
 */
export function lerVoto(payload: unknown): VotoNoGrupo | null {
  const lido = votoSchema.safeParse(payload);
  if (!lido.success) return null;
  const { vote, poll } = lido.data;
  // O voto do próprio número que observa o grupo (o escritório testando a
  // enquete) nunca vira abordagem.
  if (vote.fromMe === true) return null;
  const grupo = [poll?.to, vote.to, poll?.from, vote.from].find(ehGrupo)?.trim();
  if (!grupo) return null;
  const quem = [vote.participant, vote.author, vote.from].find(ehPessoa)?.trim();
  if (!quem) return null;
  const opcoes = vote.selectedOptions.map((o) => o.trim()).filter(Boolean);
  return { grupo, quem, opcoes, mensagem: poll?.id?.trim() || null };
}

/** Comparação de opção: sem acento, sem caixa, espaços colapsados. */
export function normalizarOpcao(texto: string): string {
  return texto.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** A opção cadastrada (de enquete ativa) que bate com o voto; a 1ª enquete vence. */
export function opcaoCadastrada(
  enquetes: ReadonlyArray<Pick<EnqueteCadastrada, "ativa" | "opcoes" | "so_postagem">>,
  votada: string,
): OpcaoDaEnquete | null {
  const alvo = normalizarOpcao(votada);
  for (const e of enquetes) {
    if (!e.ativa || e.so_postagem) continue;
    const achou = e.opcoes.find((o) => normalizarOpcao(o.valor) === alvo);
    if (achou) return achou;
  }
  return null;
}

/** Só dígitos de um jid de pessoa com número (`…@c.us`); `@lid` não tem número. */
export function digitosDoJid(jid: string): string | null {
  const m = /^([0-9]{10,15})@(c\.us|s\.whatsapp\.net)$/.exec(jid);
  return m ? m[1]! : null;
}

/**
 * As enquetes em que este voto pode ter sido dado. A postagem da agenda guarda o id
 * da mensagem: achou, é só aquela. Sem id guardado, uma enquete de postagem que
 * tenha a mesma opção deixa a dúvida, e na dúvida ninguém é chamado no privado.
 */
async function enquetesDoVoto(admin: SupabaseClient, org: string, voto: VotoNoGrupo, enquetes: EnqueteCadastrada[]): Promise<EnqueteCadastrada[]> {
  const { data, error } = await admin
    .from("agenda_grupos_postagens")
    .select("enquete_codigo, mensagem_id")
    .eq("organization_id", org)
    .eq("group_chat_id", voto.grupo)
    .eq("tipo", "enquete")
    .eq("status", "enviada")
    .order("enviada_em", { ascending: false })
    .limit(200);
  if (error) throw new Error(`postagens ilegíveis (${error.code ?? "sem_codigo"})`);
  const postagens = (data ?? []) as Array<{ enquete_codigo: string | null; mensagem_id: string | null }>;
  // `true_<grupo>_<id>` e, em algumas versões, `…_<id>_<participante>`: vale o pedaço que casar.
  const pedacos = new Set((voto.mensagem ?? "").split("_").filter((x) => x && !x.includes("@")));
  const postada = postagens.find((p) => p.mensagem_id && pedacos.has(p.mensagem_id));
  if (postada) return enquetes.filter((e) => e.codigo === postada.enquete_codigo);
  const semId = new Set(postagens.filter((p) => !p.mensagem_id).map((p) => p.enquete_codigo));
  const duvida = enquetes.some((e) => e.so_postagem && semId.has(e.codigo) && e.opcoes.some((o) => normalizarOpcao(o.valor) === normalizarOpcao(voto.opcoes[0]!)));
  return duvida ? [] : enquetes;
}

// ─── O efeito ───────────────────────────────────────────────────────────────

export type DesfechoDoVoto =
  | { status: "na_fila"; novas: number }
  | { status: "fora_da_fila"; encerradas: number }
  | { status: "ignorado"; motivo: "voto_com_varias_opcoes" | "sem_opcao" | "sem_enquete" | "sem_telefone" };

export interface OpcoesDoVoto {
  agora?: Date;
  segredo?: string;
  /** Traduz `<lid>` (sem o sufixo) no telefone; devolve `null` quando o canal não sabe. */
  resolverLid?: (lid: string) => Promise<string | null>;
}

/**
 * Registra o voto. `null` quando nada foi lido (não é voto de grupo, chave
 * desligada, grupo fora da lista, leitura do banco falhou).
 */
export async function registrarVotoNaEnquete(
  admin: SupabaseClient,
  sessao: { id: string; organization_id: string },
  payload: unknown,
  opcoes: OpcoesDoVoto = {},
): Promise<DesfechoDoVoto | null> {
  const voto = lerVoto(payload);
  if (!voto) return null;
  const org = sessao.organization_id;
  const agora = opcoes.agora ?? new Date();

  try {
    const { data: linhaConfig, error: erroConfig } = await admin
      .from("abordagem_grupo_config")
      .select("*")
      .eq("organization_id", org)
      .maybeSingle();
    if (erroConfig) {
      logger.warn("abordagem-de-grupo: voto sem configuração legível", { organization_id: org, error: erroConfig.message });
      return null;
    }
    const config = lerConfig(linhaConfig);
    if (!config.ligada || !config.grupos.includes(voto.grupo)) return null;

    if (voto.opcoes.length === 0) return { status: "ignorado", motivo: "sem_opcao" };
    // O aviso passageiro da troca de voto traz as duas opções: o final vem logo depois.
    if (voto.opcoes.length > 1) return { status: "ignorado", motivo: "voto_com_varias_opcoes" };

    const opcao = opcaoCadastrada(await enquetesDoVoto(admin, org, voto, await lerEnquetes(admin, org)), voto.opcoes[0]!);
    if (!opcao) {
      logger.info("abordagem-de-grupo: voto em opção sem enquete cadastrada", { organization_id: org });
      return { status: "ignorado", motivo: "sem_enquete" };
    }

    let telefone = digitosDoJid(voto.quem);
    if (!telefone && voto.quem.endsWith("@lid") && opcoes.resolverLid) {
      const traduzido = await opcoes.resolverLid(voto.quem.slice(0, -"@lid".length)).catch(() => null);
      const digitos = traduzido?.replace(/\D/g, "") ?? "";
      telefone = SO_DIGITOS.test(digitos) ? digitos : null;
    }
    if (!telefone) {
      logger.info("abordagem-de-grupo: voto sem telefone legível (sem tradução do @lid)", { organization_id: org });
      return { status: "ignorado", motivo: "sem_telefone" };
    }

    const hash = hashDoTelefone(telefone, opcoes.segredo ?? segredoDoServidor());

    if (!opcao.chamar) {
      // Antes do 1º toque, a pessoa sai da fila deste grupo.
      const { data: encerradas, error } = await admin
        .from("abordagens_de_grupo")
        .update({ estado: "descartada", motivo: null, telefone: null, proximo_toque_em: null })
        .eq("organization_id", org)
        .eq("telefone_hash", hash)
        .eq("group_chat_id", voto.grupo)
        .eq("estado", "pendente")
        .eq("toques", 0)
        .select("id");
      if (error) {
        logger.warn("abordagem-de-grupo: não tirei o voto da fila", { organization_id: org, error: error.message });
        return null;
      }
      return { status: "fora_da_fila", encerradas: encerradas?.length ?? 0 };
    }

    const novas = await enfileirarNaAbordagem(admin, { org, sessaoId: sessao.id, grupo: voto.grupo, telefone, hash, agora });
    if (novas === null) return null;

    logger.info("abordagem-de-grupo: voto registrado", { organization_id: org, novas });
    return { status: "na_fila", novas };
  } catch (err) {
    logger.warn("abordagem-de-grupo: falha ao registrar o voto", {
      organization_id: org,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
