/**
 * Adapter do canal em que a IA atende DENTRO do ChatGuru do escritório (PC-047).
 *
 * Burro de propósito, como os irmãos: traduz formato e nada mais. Janela,
 * horário e ritmo vivem na cadeia `before_send` (`docs/doctrine/restricao-de-canal.md`).
 *
 * ─── Para quem a mensagem vai ───────────────────────────────────────────────
 *
 * A API endereça o chat pelo `chat_number` — o número COMO A PLATAFORMA O TEM,
 * que pode não ter o nono dígito que o cadastro do CRM guarda. A entrada grava
 * esse número em `conversations.provider_conversation_id`, e o envio prefere
 * ele (`envelope.providerConversationId`) ao endereço derivado do contato.
 *
 * ─── O que a plataforma faz e o CRM pede ────────────────────────────────────
 *
 *  - `message_send` (texto) e `message_file_send` (mídia por URL);
 *  - na passagem para a equipe: `note_add` (o resumo), `chat_update_custom_fields`
 *    (desliga o campo que mantém o chat na IA) e `dialog_execute` (o diálogo de
 *    transferência que o operador escolheu na tela);
 *  - durante o turno, se o operador liberou: anotar e executar uma das ações.
 *
 * ─── Sem credencial, não envia ──────────────────────────────────────────────
 *
 * Credencial mora na SESSÃO; `isConfigured` responde `true` (é síncrono e não
 * tem como saber) e quem desiste é o `send`, que LANÇA `chatguru_not_configured`
 * — o handler traduz o prefixo para `queued`, em vez de fingir um envio.
 */
import { createHash } from "node:crypto";

import { assertDestinoResolvidoSeguro } from "@/lib/automation/outbound-ip";
import { assertSafeOutboundUrl } from "@/lib/automation/outbound-url";
import { MAX_MEDIA_BYTES, MediaTooLargeError, type FetchedMedia } from "@/lib/messaging/media/types";
import { createAdminClient } from "@/lib/supabase/admin";

import { chamarApi } from "../atendimento-externo/api";
import { lerEntrega } from "../atendimento-externo/entrega";
import {
  ATENDIMENTO_EXTERNO_LABEL,
  resolverCredenciais,
  type CredenciaisDoAtendimentoExterno,
} from "../atendimento-externo/credenciais";
import type {
  AcoesDoAtendimento,
  ChannelAdapter,
  ChannelHealth,
  ChannelTenantScope,
  EntregaConsultada,
  OutboundEnvelope,
  RecipientInput,
} from "../types";

const NAO_CONFIGURADO = "chatguru_not_configured";

/**
 * PC-065. A URL assinada do Storage termina em `?token=…`; quem descobre o tipo
 * do arquivo pela extensão do fim da URL não acha nenhum. O Storage aceita
 * `download=<nome>` na URL assinada (só muda o nome sugerido no download), e com
 * ele a URL passa a terminar no nome do arquivo, extensão inclusive. Só mexe em
 * URL assinada do Storage que ainda não tem `download`: qualquer outra (de
 * terceiro, que pode ter assinatura própria) vai como veio. Nunca lança.
 */
