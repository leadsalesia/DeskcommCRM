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
 *   (PC-050). Sem enquete cadastrada com aquela opção, nada acontece, a não ser
 *   com a chave `chama_sem_cadastro` (PC-124): aí a enquete postada direto no
 *   WhatsApp, pelo próprio número ou por um administrador do grupo, também vale
 *   (`enquete-vista.ts`). Enquete da agenda do CRM ou cadastrada segue sempre o
 *   cadastro.
 * - Enquete que é só postagem (PC-107, criada pelo assistente) nunca chama nem
 *   tira ninguém da fila: "Sim" nela não é o "Sim" da campanha. O id da mensagem
 *   diz em qual das duas foi o voto.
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

import {
  acharVista,
  autorVale,
  cortarOpcao,
  enqueteDoArquivo,
  guardarVista,
  idCurtoDaMensagem,
  normalizarTexto,
  pareceRecusa,
  postadaPelaAgenda,
  type EnqueteVista,
  type LeitorDeAdministradores,
} from "./enquete-vista";
import { enfileirarNaAbordagem } from "./fila";
import { CHAT_ID_DE_GRUPO, hashDoTelefone, lerConfig, prazoParaRechamar, SO_DIGITOS, type ConfigDaAbordagem } from "./regras";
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
      // Só ajuda a dizer qual enquete foi: em outro formato, não pode derrubar o voto.
      id: z.string().nullish().catch(null),
      from: z.string().nullish(),
      to: z.string().nullish(),
      fromMe: z.boolean().nullish().catch(null),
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
  /** Quem postou a enquete: `null` = o próprio número; `undefined` = o canal não disse. */
  autorDaEnquete?: string | null;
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
  return { grupo, quem, opcoes, mensagem: poll?.id?.trim() || null, ...autorDoAviso(poll) };
}

function autorDoAviso(poll: z.infer<typeof votoSchema>["poll"]): { autorDaEnquete?: string | null } {
  if (poll?.fromMe === true) return { autorDaEnquete: null };
  const autor = poll?.from?.trim();
  return ehPessoa(autor) ? { autorDaEnquete: autor } : {};
}

/** Comparação de opção: sem acento, sem caixa, espaços colapsados. */
export const normalizarOpcao = normalizarTexto;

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
 * O voto foi dado numa enquete que é SÓ postagem? Sem nenhuma dessas no cadastro
 * (o caso de quem não usa o assistente), nem consulta: a campanha segue exatamente
 * como era. Quem diz é o id da mensagem, guardado pela agenda. Faltando o id, uma
 * postagem dessas com a mesma opção, saída há até 7 dias no mesmo grupo, deixa a
 * dúvida — e na dúvida ninguém é chamado no privado. Leitura que falha não perde o
 * voto da campanha.
 */
async function ehDeSoPostagem(admin: SupabaseClient, org: string, voto: VotoNoGrupo, enquetes: EnqueteCadastrada[], agora: Date): Promise<boolean> {
  const dePostagem = new Map(enquetes.filter((e) => e.so_postagem).map((e) => [e.codigo, e]));
  if (dePostagem.size === 0) return false;
  const { data, error } = await admin
    .from("agenda_grupos_postagens")
    .select("enquete_codigo, mensagem_id, enviada_em")
    .eq("organization_id", org)
    .eq("group_chat_id", voto.grupo)
    .eq("tipo", "enquete")
    .eq("status", "enviada")
    .order("enviada_em", { ascending: false })
    .limit(200);
  if (error) {
    logger.warn("abordagem-de-grupo: postagens ilegíveis, o voto segue a regra da campanha", { organization_id: org, error: error.message });
    return false;
  }
  const postagens = (data ?? []) as Array<{ enquete_codigo: string; mensagem_id: string | null; enviada_em: string | null }>;
  // `true_<grupo>_<id>` e, em algumas versões, `…_<id>_<participante>`: vale o pedaço que casar.
  const pedacos = new Set((voto.mensagem ?? "").split("_").filter((x) => x && !x.includes("@")));
  const postada = postagens.find((p) => p.mensagem_id && pedacos.has(p.mensagem_id));
  if (postada) return dePostagem.has(postada.enquete_codigo);
  const desde = new Date(agora.getTime() - 7 * 86_400_000).toISOString();
  const votada = normalizarOpcao(voto.opcoes[0]!);
  return postagens.some(
    (p) =>
      (pedacos.size === 0 || !p.mensagem_id) &&
      (p.enviada_em ?? "") >= desde &&
      dePostagem.get(p.enquete_codigo)?.opcoes.some((o) => normalizarOpcao(o.valor) === votada),
  );
}

