// O guardiao de webhooks: atende no lugar do CRM enquanto ele esta parado para
// a atualizacao, GUARDA o que chega por webhook e REENTREGA quando o CRM volta.
//
// ## Por que existe (PC-116, medido em 28/12/2026)
//
// O aviso de manutencao respondia 503 a tudo que nao era tela. Quem manda
// mensagem por webhook e desiste rapido (um provedor de atendimento tenta 3
// vezes em ~10 s e nao tenta mais) perdia a mensagem do cliente: 3 atualizacoes
// num dia, 13 a 16 minutos cada, 1 mensagem perdida confirmada contra o
// relatorio do provedor.
//
// ## O que ele faz, em uma frase por estado
//
//   CRM parado  → POST em /api/v1/webhooks/... e gravado em disco e recebe 200;
//                 o resto recebe o MESMO 503 de antes (JSON na API, pagina na tela).
//   CRM de pe   → toda conexao e repassada a ele, byte a byte (tunel TCP). Por
//                 isso o guardiao pode dividir o apelido de rede `app` com o CRM
//                 sem mostrar "estamos atualizando" a ninguem com o sistema no ar.
//   CRM voltou  → os guardados sao reentregues NA ORDEM, com metodo, caminho,
//                 cabecalhos e corpo originais. So sai da fila o que o CRM
//                 respondeu. Enquanto a fila nao esvazia, webhook novo que passa
//                 pelo guardiao entra no fim dela em vez de furar a ordem.
//   Fila vazia, CRM de pe e o kit avisou (`pode-sair`) → o processo termina, e
//                 o conteiner some sozinho (`--rm`).
//
// ⚠️ A ordem vale DENTRO da fila. Onde o proxy acha o CRM pelo apelido `app`, o
// Docker reveza entre o guardiao e o CRM: durante os segundos da reentrega, uma
// mensagem nova pode cair direto no CRM e passar a frente das guardadas.
//
// ## Modo so-entrega (GUARDIAO_SO_ENTREGA=1)
//
// Sem atender porta nenhuma: entrega o que sobrou na fila e sai. E o que o
// agente de atualizacao roda quando a fila ficou com item e nao ha guardiao de
// pe (o servidor reiniciou no meio, o CRM demorou mais que o prazo).
//
// ## O que ele NAO guarda, e por que
//
//   /api/v1/webhooks/cobranca/ — a assinatura do provedor de pagamento carrega
//   a hora do envio, e o CRM recusa aviso com mais de 5 minutos
//   (TOLERANCIA_DO_WEBHOOK_S, lib/cobranca/provedores/stripe.ts). Reentregar
//   depois de uma atualizacao de 15 minutos daria 401 — e, tendo respondido 200
//   aqui, o provedor nao tentaria de novo. Esses seguem recebendo 503: os
//   provedores de pagamento repetem por dias.
//
// ## Para onde ele fala
//
// So para o conteiner do CRM, pelo NOME dele, resolvido a CADA conexao — e so
// se o endereco resolvido estiver numa das redes do Docker que o kit informou
// (GUARDIAO_SUBREDES). Num servidor com dominio de busca no DNS, o nome de um
// conteiner parado pode resolver para um endereco de FORA; repassar ou
// reentregar para la vazaria texto de cliente e segredo de canal.
//
// ## LGPD e segredo
//
// A fila guarda texto de cliente e o caminho com o segredo do canal. Por isso:
// pasta 700, arquivo 600, apagado item a item depois da entrega, item com mais
// de 3 dias apagado, e NADA de caminho, cabecalho ou corpo no registro — so
// contagens e codigos de resposta.
//
// Sem dependencia nenhuma: roda com o `node` que ja esta na imagem do CRM.
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

const inteiro = (v, padrao) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : padrao;
};