export function urlComNomeDoArquivo(url: string): string {
  try {
    const u = new URL(url);
    if (!u.pathname.includes("/storage/v1/object/sign/")) return url;
    if (u.searchParams.has("download")) return url;
    const nome = decodeURIComponent(u.pathname.split("/").pop() ?? "");
    if (!/\.[a-z0-9]{2,5}$/i.test(nome)) return url;
    u.searchParams.set("download", nome);
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * PC-100. A plataforma tem uma etapa que normaliza o som, e nela o arquivo é
 * salvo com o nome que vem DEPOIS DA ÚLTIMA BARRA da URL, com `?token=…` e tudo
 * (deduzido do erro dela: `File name too long: '…/audio-<carimbo>-<arquivo>.ogg?token=…'`;
 * vídeo e imagem saem com a mesma URL sem esse erro). O token da URL assinada
 * tem centenas de letras, o nome passa do limite do sistema de arquivos (255) e
 * TODO áudio falhava, depois de a API já ter respondido que aceitou.
 *
 * O conserto põe uma barra e um nome curto no FIM da URL, num parâmetro que o
 * Storage ignora: `…?token=…&download=…&arquivo=/audio-1a2b3c4d5e.ogg`. O texto é
 * somado à mão de propósito: remontar com `searchParams` escreveria `%2F`, e a
 * barra é o que resolve.
 *
 * O pedaço variável do nome é um resumo da própria URL: se alguma etapa de lá
 * guardar o arquivo só pelo nome, dois clientes não podem dividir o mesmo.
 *
 * Só o áudio, só URL assinada do Storage e com extensão; qualquer outra vai como
 * veio (um link de terceiro com nome longo continua sujeito ao erro). Nunca lança.
 */
export function urlDoAudioComNomeCurto(url: string): string {
  const comNome = urlComNomeDoArquivo(url);
  try {
    const u = new URL(comNome);
    if (!u.pathname.includes("/storage/v1/object/sign/") || !u.search || u.hash) return comNome;
    const extensao = /\.([a-z0-9]{2,5})$/i.exec(u.pathname)?.[1];
    if (!extensao) return comNome;
    const unico = createHash("sha256").update(comNome).digest("hex").slice(0, 10);
    return `${comNome}&arquivo=/audio-${unico}.${extensao.toLowerCase()}`;
  } catch {
    return comNome;
  }
}

/** Anotação e resumo têm teto: a plataforma corta, e um texto enorme não ajuda ninguém. */
const TETO_DA_NOTA = 2_000;

async function credenciaisOuFalha(scope: ChannelTenantScope, phoneId: string): Promise<CredenciaisDoAtendimentoExterno> {
  const creds = await resolverCredenciais(createAdminClient(), {
    organizationId: scope.organizationId,
    phoneId,
  });
  if (!creds) throw new Error(`${NAO_CONFIGURADO}: nenhuma credencial gravada para esta conexão.`);
  return creds;
}

function soDigitos(v: string): string {
  return v.replace(/\D/g, "");
}

export const chatguruAdapter: ChannelAdapter = {
  provider: "chatguru",

  resolveRecipient(input: RecipientInput): string | null {
    // Grupo não entra por este canal (PC-047, "não fazer").
    if (input.isGroup) return null;
    if (!input.phoneNumber) return null;
    const digits = soDigitos(input.phoneNumber);
    return digits.length >= 10 ? digits : null;
  },

  isConfigured(): boolean {
    return true;
  },

  /**
   * A plataforma não tem rota de "estou de pé" nem de "quem sou eu": qualquer
   * chamada de teste poderia ser lida como recusa por motivo que não é a chave
   * (e abriria aviso falso na Central a cada rodada do vigia). O que dá para
   * afirmar sem mentir é se a credencial está gravada e decifra — sem ela a
   * conexão não envia nada, e isso é FAILED de verdade. Recusa da plataforma
   * aparece em cada mensagem (`chatguru_<código>`), onde o operador olha.
   */
  async checkHealth(input: ChannelTenantScope & { sessionRef: string }): Promise<ChannelHealth> {
    try {
      const creds = await resolverCredenciais(createAdminClient(), {
        organizationId: input.organizationId,
        phoneId: input.sessionRef,
      });
      return creds
        ? { reachable: true, status: "WORKING", detail: null }
        : { reachable: true, status: "FAILED", detail: "sem_credencial_para_a_conexao" };
    } catch (err) {
      const detail = err instanceof Error ? err.message : "erro_desconhecido";
      return { reachable: false, status: null, detail: detail.slice(0, 200) };
    }
  },

  codes: {
    notConfigured: NAO_CONFIGURADO,
    sendFailed: "chatguru_error",
    unknownError: "chatguru_unknown",
  },

  async send(envelope: OutboundEnvelope): Promise<{ externalId: string | null }> {
    const creds = await credenciaisOuFalha(envelope, envelope.sessionRef);
    const chatNumber = soDigitos(envelope.providerConversationId ?? envelope.to);
    if (chatNumber.length < 10) throw new Error("chatguru_error: chat sem número para responder.");

    let acao: string;
    let parametros: Record<string, string>;
    if (envelope.media) {
      // A mídia já é uma URL assinada do nosso Storage; a plataforma baixa e
      // entrega. PC-065: a 1ª mídia real (30/11) voltou 400 "'NoneType' object
      // has no attribute 'split'" — a plataforma não achou o tipo do arquivo
      // numa URL que termina em `?token=…`, e/ou leu a legenda ausente. Por
      // isso a URL ganha o nome do arquivo no fim e a legenda vai SEMPRE, vazia
      // quando não há texto.
      acao = "message_file_send";
      parametros = {
        chat_number: chatNumber,
        // PC-100: o áudio precisa do nome curto depois da última barra.
        file_url:
          envelope.kind === "audio"
            ? urlDoAudioComNomeCurto(envelope.media.url)
            : urlComNomeDoArquivo(envelope.media.url),
        caption: (envelope.media.caption ?? envelope.body ?? "").slice(0, 1_000),
      };
    } else if (envelope.kind === "text") {
      acao = "message_send";
      parametros = { chat_number: chatNumber, text: envelope.body ?? "" };
    } else {
      throw new Error(`chatguru_error: tipo ${envelope.kind} não é enviado por este canal.`);
    }

    await envelope.beforeSend?.();
    const r = await chamarApi(creds, acao, parametros);
    return { externalId: r.messageId };
  },

  /**
   * PC-101. A API aceita a mensagem, devolve um id e processa depois; a falha
   * fica só na tela da plataforma. `message_status` é a pergunta. Nunca lança.
   */
  async consultarEntrega(input): Promise<EntregaConsultada> {
    try {
      const creds = await resolverCredenciais(createAdminClient(), {
        organizationId: input.organizationId,
        phoneId: input.sessionRef,
      });
      if (!creds) return { desfecho: "nao_sei", motivo: null, estado: "sem_credencial" };
      const r = await chamarApi(creds, "message_status", { message_id: input.externalId });
      return lerEntrega(r.corpo);
    } catch (err) {
      // A recusa da CONSULTA não é a falha da mensagem: pode ser chave, rede ou
      // id que a plataforma ainda não conhece.
      const codigo = (err instanceof Error ? err.message : "erro").split(":")[0] ?? "erro";
      return { desfecho: "nao_sei", motivo: null, estado: `consulta_${codigo}`.slice(0, 60) };
    }
  },

  /**
   * Baixa a mídia que o cliente mandou. A URL vem do POST da plataforma e é
   * pública (sem credencial nossa no pedido) — mesmo assim passa pelas duas
   * guardas de destino do repo: um POST com `http://169.254.169.254/...` não
   * pode fazer o servidor buscar metadado de nuvem.
   *
   * `redirect: "error"`: as guardas julgam só o PRIMEIRO endereço, e um link
   * que redirecionasse para a rede interna passaria por elas (os bytes iriam
   * para o Storage e apareceriam na Inbox). E há teto de tamanho, lido em
   * pedaços — o mesmo desenho do adapter social.
   */
  async fetchInboundMedia(input: ChannelTenantScope & {
    sessionRef: string;
    url: string;
    hintMime?: string | null;
  }): Promise<FetchedMedia> {
    assertSafeOutboundUrl(input.url);
    await assertDestinoResolvidoSeguro(new URL(input.url).hostname);
    const res = await fetch(input.url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`chatguru_media_failed: ${res.status} ${res.statusText}`.trim());
    if (Number(res.headers.get("content-length") ?? 0) > MAX_MEDIA_BYTES) {
      await res.body?.cancel();
      throw new MediaTooLargeError();
    }
    const reader = res.body?.getReader();
    if (!reader) throw new Error("chatguru_media_failed: corpo vazio");
    const pedacos: Uint8Array[] = [];
    let tamanho = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        tamanho += value.byteLength;
        if (tamanho > MAX_MEDIA_BYTES) {
          await reader.cancel();
          throw new MediaTooLargeError();
        }
        pedacos.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    // PC-060: o armazenamento da plataforma pode servir o arquivo com um tipo
    // genérico; aí vale o tipo deduzido da mensagem (ex.: áudio → audio/ogg),
    // senão a transcrição recebe "audio.bin" e o Inbox não toca.
    const doServidor = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() || "";
    const generico = doServidor === "" || doServidor === "application/octet-stream" || doServidor === "binary/octet-stream";
    const mime = (generico ? input.hintMime : doServidor) || doServidor || "application/octet-stream";
    return { buffer: Buffer.concat(pedacos), mime };
  },

  async aoPassarParaAEquipe(input): Promise<void> {
    const creds = await credenciaisOuFalha(input, input.sessionRef);
    const chatNumber = soDigitos(input.recipient);
    const falhas: string[] = [];

    // Ordem: o RESUMO primeiro (quem abrir o chat lê o contexto), depois o campo
    // que mantém o chat na IA (a plataforma para de entregar), por fim o diálogo
    // de transferência (o chat vai para a fila da equipe). Uma falha não impede
    // as seguintes: cada uma é um pedaço útil sozinho.
    if (input.nota && input.nota.trim().length > 0) {
      try {
        await chamarApi(creds, "note_add", { chat_number: chatNumber, note_text: input.nota.slice(0, TETO_DA_NOTA) });
      } catch (err) {
        falhas.push(err instanceof Error ? err.message : "nota");
      }
    }
    if (creds.config.campoDaIa) {
      try {
        await chamarApi(creds, "chat_update_custom_fields", {
          chat_number: chatNumber,
          [`field__${creds.config.campoDaIa.nome}`]: creds.config.campoDaIa.valorAoPassar,
        });
      } catch (err) {
        falhas.push(err instanceof Error ? err.message : "campo");
      }
    }
    if (creds.config.dialogoTransferencia) {
      try {
        await chamarApi(creds, "dialog_execute", {
          chat_number: chatNumber,
          dialog_id: creds.config.dialogoTransferencia,
        });
      } catch (err) {
        falhas.push(err instanceof Error ? err.message : "dialogo");
      }
    }
    if (falhas.length > 0) throw new Error(falhas.join(" | ").slice(0, 400));
  },

  async acoesDoAtendimento(input): Promise<AcoesDoAtendimento | null> {
    const creds = await resolverCredenciais(createAdminClient(), {
      organizationId: input.organizationId,
      phoneId: input.sessionRef,
    });
    if (!creds) return null;
    const chatNumber = soDigitos(input.recipient);
    if (chatNumber.length < 10) return null;
    const acoes = creds.config.acoes;

    return {
      rotulo: ATENDIMENTO_EXTERNO_LABEL,
      acoes: acoes.map((a) => ({ chave: a.chave, nome: a.nome, quandoUsar: a.quandoUsar })),
      async anotar(texto: string): Promise<void> {
        await chamarApi(creds, "note_add", { chat_number: chatNumber, note_text: texto.slice(0, TETO_DA_NOTA) });
      },
      async executar(chave: string): Promise<void> {
        const acao = acoes.find((a) => a.chave === chave);
        if (!acao) throw new Error("chatguru_error: ação não liberada na tela.");
        await chamarApi(creds, "dialog_execute", { chat_number: chatNumber, dialog_id: acao.dialogoId });
      },
    };
  },
};