// ─── O efeito ───────────────────────────────────────────────────────────────

export type DesfechoDoVoto =
  | { status: "na_fila"; novas: number }
  | { status: "fora_da_fila"; encerradas: number }
  | {
      status: "ignorado";
      motivo: "voto_com_varias_opcoes" | "sem_opcao" | "so_postagem" | "sem_enquete" | "sem_telefone" | "autor_sem_autoridade" | "autor_nao_confirmado" | "nao_chama";
    };

export interface OpcoesDoVoto {
  agora?: Date;
  segredo?: string;
  /** Traduz `<lid>` (sem o sufixo) no telefone; devolve `null` quando o canal não sabe. */
  resolverLid?: (lid: string) => Promise<string | null>;
  /** Os administradores do grupo, para a enquete postada por outra pessoa (PC-124). */
  lerAdministradores?: LeitorDeAdministradores;
  /** Quando o voto foi dado; ausente = agora (o aviso chega na hora). */
  votoEm?: Date;
  /** Voto antigo sendo relido: só põe gente na fila, nunca tira, e não passa por cima do que veio depois dele. */
  releitura?: boolean;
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

    const enquetes = await lerEnquetes(admin, org);
    const vista = config.chama_sem_cadastro ? await enqueteSemCadastro(admin, sessao, voto, enquetes, agora, opcoes) : null;
    if (vista) return await votoSemCadastro(admin, sessao, voto, vista, config, agora, opcoes);

    // O aviso passageiro da troca de voto traz as duas opções: o final vem logo depois.
    if (voto.opcoes.length > 1) return { status: "ignorado", motivo: "voto_com_varias_opcoes" };