const PORTA = inteiro(process.env.GUARDIAO_PORTA, 3000);
const APP_HOST = process.env.GUARDIAO_APP_HOST || "";
const APP_PORTA = inteiro(process.env.GUARDIAO_APP_PORTA, 3000);
const FILA = process.env.GUARDIAO_FILA || "";
const PAGINA = process.env.GUARDIAO_PAGINA || "";
const SO_ENTREGA = process.env.GUARDIAO_SO_ENTREGA === "1";
const SO_ENTREGA_MAX_MS = inteiro(process.env.GUARDIAO_SO_ENTREGA_MAX_MS, 4 * 60 * 1000);
const SONDA_MS = inteiro(process.env.GUARDIAO_SONDA_MS, 1000);
const CONEXAO_MS = inteiro(process.env.GUARDIAO_CONEXAO_MS, 1000);
const ESTAVEL_MS = inteiro(process.env.GUARDIAO_ESTAVEL_MS, 3000);
// O kit liga isto quando o CRM esta RODANDO na hora em que o guardiao sobe (o
// caso de toda atualizacao normal: ele sobe antes da pausa). Ai o guardiao tem
// de alcancar o CRM antes de assumir a porta — se nao alcanca, o nome ou a rede
// estao errados, ele nunca repassaria nada, e e melhor nao subir.
const EXIGE_APP = process.env.GUARDIAO_EXIGE_APP === "1";
const OCIOSA_MS = inteiro(process.env.GUARDIAO_OCIOSA_MS, 2000);
const SAIDA_MAX_MS = inteiro(process.env.GUARDIAO_SAIDA_MAX_MS, 120 * 1000);
const ENTREGA_MS = inteiro(process.env.GUARDIAO_ENTREGA_MS, 20000);
// Um item que o CRM derruba com erro passageiro sai da frente depois destas
// tentativas seguidas, para nao segurar os que vieram atras dele. Entrega que
// estoura o tempo conta por duas: ela ja segurou a fila por ENTREGA_MS.
// No modo so-entrega bastam duas: a passada se repete sozinha mais tarde.
const TENTATIVAS_SEGUIDAS = inteiro(process.env.GUARDIAO_TENTATIVAS_SEGUIDAS, SO_ENTREGA ? 2 : 6);
const ESPERAS_MS = (process.env.GUARDIAO_ESPERAS_MS || "1000,2000,5000,10000,20000").split(",").map((v) => inteiro(v, 1000));
const ADIADOS_MS = inteiro(process.env.GUARDIAO_ADIADOS_MS, 60000);
const PRAZO_MS = inteiro(process.env.GUARDIAO_PRAZO_MS, 60 * 60 * 1000);
// Recusa do CRM (3xx/4xx) so vale depois de conferida: um 401 ou 404 de um CRM
// que acabou de subir nao pode apagar uma mensagem que ja recebeu 200 aqui.
const RECUSA_TENTATIVAS = inteiro(process.env.GUARDIAO_RECUSA_TENTATIVAS, 3);
const RECUSA_MS = inteiro(process.env.GUARDIAO_RECUSA_MS, 2 * 60 * 1000);
// Guardiao esquecido de pe (a atualizacao morreu antes de avisar): com o CRM
// atendendo ha este tempo e a fila vazia, ele sai sozinho.
const SAIDA_SEM_AVISO_MS = inteiro(process.env.GUARDIAO_SAIDA_SEM_AVISO_MS, 10 * 60 * 1000);
const VALIDADE_MS = inteiro(process.env.GUARDIAO_VALIDADE_MS, 3 * 24 * 60 * 60 * 1000);
const MAX_CORPO = inteiro(process.env.GUARDIAO_MAX_CORPO, 4 * 1024 * 1024);
const MAX_SIMULTANEOS = inteiro(process.env.GUARDIAO_MAX_SIMULTANEOS, 16);
const MAX_FILA_BYTES = inteiro(process.env.GUARDIAO_MAX_FILA_BYTES, 256 * 1024 * 1024);
const MAX_FILA_ITENS = inteiro(process.env.GUARDIAO_MAX_FILA_ITENS, 20000);

const PREFIXO_GUARDADO = "/api/v1/webhooks/";
const PREFIXOS_FORA = ["/api/v1/webhooks/cobranca/"];
const JSON_DA_MANUTENCAO = '{"error":{"code":"maintenance","message":"atualizacao em andamento"}}';
const AVISO_DE_SAIDA = "pode-sair";

if (!APP_HOST || !FILA) {
  process.stderr.write("guardiao: faltam GUARDIAO_APP_HOST e GUARDIAO_FILA\n");
  process.exit(2);
}

// ── As redes em que o CRM pode estar ─────────────────────────────────────────
const paraNumero = (ip) => {
  const p = ip.split(".").map((v) => Number(v));
  if (p.length !== 4 || p.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) return null;
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
};
const lerSubredes = (texto) =>
  texto
    .split(/[\s,]+/)
    .map((cidr) => {
      const [base, bits] = cidr.split("/");
      const n = paraNumero(base ?? "");
      const b = inteiro(bits, 0);
      if (n === null || b < 1 || b > 32) return null;
      const mascara = b === 32 ? 0xffffffff : ~(0xffffffff >>> b) >>> 0;
      return { rede: (n & mascara) >>> 0, mascara };
    })
    .filter((s) => s !== null);
