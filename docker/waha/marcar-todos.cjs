/**
 * O "@all" DE VERDADE nas mensagens de grupo (PC-103).
 *
 * O WAHA 2026.11.1 troca `mentions: ["all"]` pela lista dos participantes e só:
 * o WhatsApp recebe uma menção escondida, sem destaque nenhum. O "@all" digitado
 * no celular leva outro sinal, `contextInfo.nonJidMentions = 1`, que a biblioteca
 * embutida no WAHA (Baileys) já sabe mandar pela opção `mentionAll` e que o WAHA
 * nunca liga. O upstream corrigiu isto no commit d633d48 (23/12/2026, #2445),
 * ainda sem versão publicada.
 *
 * Este arquivo é carregado ANTES do WAHA (`node --require`) e faz, em memória, o
 * mesmo que o commit: envio com `mentions: ["all"]` cujo texto ou legenda traz
 * "@all" sai com `mentionAll: true`. Nenhum arquivo do WAHA muda, e a imagem
 * segue a oficial (doutrina de packaging, item 4: não republicar o WAHA).
 *
 * REGRAS:
 *   - nunca derruba o WAHA: qualquer surpresa deixa tudo como o WAHA faz sozinho;
 *   - nunca escreve em stdout: o entrypoint do WAHA lê a saída de um `node -e`;
 *   - nunca registra número, grupo ou texto de mensagem.
 *
 * QUANDO REMOVER: ao subir o WAHA para uma versão com o d633d48, apague este
 * arquivo e o `command` do serviço `waha` no compose. Com os dois ligados nada
 * quebra: o resultado é o mesmo.
 */
/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS de propósito: roda dentro do WAHA, por `node --require`. */
"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const Module = require("node:module");

/** O WhatsApp só destaca o "@all" minúsculo (mesma régua do upstream). */
const TEM_ARROBA_ALL = /@all\b/;
const ENVIOS = ["sendText", "sendImage", "sendVideo", "sendFile"];

/** As listas que nasceram de `mentions: ["all"]` (e não de menções escolhidas a dedo). */
const listasDeTodos = new WeakSet();
/** Ligado só durante um envio que pediu para marcar todos. */
const envioMarcaTodos = new AsyncLocalStorage();

function avisar(frase) {
  try {
    process.stderr.write(`[crm] marcar todos: ${frase}\n`);
  } catch {
    // sem stderr não há o que fazer, e o WAHA segue
  }
}

/** O pedido marca o grupo inteiro E mostra o "@all" a quem lê? */
function pedeTodos(pedido) {
  if (!pedido || !Array.isArray(pedido.mentions) || !listasDeTodos.has(pedido.mentions)) return false;
  const texto = typeof pedido.text === "string" ? pedido.text : pedido.caption;
  return typeof texto === "string" && TEM_ARROBA_ALL.test(texto);
}

/** Troca os métodos da classe de sessão NOWEB. Lança se ela não for a que conhecemos. */
function ligar(Sessao) {
  const proto = Sessao.prototype;
  const originais = {};
  for (const nome of ["makeSocket", "resolveMentionsAll", ...ENVIOS]) {
    if (typeof proto[nome] !== "function") throw new Error(`a sessão não tem ${nome}`);
    originais[nome] = proto[nome];
  }

  proto.resolveMentionsAll = async function (...args) {
    const lista = await originais.resolveMentionsAll.apply(this, args);
    if (Array.isArray(lista)) listasDeTodos.add(lista);
    return lista;
  };

  for (const nome of ENVIOS) {
    proto[nome] = function (pedido, ...resto) {
      const enviar = () => originais[nome].call(this, pedido, ...resto);
      return pedeTodos(pedido) ? envioMarcaTodos.run(true, enviar) : enviar();
    };
  }

  proto.makeSocket = async function (...args) {
    const sock = await originais.makeSocket.apply(this, args);
    const mandar = sock && sock.sendMessage;
    if (typeof mandar !== "function") {
      avisar("a conexão veio diferente do esperado; segue sem o destaque");
      return sock;
    }
    sock.sendMessage = function (destino, conteudo, ...resto) {
      const marca = envioMarcaTodos.getStore() === true && conteudo && typeof conteudo === "object";
      return mandar.call(this, destino, marca ? { ...conteudo, mentionAll: true } : conteudo, ...resto);
    };
    return sock;
  };
}

const carregar = Module._load;
Module._load = function (pedido, ...resto) {
  const modulo = carregar.call(this, pedido, ...resto);
  if (typeof pedido !== "string" || !pedido.endsWith("session.noweb.core")) return modulo;
  try {
    // Num ciclo de imports a classe pode ainda não existir: espera a próxima vez.
    const Sessao = modulo && modulo.WhatsappSessionNoWebCore;
    if (typeof Sessao !== "function") return modulo;
    Module._load = carregar;
    ligar(Sessao);
    avisar("ligado");
  } catch (erro) {
    Module._load = carregar;
    avisar(`desligado (${erro && erro.message}); o WAHA segue como veio`);
  }
  return modulo;
};