    if (await ehDeSoPostagem(admin, org, voto, enquetes, agora)) return { status: "ignorado", motivo: "so_postagem" };
    const opcao = opcaoCadastrada(enquetes, voto.opcoes[0]!);
    if (!opcao) {
      logger.info("abordagem-de-grupo: voto em opção sem enquete cadastrada", { organization_id: org });
      return { status: "ignorado", motivo: "sem_enquete" };
    }
    return await aplicarVoto(admin, sessao, voto, { chamar: opcao.chamar, enqueteVistaId: null }, config, agora, opcoes);
  } catch (err) {
    logger.warn("abordagem-de-grupo: falha ao registrar o voto", {
      organization_id: org,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** O efeito do voto já decidido: põe na fila, ou tira quem ainda não recebeu nada. */
async function aplicarVoto(
  admin: SupabaseClient,
  sessao: { id: string; organization_id: string },
  voto: VotoNoGrupo,
  decisao: { chamar: boolean; enqueteVistaId: string | null },
  config: ConfigDaAbordagem,
  agora: Date,
  opcoes: OpcoesDoVoto,
): Promise<DesfechoDoVoto | null> {
  const org = sessao.organization_id;
  if (!decisao.chamar && opcoes.releitura) return { status: "ignorado", motivo: "nao_chama" };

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

  if (!decisao.chamar) {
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

  const novas = await enfileirarNaAbordagem(admin, {
    org,
    sessaoId: sessao.id,
    grupo: voto.grupo,
    telefone,
    hash,
    agora,
    voto: {
      em: opcoes.votoEm ?? agora,
      aposDias: prazoParaRechamar(config),
      relido: opcoes.releitura === true,
      voltaDoDesligado: config.chama_sem_cadastro,
    },
    enqueteVistaId: decisao.enqueteVistaId,
  });
  if (novas === null) return null;

  logger.info("abordagem-de-grupo: voto registrado", { organization_id: org, novas });
  return { status: "na_fila", novas };
}

// ─── A enquete que ninguém cadastrou (PC-124) ───────────────────────────────

/**
 * Esta enquete (a pergunta e TODAS as opções conhecidas) é uma das cadastradas?
 * Então quem decide é o cadastro, inclusive para a opção que ele não lista.
 *
 * - Mesma pergunta: é ela, ligada ou desligada na tela, de campanha ou só postagem.
 * - Outra pergunta (ou nenhuma, quando a mensagem original se perdeu): é ela se
 *   metade ou mais das opções batem com uma enquete ligada. Um "Sim" em comum
 *   não basta para calar uma enquete nova de cinco opções.
 * - Desligada na tela e sem a pergunta para comparar: na dúvida, vale a tela.
 */
export function segueCadastro(
  enquetes: ReadonlyArray<Pick<EnqueteCadastrada, "ativa" | "pergunta" | "opcoes" | "so_postagem">>,
  opcoes: readonly string[],
  pergunta: string | null,
): boolean {
  const alvos = new Set(opcoes.map(normalizarOpcao));
  const aPergunta = pergunta === null ? null : normalizarOpcao(pergunta);
  return enquetes.some((e) => {
    if (aPergunta !== null && normalizarOpcao(e.pergunta) === aPergunta) return true;
    if (e.so_postagem || (!e.ativa && aPergunta !== null)) return false;
    const iguais = new Set(e.opcoes.map((o) => normalizarOpcao(o.valor)).filter((o) => alvos.has(o))).size;
    return iguais > 0 && iguais * 2 >= alvos.size;
  });
}

/**
 * Voto que o canal não conseguiu abrir (`poll.vote.failed`): o número não tinha a
 * mensagem da enquete. Ninguém é chamado, e a enquete aparece na tela SEM opções,
 * para a empresa saber que há voto se perdendo e postar de novo. Nunca lança.
 */
export async function registrarVotoIlegivel(
  admin: SupabaseClient,
  sessao: { id: string; organization_id: string },
  payload: unknown,
  opcoes: Pick<OpcoesDoVoto, "agora" | "lerAdministradores"> = {},
): Promise<EnqueteVista | null> {
  const voto = lerVoto(payload);
  const mensagem = idCurtoDaMensagem(voto?.mensagem);
  if (!voto || !mensagem || voto.autorDaEnquete === undefined) return null;
  const org = sessao.organization_id;
  try {
    const { data } = await admin.from("abordagem_grupo_config").select("*").eq("organization_id", org).maybeSingle();
    const config = lerConfig(data);
    if (!config.ligada || !config.chama_sem_cadastro || !config.grupos.includes(voto.grupo)) return null;
    return await guardarVista(admin, {
      org,
      sessaoId: sessao.id,
      enquete: { grupo: voto.grupo, mensagem, autor: voto.autorDaEnquete, pergunta: null, opcoes: [] },
      agora: opcoes.agora ?? new Date(),
      lerAdministradores: opcoes.lerAdministradores,
    });
  } catch (err) {
    logger.warn("abordagem-de-grupo: voto ilegível não anotado", {
      organization_id: org,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * A enquete deste voto, quando ela NÃO é da agenda do CRM nem do cadastro. `null`
 * manda o voto pelo caminho do cadastro, exatamente como sem a chave.
 *
 * Quando a enquete foi postada antes de a chave ser ligada, a linha nasce daqui:
 * da mensagem original, se o arquivo de webhooks ainda a guarda; senão, só com a
 * opção votada.
 */
async function enqueteSemCadastro(
  admin: SupabaseClient,
  sessao: { id: string; organization_id: string },
  voto: VotoNoGrupo,
  enquetes: EnqueteCadastrada[],
  agora: Date,
  opcoes: OpcoesDoVoto,
): Promise<EnqueteVista | null> {
  const org = sessao.organization_id;
  const mensagem = idCurtoDaMensagem(voto.mensagem);
  if (!voto.mensagem || !mensagem || voto.autorDaEnquete === undefined) return null;
  if (await ehDeSoPostagem(admin, org, voto, enquetes, agora)) return null;
  if (await postadaPelaAgenda(admin, org, voto.grupo, mensagem)) return null;

  const jaVista = await acharVista(admin, org, voto.grupo, mensagem);
  const original = jaVista?.pergunta ? null : await enqueteDoArquivo(admin, org, voto.mensagem);
  const vale = original?.grupo === voto.grupo && original.mensagem === mensagem ? original : null;
  const pergunta = jaVista?.pergunta ?? vale?.pergunta ?? null;
  const doVoto = [...(vale?.opcoes ?? []), ...voto.opcoes];
  const todas = [...(jaVista?.opcoes ?? []).map((o) => o.valor), ...doVoto.map(cortarOpcao)];
  const guardar = guardarVista(admin, {
    org,
    sessaoId: sessao.id,
    enquete: { grupo: voto.grupo, mensagem, autor: voto.autorDaEnquete, pergunta, opcoes: doVoto },
    agora,
    lerAdministradores: opcoes.lerAdministradores,
  });
  if (!segueCadastro(enquetes, todas, pergunta)) return await guardar;
  // A que segue o cadastro também ganha linha, para a tela mostrar por que ela não
  // chama. É só informação: falhar aqui não pode perder o voto da campanha.
  await guardar.catch((err: unknown) =>
    logger.warn("abordagem-de-grupo: enquete cadastrada sem linha na tela", {
      organization_id: org,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  return null;
}

/** Faz o CRM conhecer a enquete deste voto (e o papel de quem a postou), sem nenhum efeito na fila. */
export async function apresentarEnquete(
  admin: SupabaseClient,
  sessao: { id: string; organization_id: string },
  voto: VotoNoGrupo,
  opcoes: OpcoesDoVoto,
): Promise<void> {
  await enqueteSemCadastro(admin, sessao, voto, await lerEnquetes(admin, sessao.organization_id), opcoes.agora ?? new Date(), opcoes);
}

async function votoSemCadastro(
  admin: SupabaseClient,
  sessao: { id: string; organization_id: string },
  voto: VotoNoGrupo,
  vista: EnqueteVista,
  config: ConfigDaAbordagem,
  agora: Date,
  opcoes: OpcoesDoVoto,
): Promise<DesfechoDoVoto | null> {
  if (!autorVale(vista.autor)) {
    logger.info("abordagem-de-grupo: enquete de quem não administra o grupo", { organization_id: sessao.organization_id, autor: vista.autor });
    return { status: "ignorado", motivo: vista.autor === "nao_confirmado" ? "autor_nao_confirmado" : "autor_sem_autoridade" };
  }
  const chama = voto.opcoes.map((votada) => {
    const alvo = normalizarOpcao(cortarOpcao(votada));
    return vista.opcoes.find((o) => normalizarOpcao(o.valor) === alvo)?.chamar ?? !pareceRecusa(votada);
  });
  // A enquete do celular nasce aceitando várias respostas: duas opções que chamam
  // são um voto normal. "Sim" e "não" juntos é o aviso passageiro da troca, ou
  // indecisão: espera o próximo aviso.
  if (chama.includes(true) && chama.includes(false)) return { status: "ignorado", motivo: "voto_com_varias_opcoes" };
  return await aplicarVoto(admin, sessao, voto, { chamar: chama[0]!, enqueteVistaId: vista.id }, config, agora, opcoes);
}