// Sem lista do kit, vale o que uma rede do Docker costuma ser: faixa privada.
const SUBREDES = lerSubredes(process.env.GUARDIAO_SUBREDES || "");
const PRIVADAS = lerSubredes("10.0.0.0/8 172.16.0.0/12 192.168.0.0/16");
function enderecoPermitido(ip) {
  const n = paraNumero(ip);
  if (n === null) return false;
  return (SUBREDES.length > 0 ? SUBREDES : PRIVADAS).some((s) => (n & s.mascara) >>> 0 === s.rede);
}

/** O `lookup` de toda conexao para o CRM: resolve o nome agora e so aceita endereco das redes do Docker. */
function procurar(nome, opcoes, retorno) {
  const cb = typeof opcoes === "function" ? opcoes : retorno;
  const todas = typeof opcoes === "object" && opcoes !== null && opcoes.all === true;
  dns.lookup(nome, { family: 4 }, (erro, endereco) => {
    if (erro) return cb(erro);
    if (!enderecoPermitido(endereco)) {
      const fora = new Error("endereco fora das redes do Docker");
      fora.code = "EFORADAREDE";
      return cb(fora);
    }
    return todas ? cb(null, [{ address: endereco, family: 4 }]) : cb(null, endereco, 4);
  });
}

// ── Registro: contagens e codigos. Nunca caminho, cabecalho ou corpo. ────────
const ARQ_REGISTRO = path.join(FILA, "guardiao.log");
const ARQ_ESTADO = path.join(FILA, SO_ENTREGA ? "estado-reentrega.txt" : "estado.txt");
function registrar(texto) {
  try {
    fs.appendFileSync(ARQ_REGISTRO, `${new Date().toISOString()} ${SO_ENTREGA ? "[reentrega] " : ""}${texto}\n`, { mode: 0o600 });
  } catch {
    // Registro e conveniencia: falhar em escrever nao pode derrubar quem guarda.
  }
}

const contagem = { guardados: 0, entregues: 0, recusados: 0, desistidos: 0, vencidos: 0 };
/** Fila ordenada (nomes de arquivo, que comecam pela hora de chegada). */
const fila = [];
/** Itens que sairam da frente: nome → { desde, recusas, primeiraRecusa }. */
const adiados = new Map();
const tentativas = new Map();
let bytesNaFila = 0;
let sequencia = 0;
let guardando = 0;
let appNoAr = false;
let noArDesde = 0;
let entregando = false;
let saindo = false;
let escutando = false;
let viuOCrm = false;
const inicio = Date.now();

function gravarEstado() {
  const linhas = [
    `guardados=${contagem.guardados}`,
    `entregues=${contagem.entregues}`,
    `recusados=${contagem.recusados}`,
    `desistidos=${contagem.desistidos}`,
    `vencidos=${contagem.vencidos}`,
    `pendentes=${fila.length + adiados.size}`,
    `app_no_ar=${appNoAr ? 1 : 0}`,
    `escutando=${escutando ? 1 : 0}`,
    `atualizado_em=${new Date().toISOString()}`,
  ];
  try {
    const tmp = `${ARQ_ESTADO}.tmp`;
    fs.writeFileSync(tmp, `${linhas.join("\n")}\n`, { mode: 0o600 });
    fs.renameSync(tmp, ARQ_ESTADO);
  } catch {
    // Idem ao registro.
  }
}

// ── Partida: a pasta tem de aceitar escrita, senao o kit cai no aviso antigo ─
try {
  fs.mkdirSync(FILA, { recursive: true, mode: 0o700 });
  const prova = path.join(FILA, `.prova-${process.pid}`);
  fs.writeFileSync(prova, "", { mode: 0o600 });
  fs.unlinkSync(prova);
} catch (e) {
  process.stderr.write(`guardiao: a pasta da fila nao aceita escrita (${e?.code ?? "erro"})\n`);
  process.exit(3);
}
try {
  if (fs.statSync(ARQ_REGISTRO).size > 1024 * 1024) fs.truncateSync(ARQ_REGISTRO, 0);
} catch {
  // Sem registro anterior: nada a aparar.
}

const ehItem = (nome) => /^\d{13}-\d{6}-[0-9a-f]{8}\.json$/.test(nome);
for (const nome of fs.readdirSync(FILA).sort()) {
  const inteiroDoNome = path.join(FILA, nome);
  if (nome.endsWith(".json.tmp")) {
    // Escrita interrompida: nunca recebeu 200, entao quem mandou tentou de novo.
    // (No modo so-entrega pode haver um guardiao escrevendo: nao se toca.)
    if (!SO_ENTREGA) fs.rmSync(inteiroDoNome, { force: true });
    continue;
  }
  if (!ehItem(nome)) continue;
  const chegada = Number(nome.slice(0, 13));
  if (Date.now() - chegada > VALIDADE_MS) {
    fs.rmSync(inteiroDoNome, { force: true });
    contagem.vencidos += 1;
    continue;
  }
  try {
    bytesNaFila += fs.statSync(inteiroDoNome).size;
    fila.push(nome);
  } catch {
    // Sumiu entre listar e medir.
  }
}
const PAGINA_HTML = (() => {
  try {
    return fs.readFileSync(PAGINA);
  } catch {
    return Buffer.from("<!doctype html><meta charset=utf-8><title>Atualizando</title><p>Estamos atualizando o sistema. Volte em alguns minutos.</p>");
  }
})();
registrar(`inicio pendentes=${fila.length} vencidos=${contagem.vencidos}`);
gravarEstado();

// ── O que e guardado ─────────────────────────────────────────────────────────
function ehGuardavel(metodo, alvo) {
  if (metodo !== "POST" || typeof alvo !== "string") return false;
  const caminho = alvo.split("?")[0];
  if (!caminho.startsWith(PREFIXO_GUARDADO)) return false;
  return !PREFIXOS_FORA.some((p) => caminho.startsWith(p));
}

function responder(res, status, tipo, corpo) {
  if (res.headersSent) return;
  res.writeHead(status, {
    "content-type": tipo,
    "content-length": Buffer.byteLength(corpo),
    connection: "close",
    ...(status === 503 ? { "retry-after": "30" } : {}),
  });
  res.end(corpo);
}
const responderManutencao = (res) => responder(res, 503, "application/json", JSON_DA_MANUTENCAO);

function guardar(req, res) {
  const declarado = inteiro(req.headers["content-length"], 0);
  if (declarado > MAX_CORPO || guardando >= MAX_SIMULTANEOS || fila.length + adiados.size >= MAX_FILA_ITENS || bytesNaFila >= MAX_FILA_BYTES) {
    // Nao cabe: o mesmo 503 de antes, e quem mandou decide se tenta de novo.
    req.resume();
    return responderManutencao(res);
  }
  guardando += 1;
  let contado = true;
  const liberar = () => {
    if (contado) guardando -= 1;
    contado = false;
  };
  const partes = [];
  let total = 0;
  let estourou = false;
  req.on("data", (p) => {
    if (estourou) return;
    total += p.length;
    if (total > MAX_CORPO) {
      estourou = true;
      partes.length = 0;
      liberar();
      responderManutencao(res);
      return;
    }
    partes.push(p);
  });
  req.on("error", liberar);
  req.on("close", liberar);
  req.on("end", () => {
    liberar();
    if (estourou) return;
    const item = JSON.stringify({
      v: 1,
      recebido_em: new Date().toISOString(),
      metodo: req.method,
      url: req.url,
      cabecalhos: req.rawHeaders,
      corpo: Buffer.concat(partes).toString("base64"),
    });
    sequencia += 1;
    const nome = `${String(Date.now()).padStart(13, "0")}-${String(sequencia % 1000000).padStart(6, "0")}-${crypto.randomBytes(4).toString("hex")}.json`;
    const destino = path.join(FILA, nome);
    const tmp = `${destino}.tmp`;
    try {
      const fd = fs.openSync(tmp, "wx", 0o600);
      try {
        fs.writeSync(fd, item);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, destino);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      registrar(`falha_ao_guardar codigo=${e?.code ?? "erro"}`);
      return responderManutencao(res);
    }
    try {
      // O nome novo tambem tem de sobreviver a uma queda de energia.
      const pasta = fs.openSync(FILA, "r");
      try {
        fs.fsyncSync(pasta);
      } finally {
        fs.closeSync(pasta);
      }
    } catch {
      // Sistema de arquivos que nao sincroniza pasta: o arquivo ja esta gravado.
    }
    // O 200 so sai DEPOIS de o arquivo existir com o nome final.
    fila.push(nome);
    bytesNaFila += Buffer.byteLength(item);
    contagem.guardados += 1;
    registrar(`guardado pendentes=${fila.length + adiados.size}`);
    gravarEstado();
    responder(res, 200, "application/json", '{"data":{"guardado":true}}');
    if (appNoAr) void entregar();
  });
}

// O servidor de dentro: so escuta em 127.0.0.1, e so recebe o que o roteador
// abaixo decidiu NAO repassar ao CRM.
const interno = http.createServer((req, res) => {
  if (ehGuardavel(req.method, req.url)) return guardar(req, res);
  req.resume();
  const caminho = (req.url || "/").split("?")[0];
  if (caminho.startsWith("/api/")) return responderManutencao(res);
  // 503, e nao 200: robo de monitoramento que recebe 200 nao avisa ninguem.
  return responder(res, 503, "text/html; charset=utf-8", PAGINA_HTML);
});
interno.on("clientError", (_e, sock) => sock.destroy());

// ── O roteador: uma decisao por conexao, olhando so a primeira linha ─────────
/** Conexoes abertas → { ultimo: instante do ultimo byte, esperando: o ultimo byte foi um pedido? } */
const conexoes = new Map();

// ⛔ A conexao de quem chama fica PAUSADA do primeiro pedaco ate este `pipe`.
// Solta antes disso, o que chegasse no intervalo (o resto de um corpo grande)
// era lido e jogado fora: pedido sem resposta e, no tunel, envio de arquivo
// travado. Quem a solta e o `pipe`, e so ele.
function ligar(cliente, destino, primeiro) {
  const fechar = () => {
    cliente.destroy();
    destino.destroy();
  };
  cliente.on("error", fechar);
  destino.on("error", fechar);
  cliente.on("close", () => destino.destroy());
  destino.on("close", () => cliente.destroy());
  cliente.on("data", () => conexoes.set(cliente, { ultimo: Date.now(), esperando: true }));
  destino.on("data", () => {
    if (conexoes.has(cliente)) conexoes.set(cliente, { ultimo: Date.now(), esperando: false });
  });
  destino.write(primeiro);
  cliente.pipe(destino);
  destino.pipe(cliente);
}

function paraDentro(cliente, primeiro) {
  const destino = net.connect({ host: "127.0.0.1", port: interno.address().port });
  destino.once("error", () => cliente.destroy());
  destino.once("connect", () => {
    if (cliente.destroyed) return destino.destroy();
    return ligar(cliente, destino, primeiro);
  });
}

function paraOApp(cliente, primeiro) {
  const destino = net.connect({ host: APP_HOST, port: APP_PORTA, lookup: procurar });
  let decidido = false;
  const desistir = () => {
    if (decidido) return;
    decidido = true;
    destino.destroy();
    // O CRM nao atendeu esta conexao: ela e tratada aqui, como com ele parado.
    if (!cliente.destroyed) paraDentro(cliente, primeiro);
  };
  const relogio = setTimeout(desistir, CONEXAO_MS);
  destino.once("error", () => {
    clearTimeout(relogio);
    desistir();
  });
  destino.once("connect", () => {
    clearTimeout(relogio);
    if (decidido || cliente.destroyed) return destino.destroy();
    decidido = true;
    return ligar(cliente, destino, primeiro);
  });
}

const servidor = net.createServer((cliente) => {
  conexoes.set(cliente, { ultimo: Date.now(), esperando: true });
  cliente.once("close", () => conexoes.delete(cliente));
  cliente.on("error", () => {});
  const mudo = setTimeout(() => cliente.destroy(), 15000);
  cliente.once("data", (primeiro) => {
    clearTimeout(mudo);
    // Pausada AQUI, no mesmo giro em que o primeiro pedaco chegou, e so solta
    // pelo `pipe` de `ligar`.
    cliente.pause();
    conexoes.set(cliente, { ultimo: Date.now(), esperando: true });
    const linha = primeiro.toString("latin1").split("\r\n", 1)[0];
    const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(linha);
    const guardavel = m !== null && ehGuardavel(m[1], m[2]);
    // Com a fila ainda por entregar, webhook novo entra no fim dela: e o que
    // mantem a ordem de chegada.
    if (!appNoAr || (guardavel && (fila.length > 0 || entregando))) paraDentro(cliente, primeiro);
    else paraOApp(cliente, primeiro);
  });
});

// ── A reentrega ──────────────────────────────────────────────────────────────
const SEM_REPASSE = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "expect", "content-length"]);

/**
 * 'ok'      → o CRM aceitou (2xx)
 * 'rede'    → nao chegou a conectar: o CRM esta fora, nao e culpa do item
 * 'http'    → o CRM respondeu erro passageiro (5xx/408/425/429) ou a conexao caiu no meio
 * 'tempo'   → conectou e o CRM nao respondeu no prazo
 * 'recusa'  → o CRM respondeu outro codigo (3xx/4xx)
 * 'invalido'→ o item nao pode ser lido ou montado: repetir nao cura
 */
function entregarUm(nome) {
  return new Promise((resolver) => {
    let item;
    try {
      item = JSON.parse(fs.readFileSync(path.join(FILA, nome), "utf8"));
      if (item?.v !== 1 || typeof item.url !== "string" || !Array.isArray(item.cabecalhos)) throw new Error("formato");
    } catch (e) {
      if (e?.code === "ENOENT") return resolver("ok");
      registrar("item_ilegivel");
      return resolver("invalido");
    }
    const corpo = Buffer.from(item.corpo ?? "", "base64");
    const cabecalhos = {};
    for (let i = 0; i + 1 < item.cabecalhos.length; i += 2) {
      const chave = String(item.cabecalhos[i]);
      if (SEM_REPASSE.has(chave.toLowerCase())) continue;
      const valor = String(item.cabecalhos[i + 1]);
      // Cabecalho repetido vira lista; o que veio uma vez segue como texto (o
      // `host`, por exemplo, o Node so aceita como texto).
      if (cabecalhos[chave] === undefined) cabecalhos[chave] = valor;
      else cabecalhos[chave] = [].concat(cabecalhos[chave], valor);
    }
    cabecalhos["content-length"] = String(corpo.length);
    let fim = false;
    let conectou = false;
    let estourouOTempo = false;
    const acabar = (r) => {
      if (fim) return undefined;
      fim = true;
      return resolver(r);
    };
    let req;
    const opcoes = { host: APP_HOST, port: APP_PORTA, lookup: procurar, method: item.metodo || "POST", path: item.url, headers: cabecalhos, agent: false, setHost: false, timeout: ENTREGA_MS };
    try {
      req = http.request(opcoes, aoResponder);
    } catch (e) {
      registrar(`item_invalido codigo=${e?.code ?? "erro"}`);
      return acabar("invalido");
    }
    req.on("socket", (s) => {
      if (s.connecting) {
        s.once("connect", () => {
          conectou = true;
        });
      } else {
        conectou = true;
      }
    });
    req.on("timeout", () => {
      estourouOTempo = true;
      req.destroy(new Error("tempo"));
    });
    req.on("error", (e) => {
      if (!conectou) return acabar("rede");
      // Conectou e nao terminou: o pedido pode ate ter chegado. Conta tentativa.
      registrar(`tentativa_falhou erro=${estourouOTempo ? "tempo" : (e?.code ?? "conexao")}`);
      return acabar(estourouOTempo ? "tempo" : "http");
    });
    req.end(corpo);
    function aoResponder(res) {
      res.resume();
      res.on("end", () => {
        const s = res.statusCode ?? 0;
        if (s >= 200 && s < 300) return acabar("ok");
        if (s === 408 || s === 425 || s === 429 || s >= 500) {
          registrar(`tentativa_falhou status=${s}`);
          return acabar("http");
        }
        registrar(`recusa status=${s}`);
        return acabar("recusa");
      });
      res.on("error", () => acabar("http"));
    }
    return undefined;
  });
}

function tirarDoDisco(nome) {
  const inteiroDoNome = path.join(FILA, nome);
  try {
    bytesNaFila = Math.max(0, bytesNaFila - fs.statSync(inteiroDoNome).size);
  } catch {
    // Ja nao estava la.
  }
  fs.rmSync(inteiroDoNome, { force: true });
  tentativas.delete(nome);
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

function adiar(nome, comRecusa) {
  adiados.set(nome, { desde: Date.now(), recusas: comRecusa ? 1 : 0, primeiraRecusa: comRecusa ? Date.now() : 0 });
  tentativas.delete(nome);
}

async function entregar() {
  if (entregando) return;
  entregando = true;
  let redeSeguidas = 0;
  try {
    while (appNoAr && fila.length > 0) {
      const nome = fila[0];
      let r = await entregarUm(nome).catch(() => "rede");
      if (r === "rede") {
        // CRM fora: nao e culpa do item, e a sonda decide quando tentar de novo.
        // Mas se a sonda insiste que ele esta de pe, isto nao pode girar para
        // sempre em cima do mesmo item.
        redeSeguidas += 1;
        if (redeSeguidas < 30) {
          await dormir(SONDA_MS);
          continue;
        }
        r = "http";
      }
      redeSeguidas = 0;
      if (r === "ok" || r === "invalido") {
        tirarDoDisco(nome);
        fila.shift();
        if (r === "ok") {
          contagem.entregues += 1;
          registrar(`entregue pendentes=${fila.length + adiados.size}`);
        } else {
          contagem.recusados += 1;
        }
        gravarEstado();
        continue;
      }
      if (r === "recusa") {
        // Nao segura a fila: sai da frente e e conferida de novo antes de valer.
        fila.shift();
        adiar(nome, true);
        gravarEstado();
        continue;
      }
      const t = (tentativas.get(nome) ?? 0) + (r === "tempo" ? 2 : 1);
      tentativas.set(nome, t);
      if (t >= TENTATIVAS_SEGUIDAS) {
        fila.shift();
        adiar(nome, false);
        registrar("adiado");
        gravarEstado();
        continue;
      }
      await dormir(ESPERAS_MS[Math.min(t - 1, ESPERAS_MS.length - 1)]);
    }
  } finally {
    entregando = false;
  }
}

let adiadosRodando = false;
async function tentarAdiados() {
  if (adiadosRodando || !appNoAr || entregando || fila.length > 0) return;
  adiadosRodando = true;
  try {
    for (const [nome, info] of [...adiados]) {
      if (!appNoAr) break;
      // No modo so-entrega, so a recusa e conferida de novo na mesma passada;
      // o que o CRM derrubou com erro fica para a passada seguinte.
      if (SO_ENTREGA && info.recusas === 0) continue;
      const r = await entregarUm(nome).catch(() => "rede");
      if (r === "ok" || r === "invalido") {
        tirarDoDisco(nome);
        adiados.delete(nome);
        if (r === "ok") contagem.entregues += 1;
        else contagem.recusados += 1;
      } else if (r === "recusa") {
        info.recusas += 1;
        if (info.primeiraRecusa === 0) info.primeiraRecusa = Date.now();
        if (info.recusas >= RECUSA_TENTATIVAS && Date.now() - info.primeiraRecusa >= RECUSA_MS) {
          // Conferida: o CRM recusaria a mesma coisa se estivesse de pe na hora.
          tirarDoDisco(nome);
          adiados.delete(nome);
          contagem.recusados += 1;
          registrar("recusado");
        }
      } else if (Date.now() - info.desde > PRAZO_MS) {
        // Fica no DISCO: o agente de atualizacao tenta de novo, ate a validade.
        adiados.delete(nome);
        contagem.desistidos += 1;
        registrar("desistido");
      }
      gravarEstado();
    }
  } finally {
    adiadosRodando = false;
  }
}

// ── A sonda e a saida ────────────────────────────────────────────────────────
// Uma busca de nome por vez. Com o CRM parado o nome do conteiner nao existe, e
// num servidor de DNS lento essa resposta pode demorar: sem esta trava as
// buscas se empilhariam, e a volta do CRM seria percebida com atraso.
let buscando = false;
function sondar() {
  if (buscando) return Promise.resolve(false);
  buscando = true;
  return new Promise((resolver) => {
    procurar(APP_HOST, {}, (erro, endereco) => {
      buscando = false;
      if (erro || !endereco) return resolver(false);
      const s = net.connect({ host: endereco, port: APP_PORTA });
      const fim = (v) => {
        clearTimeout(relogio);
        s.destroy();
        resolver(v);
      };
      const relogio = setTimeout(() => fim(false), CONEXAO_MS);
      s.once("connect", () => fim(true));
      s.once("error", () => fim(false));
      return undefined;
    });
  });
}

const livre = () => fila.length === 0 && adiados.size === 0 && !entregando && !adiadosRodando;

async function sair(motivo) {
  if (saindo) return;
  saindo = true;
  // Conexao que o proxy deixa aberta e parada, com a ultima resposta ja
  // entregue, nao esta no meio de nada: e fechada, como o proprio CRM fecha as
  // dele. A que mandou um pedido e ainda espera a resposta NAO e tocada — o
  // guardiao segue repassando ate ela terminar, por ate SAIDA_MAX_MS.
  const limite = Date.now() + SAIDA_MAX_MS;
  while (conexoes.size > 0 && Date.now() < limite) {
    for (const [cliente, c] of conexoes) {
      if (!c.esperando && Date.now() - c.ultimo >= OCIOSA_MS) cliente.destroy();
    }
    await dormir(100);
    if (!appNoAr || !livre()) {
      saindo = false;
      return;
    }
  }
  if (!appNoAr || !livre()) {
    saindo = false;
    return;
  }
  registrar(`saida motivo=${motivo} guardados=${contagem.guardados} entregues=${contagem.entregues} recusados=${contagem.recusados} desistidos=${contagem.desistidos}`);
  gravarEstado();
  process.exit(0);
}

let ultimoAdiados = 0;
async function volta() {
  const antes = appNoAr;
  const agora = await sondar();
  if (agora && !antes) noArDesde = Date.now();
  if (agora) viuOCrm = true;
  appNoAr = agora;
  if (agora !== antes) {
    registrar(agora ? "crm_no_ar" : "crm_fora");
    gravarEstado();
  }
  if (appNoAr && fila.length > 0) void entregar();
  if (appNoAr && adiados.size > 0 && Date.now() - ultimoAdiados >= ADIADOS_MS) {
    ultimoAdiados = Date.now();
    void tentarAdiados();
  }
  if (SO_ENTREGA) {
    if (livre() || Date.now() - inicio >= SO_ENTREGA_MAX_MS) {
      // O que nao foi entregue segue no disco para a proxima passada do agente.
      // Se o CRM estava de pe e mesmo assim sobrou, a culpa e do item: o kit
      // le esta marca e espera meia hora antes de tentar de novo.
      if (!livre() && viuOCrm) {
        try {
          fs.writeFileSync(path.join(FILA, "reentrega-espera"), "", { mode: 0o600 });
        } catch {
          // Sem a marca, a proxima batida so tenta mais cedo.
        }
      }
      registrar(`saida motivo=${livre() ? "fila_vazia" : "limite_de_tempo"} entregues=${contagem.entregues} recusados=${contagem.recusados} pendentes=${fila.length + adiados.size}`);
      gravarEstado();
      process.exit(0);
    }
    return;
  }
  if (appNoAr && livre() && !saindo) {
    const haQuanto = Date.now() - noArDesde;
    if (fs.existsSync(path.join(FILA, AVISO_DE_SAIDA))) {
      if (haQuanto >= ESTAVEL_MS) void sair("avisado");
    } else if (haQuanto >= SAIDA_SEM_AVISO_MS) {
      void sair("esquecido");
    }
  }
}

process.on("SIGTERM", () => {
  registrar("saida motivo=sigterm");
  process.exit(0);
});
process.on("uncaughtException", (e) => registrar(`erro_nao_tratado codigo=${e?.code ?? e?.name ?? "erro"}`));
process.on("unhandledRejection", () => registrar("promessa_rejeitada"));

function rodar() {
  const laco = async () => {
    try {
      await volta();
    } finally {
      setTimeout(laco, SONDA_MS);
    }
  };
  void laco();
}

async function alcancaOApp() {
  const fim = Date.now() + 2500;
  while (Date.now() < fim) {
    if (await sondar()) return true;
    await dormir(150);
  }
  return false;
}

if (SO_ENTREGA) {
  if (fila.length === 0) {
    registrar("saida motivo=nada_a_entregar");
    process.exit(0);
  }
  rodar();
} else {
  interno.listen(0, "127.0.0.1", async () => {
    if (EXIGE_APP && !(await alcancaOApp())) {
      registrar("recusa_de_subir motivo=crm_inalcancavel");
      process.stderr.write("guardiao: o CRM esta rodando e nao foi alcancado pelo nome do conteiner\n");
      process.exit(4);
    }
    servidor.listen(PORTA, () => {
      escutando = true;
      registrar("escutando");
      gravarEstado();
      rodar();
    });
  });
}
