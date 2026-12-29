// Prova do guardiao de webhooks (PC-116) com sockets de verdade: sobe o
// guardiao como processo, um "CRM" de mentira em outra porta, e mede o que
// chega, em que ordem, e o que sobra no disco. Chamado por
// tests/shell/guardiao-de-webhooks.test.sh.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const GUARDIAO = path.resolve("hostgator-setup-kit/manutencao/guardiao.mjs");
const PAGINA = path.resolve("hostgator-setup-kit/manutencao/index.html");
const SEGREDO = "segredo-do-canal-XYZ";
const TEXTO = "texto-do-cliente-QWERTY";

let falhas = 0;
const diga = (m) => process.stdout.write(`${m}\n`);
const ok = (m) => diga(`  ✓ ${m}`);
const nao = (m, d = "") => {
  falhas += 1;
  diga(`  ✗ ${m}${d ? ` — ${d}` : ""}`);
};
const confere = (cond, m, d) => (cond ? ok(m) : nao(m, typeof d === "function" ? d() : d));
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
async function ate(fn, ms = 8000) {
  const fim = Date.now() + ms;
  while (Date.now() < fim) {
    if (await fn()) return true;
    await dormir(25);
  }
  return false;
}
const portaLivre = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });

function pedir(porta, { metodo = "GET", caminho = "/", cabecalhos = {}, corpo = "" } = {}) {
  return new Promise((resolver, rejeitar) => {
    const req = http.request({ host: "127.0.0.1", port: porta, method: metodo, path: caminho, headers: cabecalhos, agent: false }, (res) => {
      const partes = [];
      res.on("data", (p) => partes.push(p));
      res.on("end", () => resolver({ status: res.statusCode, cabecalhos: res.headers, corpo: Buffer.concat(partes).toString("utf8") }));
    });
    req.on("error", rejeitar);
    // Pedido sem resposta e um defeito a relatar, nao um teste pendurado.
    req.setTimeout(8000, () => req.destroy(new Error("sem resposta em 8 s")));
    req.end(corpo);
  });
}

/** O CRM de mentira: grava o que recebeu e responde o que `responder` mandar. */
function subirCrm(porta, responder = () => 200, atrasoMs = 0) {
  const recebidos = [];
  const srv = http.createServer((req, res) => {
    const partes = [];
    req.on("data", (p) => partes.push(p));
    req.on("end", async () => {
      const item = { metodo: req.method, url: req.url, cabecalhos: req.headers, corpo: Buffer.concat(partes).toString("utf8") };
      recebidos.push(item);
      if (atrasoMs) await dormir(atrasoMs);
      const status = responder(item, recebidos.length);
      res.writeHead(status, { "content-type": "application/json" });
      res.end('{"data":{"crm":true}}');
    });
  });
  return new Promise((r) => srv.listen(porta, "127.0.0.1", () => r({ recebidos, fechar: () => new Promise((f) => { srv.closeAllConnections?.(); srv.close(() => f()); }) })));
}

function subirGuardiao({ porta, portaDoApp, fila, extra = {} }) {
  const filho = spawn(process.execPath, [GUARDIAO], {
    env: {
      PATH: process.env.PATH,
      GUARDIAO_PORTA: String(porta),
      GUARDIAO_APP_HOST: "127.0.0.1",
      GUARDIAO_APP_PORTA: String(portaDoApp),
      GUARDIAO_FILA: fila,
      GUARDIAO_PAGINA: PAGINA,
      GUARDIAO_SONDA_MS: "40",
      GUARDIAO_CONEXAO_MS: "300",
      GUARDIAO_ESTAVEL_MS: "150",
      GUARDIAO_ESPERAS_MS: "30,30,30",
      GUARDIAO_ADIADOS_MS: "80",
      GUARDIAO_RECUSA_MS: "120",
      GUARDIAO_SUBREDES: "127.0.0.0/8",
      ...extra,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const estado = { saiu: null, erro: "" };
  filho.stderr.on("data", (d) => (estado.erro += d));
  filho.on("exit", (c) => (estado.saiu = c));
  return { filho, estado, matar: () => { if (estado.saiu === null) filho.kill("SIGKILL"); } };
}

const itens = (fila) => (fs.existsSync(fila) ? fs.readdirSync(fila).filter((n) => n.endsWith(".json")).sort() : []);
const valorDoEstado = (fila, chave) => {
  try {
    return (fs.readFileSync(path.join(fila, "estado.txt"), "utf8").match(new RegExp(`^${chave}=(.*)$`, "m")) || [])[1];
  } catch {
    return undefined;
  }
};
const WEBHOOK = `/api/v1/webhooks/channel/tok123/${SEGREDO}`;
const post = (porta, n, caminho = WEBHOOK, extra = {}) =>
  pedir(porta, { metodo: "POST", caminho, cabecalhos: { "content-type": "application/json", "x-assinatura": `sig-${n}`, "x-forwarded-for": "203.0.113.9", ...extra }, corpo: JSON.stringify({ n, texto: TEXTO }) });

const raiz = fs.mkdtempSync(path.join(os.tmpdir(), "guardiao-teste-"));
const vivos = [];
process.on("exit", () => {
  for (const g of vivos) g.matar();
  fs.rmSync(raiz, { recursive: true, force: true });
});
async function cenario(nome, extra = {}) {
  const fila = path.join(raiz, nome);
  const porta = await portaLivre();
  const portaDoApp = await portaLivre();
  const g = subirGuardiao({ porta, portaDoApp, fila, extra });
  vivos.push(g);
  const subiu = await ate(async () => {
    try {
      await pedir(porta, { caminho: "/_sonda" });
      return true;
    } catch {
      return false;
    }
  });
  if (!subiu) nao(`${nome}: o guardiao nao subiu`, g.estado.erro);
  return { fila, porta, portaDoApp, g };
}

// ─────────────────────────────────────────────────────────────────────────────
diga("caso 1 — CRM parado: webhook e guardado com 200; o resto segue 503");
{
  const { fila, porta, g } = await cenario("c1");
  const r = await post(porta, 1);
  confere(r.status === 200, "POST em /api/v1/webhooks/channel/... devolve 200", `status=${r.status}`);
  confere(itens(fila).length === 1, "e fica guardado em disco", `itens=${itens(fila).length}`);
  const api = await pedir(porta, { caminho: "/api/v1/leads" });
  confere(api.status === 503 && api.corpo.includes('"code":"maintenance"') && api.cabecalhos["retry-after"] === "30", "a API segue recebendo 503 em JSON, com Retry-After", `status=${api.status} corpo=${api.corpo.slice(0, 60)}`);
  const apiPost = await pedir(porta, { metodo: "POST", caminho: "/api/v1/system/agent", corpo: "{}" });
  confere(apiPost.status === 503 && itens(fila).length === 1, "POST fora de /webhooks/ NAO e guardado", `status=${apiPost.status} itens=${itens(fila).length}`);
  const tela = await pedir(porta, { caminho: "/app/inbox" });
  confere(tela.status === 503 && /<html/i.test(tela.corpo) && tela.cabecalhos["retry-after"] === "30", "a tela segue recebendo a pagina de aviso com 503", `status=${tela.status}`);
  const get = await pedir(porta, { caminho: WEBHOOK });
  confere(get.status === 503 && itens(fila).length === 1, "GET no caminho do webhook nao e guardado", `status=${get.status}`);
  const cobranca = await post(porta, 9, "/api/v1/webhooks/cobranca/stripe");
  confere(cobranca.status === 503 && itens(fila).length === 1, "⛔ webhook de cobranca NAO e guardado (assinatura com prazo de 5 min): segue 503", `status=${cobranca.status} itens=${itens(fila).length}`);
  const modoPasta = fs.statSync(fila).mode & 0o777;
  const modoItem = fs.statSync(path.join(fila, itens(fila)[0])).mode & 0o777;
  confere(modoPasta === 0o700 && modoItem === 0o600, "pasta 700 e arquivo 600", `pasta=${modoPasta.toString(8)} item=${modoItem.toString(8)}`);
  const registro = fs.readFileSync(path.join(fila, "guardiao.log"), "utf8") + fs.readFileSync(path.join(fila, "estado.txt"), "utf8");
  confere(!registro.includes(SEGREDO) && !registro.includes(TEXTO) && !registro.includes("tok123") && !registro.includes("sig-1"), "⛔ nem caminho, nem cabecalho, nem corpo no registro", registro.slice(0, 200));
  confere(valorDoEstado(fila, "guardados") === "1" && valorDoEstado(fila, "pendentes") === "1", "o estado conta 1 guardado e 1 pendente", `g=${valorDoEstado(fila, "guardados")} p=${valorDoEstado(fila, "pendentes")}`);
  g.matar();
}

diga("caso 2 — CRM volta: reentrega NA ORDEM, com caminho, cabecalhos e corpo originais; a fila esvazia e o guardiao sai");
{
  const { fila, porta, portaDoApp, g } = await cenario("c2");
  for (const n of [1, 2, 3]) await post(porta, n);
  confere(itens(fila).length === 3, "3 guardados com o CRM parado", `itens=${itens(fila).length}`);
  // O kit avisa que o CRM vai subir (manutencao_desce) ANTES do `up -d`.
  fs.writeFileSync(path.join(fila, "pode-sair"), "");
  await dormir(150);
  confere(g.estado.saiu === null, "⛔ CONTROLE: avisado, mas com o CRM fora, o guardiao NAO sai", `saiu=${g.estado.saiu}`);
  // A janela entre o aviso e o CRM responder (antes: 502) tambem e guardada.
  const naJanela = await post(porta, 4);
  confere(naJanela.status === 200 && itens(fila).length === 4, "POST entre o aviso descer e o CRM responder tambem e guardado", `status=${naJanela.status} itens=${itens(fila).length}`);
  const crm = await subirCrm(portaDoApp);
  const entregou = await ate(() => crm.recebidos.length === 4 && itens(fila).length === 0);
  confere(entregou, "os 4 chegaram ao CRM e a fila ficou vazia", () => `recebidos=${crm.recebidos.length} itens=${itens(fila).length}`);
  confere(crm.recebidos.map((r) => JSON.parse(r.corpo).n).join(",") === "1,2,3,4", "na ordem de chegada", () => crm.recebidos.map((r) => r.corpo).join("|"));
  const p = crm.recebidos[0] ?? { cabecalhos: {} };
  confere(p.metodo === "POST" && p.url === WEBHOOK, "mesmo metodo e mesmo caminho", `${p.metodo} ${p.url === WEBHOOK}`);
  confere(p.cabecalhos["x-assinatura"] === "sig-1" && p.cabecalhos["x-forwarded-for"] === "203.0.113.9" && p.cabecalhos["content-type"] === "application/json", "mesmos cabecalhos (assinatura e origem inclusive)", JSON.stringify(p.cabecalhos));
  confere(p.corpo === JSON.stringify({ n: 1, texto: TEXTO }), "mesmo corpo, byte a byte", p.corpo);
  const saiu = await ate(() => g.estado.saiu !== null);
  confere(saiu && g.estado.saiu === 0, "com o CRM de pe, a fila vazia e o aviso dado, o guardiao sai sozinho (codigo 0)", `saiu=${g.estado.saiu}`);
  confere(valorDoEstado(fila, "entregues") === "4" && valorDoEstado(fila, "pendentes") === "0", "o estado final diz 4 entregues, 0 pendentes", `e=${valorDoEstado(fila, "entregues")} p=${valorDoEstado(fila, "pendentes")}`);
  await crm.fechar();
}

diga("caso 3 — CRM de pe: o guardiao repassa tudo (ninguem ve o aviso com o sistema no ar)");
{
  const { fila, porta, portaDoApp, g } = await cenario("c3");
  const crm = await subirCrm(portaDoApp);
  await ate(() => valorDoEstado(fila, "app_no_ar") === "1");
  const tela = await pedir(porta, { caminho: "/app/inbox", cabecalhos: { cookie: "sessao=abc" } });
  confere(tela.status === 200 && tela.corpo.includes('"crm":true'), "a tela chega ao CRM, e a resposta e a DELE", `status=${tela.status}`);
  confere(crm.recebidos[0]?.cabecalhos.cookie === "sessao=abc", "com os cabecalhos de quem pediu", JSON.stringify(crm.recebidos[0]?.cabecalhos));
  const r = await post(porta, 1);
  confere(r.status === 200 && r.corpo.includes('"crm":true') && itens(fila).length === 0, "webhook com o CRM de pe e fila vazia vai direto ao CRM, sem passar pelo disco", `status=${r.status} itens=${itens(fila).length}`);
  await dormir(300);
  confere(g.estado.saiu === null, "⛔ CONTROLE: sem o aviso do kit, o guardiao NAO sai (e assim que ele segura a janela da atualizacao)", `saiu=${g.estado.saiu}`);
  g.matar();
  await crm.fechar();
}

diga("caso 4 — erro passageiro do CRM: tenta de novo e entrega UMA vez; recusa definitiva sai da fila");
{
  const { fila, porta, portaDoApp, g } = await cenario("c4");
  await post(porta, 1);
  await post(porta, 2);
  fs.writeFileSync(path.join(fila, "pode-sair"), "");
  // 1a tentativa do item 1: 500. Depois 200. O item 2 o CRM recusa (400).
  const crm = await subirCrm(portaDoApp, (item, vez) => (vez === 1 ? 500 : JSON.parse(item.corpo).n === 2 ? 400 : 200));
  await ate(() => g.estado.saiu !== null);
  const ns = crm.recebidos.map((r) => JSON.parse(r.corpo).n).join(",");
  confere(ns.startsWith("1,1,2"), "o 500 foi repetido ate o 200, e so entao veio o seguinte", ns);
  confere(crm.recebidos.filter((r) => JSON.parse(r.corpo).n === 2).length >= 3, "a recusa do CRM (400) so vale depois de conferida pelo menos 3 vezes", ns);
  confere(itens(fila).length === 0 && valorDoEstado(fila, "entregues") === "1" && valorDoEstado(fila, "recusados") === "1", "1 entregue, 1 recusado pelo CRM, fila vazia", `itens=${itens(fila).length} e=${valorDoEstado(fila, "entregues")} r=${valorDoEstado(fila, "recusados")}`);
  await crm.fechar();
}

diga("caso 5 — o CRM nao volta: os guardados ficam em disco, e o proximo guardiao reentrega");
{
  const { fila, porta, portaDoApp, g } = await cenario("c5");
  await post(porta, 1);
  await post(porta, 2);
  g.matar(); // a atualizacao morreu, o servidor reiniciou...
  await ate(() => g.estado.saiu !== null);
  confere(itens(fila).length === 2, "os 2 seguem no disco depois de o guardiao morrer", `itens=${itens(fila).length}`);
  fs.writeFileSync(path.join(fila, "x.json.tmp"), "pela metade");
  const crm = await subirCrm(portaDoApp);
  const porta2 = await portaLivre();
  const g2 = subirGuardiao({ porta: porta2, portaDoApp, fila });
  vivos.push(g2);
  const entregou = await ate(() => crm.recebidos.length === 2 && itens(fila).length === 0);
  confere(entregou && crm.recebidos.map((r) => JSON.parse(r.corpo).n).join(",") === "1,2", "o proximo guardiao entrega os dois, na ordem, com o CRM ja de pe", () => `recebidos=${crm.recebidos.length} itens=${itens(fila).length}`);
  confere(!fs.existsSync(path.join(fila, "x.json.tmp")), "escrita interrompida (.tmp) e descartada na partida", "");
  g2.matar();
  await crm.fechar();
  void porta;
}

diga("caso 6 — ordem: com a fila ainda por entregar, webhook novo entra no FIM dela");
{
  const { fila, porta, portaDoApp, g } = await cenario("c6");
  await post(porta, 1);
  await post(porta, 2);
  const crm = await subirCrm(portaDoApp, () => 200, 250);
  await ate(() => crm.recebidos.length >= 1);
  const r = await post(porta, 3); // chega no meio da entrega
  confere(r.status === 200 && r.corpo.includes('"guardado":true'), "o que chega no meio da entrega e guardado, nao fura a fila", r.corpo);
  await ate(() => crm.recebidos.length === 3 && itens(fila).length === 0);
  confere(crm.recebidos.map((x) => JSON.parse(x.corpo).n).join(",") === "1,2,3", "o CRM recebe 1,2,3", crm.recebidos.map((x) => x.corpo).join("|"));
  g.matar();
  await crm.fechar();
}

diga("caso 7 — item que o CRM derruba sempre sai da frente, os de tras passam, e ele fica em disco");
{
  const { fila, porta, portaDoApp, g } = await cenario("c7", { GUARDIAO_TENTATIVAS_SEGUIDAS: "3", GUARDIAO_PRAZO_MS: "200" });
  await post(porta, 1);
  await post(porta, 2);
  fs.writeFileSync(path.join(fila, "pode-sair"), "");
  const crm = await subirCrm(portaDoApp, (item) => (JSON.parse(item.corpo).n === 1 ? 500 : 200));
  const passou = await ate(() => crm.recebidos.some((r) => JSON.parse(r.corpo).n === 2));
  confere(passou, "o item 2 foi entregue mesmo com o 1 falhando sempre", "");
  await ate(() => g.estado.saiu !== null);
  confere(itens(fila).length === 1 && valorDoEstado(fila, "desistidos") === "1", "depois do prazo o guardiao desiste do item 1 e ele FICA em disco para a proxima vez", `itens=${itens(fila).length} d=${valorDoEstado(fila, "desistidos")}`);
  await crm.fechar();
}

diga("caso 8 — limites: corpo grande demais e item vencido");
{
  const fila = path.join(raiz, "c8");
  fs.mkdirSync(fila, { recursive: true, mode: 0o700 });
  const velho = `${String(Date.now() - 8 * 24 * 3600 * 1000).padStart(13, "0")}-000001-0a0b0c0d.json`;
  fs.writeFileSync(path.join(fila, velho), "{}");
  const porta = await portaLivre();
  const portaDoApp = await portaLivre();
  const g = subirGuardiao({ porta, portaDoApp, fila, extra: { GUARDIAO_MAX_CORPO: "64" } });
  vivos.push(g);
  await ate(async () => { try { await pedir(porta, { caminho: "/_s" }); return true; } catch { return false; } });
  confere(!fs.existsSync(path.join(fila, velho)) && valorDoEstado(fila, "vencidos") === "1", "item com mais de 7 dias e apagado na partida (dado de cliente nao fica para sempre)", "");
  const grande = await pedir(porta, { metodo: "POST", caminho: WEBHOOK, corpo: "x".repeat(500) }).catch((e) => ({ status: 0, erro: String(e) }));
  confere(grande.status === 503 && itens(fila).length === 0, "corpo acima do limite recebe o 503 de sempre e nao e guardado", `status=${grande.status} itens=${itens(fila).length}`);
  g.matar();
}

diga("caso 9 — sem pasta gravavel o guardiao se recusa a subir (o kit cai no aviso antigo)");
{
  const arquivo = path.join(raiz, "nao-e-pasta");
  fs.writeFileSync(arquivo, "");
  const g = subirGuardiao({ porta: await portaLivre(), portaDoApp: await portaLivre(), fila: path.join(arquivo, "fila") });
  vivos.push(g);
  await ate(() => g.estado.saiu !== null);
  confere(g.estado.saiu !== null && g.estado.saiu !== 0, "sai com codigo diferente de zero", `saiu=${g.estado.saiu}`);
}

diga("caso 10 — corpo enviado em pedacos (sem tamanho declarado) e guardado e reentregue inteiro");
{
  const { fila, porta, portaDoApp, g } = await cenario("c10");
  const r = await new Promise((resolver, rejeitar) => {
    const req = http.request({ host: "127.0.0.1", port: porta, method: "POST", path: WEBHOOK, headers: { "content-type": "application/x-www-form-urlencoded" }, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolver(res.statusCode));
    });
    req.on("error", rejeitar);
    req.write("celular=5500900000001&");
    req.write("texto_mensagem=ol%C3%A1+mundo");
    req.end();
  });
  confere(r === 200 && itens(fila).length === 1, "guardado com 200", `status=${r} itens=${itens(fila).length}`);
  const crm = await subirCrm(portaDoApp);
  await ate(() => crm.recebidos.length === 1);
  const p = crm.recebidos[0] ?? { cabecalhos: {} };
  confere(p.corpo === "celular=5500900000001&texto_mensagem=ol%C3%A1+mundo", "o corpo chega inteiro ao CRM", p.corpo);
  confere(p.cabecalhos["content-length"] === String(Buffer.byteLength(p.corpo ?? "")) && p.cabecalhos["transfer-encoding"] === undefined && p.cabecalhos["content-type"] === "application/x-www-form-urlencoded", "com o tamanho certo e o tipo original", JSON.stringify(p.cabecalhos));
  g.matar();
  await crm.fechar();
}

diga("caso 11 — conexao ociosa que o proxy deixa aberta nao segura a saida do guardiao");
{
  const { fila, porta, portaDoApp, g } = await cenario("c11", { GUARDIAO_OCIOSA_MS: "150" });
  const crm = await subirCrm(portaDoApp);
  await ate(() => valorDoEstado(fila, "app_no_ar") === "1");
  const agente = new http.Agent({ keepAlive: true });
  const status = await new Promise((resolver, rejeitar) => {
    http
      .get({ host: "127.0.0.1", port: porta, path: "/app", agent: agente }, (res) => {
        res.resume();
        res.on("end", () => resolver(res.statusCode));
      })
      .on("error", rejeitar);
  });
  confere(status === 200, "pedido atendido pelo CRM numa conexao que fica aberta", `status=${status}`);
  fs.writeFileSync(path.join(fila, "pode-sair"), "");
  const saiu = await ate(() => g.estado.saiu !== null, 5000);
  confere(saiu && g.estado.saiu === 0, "o guardiao sai em poucos segundos mesmo com a conexao ociosa aberta", `saiu=${g.estado.saiu}`);
  agente.destroy();
  await crm.fechar();
}

diga("caso 12 — ⛔ com o CRM rodando na partida, o guardiao so assume a porta se ALCANCA o CRM");
{
  // Nome ou rede errados: ele nunca repassaria nada e mostraria o aviso com o
  // sistema no ar. Melhor nao subir — o kit cai no aviso antigo.
  const fila = path.join(raiz, "c12a");
  const g = subirGuardiao({ porta: await portaLivre(), portaDoApp: await portaLivre(), fila, extra: { GUARDIAO_EXIGE_APP: "1" } });
  vivos.push(g);
  await ate(() => g.estado.saiu !== null, 6000);
  confere(g.estado.saiu === 4, "CRM inalcancavel → sai com codigo 4", `saiu=${g.estado.saiu}`);
  confere(valorDoEstado(fila, "escutando") !== "1", "e nunca chegou a dizer que estava escutando", `escutando=${valorDoEstado(fila, "escutando")}`);
  const fila2 = path.join(raiz, "c12b");
  const portaDoApp = await portaLivre();
  const crm = await subirCrm(portaDoApp);
  const g2 = subirGuardiao({ porta: await portaLivre(), portaDoApp, fila: fila2, extra: { GUARDIAO_EXIGE_APP: "1" } });
  vivos.push(g2);
  const escutou = await ate(() => valorDoEstado(fila2, "escutando") === "1");
  confere(escutou && g2.estado.saiu === null, "CRM alcancado → assume a porta e grava escutando=1 (a prova que o kit espera)", `escutando=${valorDoEstado(fila2, "escutando")} saiu=${g2.estado.saiu}`);
  g2.matar();
  await crm.fechar();
}

diga("caso 13 — ⛔ corpo GRANDE (300 KB) com o CRM parado: guardado inteiro e reentregue inteiro");
{
  // Achado da revisao independente: o roteador soltava a conexao antes de liga-la
  // ao destino, e tudo que chegava nesse intervalo se perdia. Corpo de 64 KB ou
  // mais ficava sem resposta e sem item guardado.
  const { fila, porta, portaDoApp, g } = await cenario("c13");
  const grande = "A".repeat(300 * 1024);
  const r = await pedir(porta, { metodo: "POST", caminho: WEBHOOK, cabecalhos: { "content-type": "text/plain" }, corpo: grande }).catch((e) => ({ status: 0, corpo: String(e) }));
  confere(r.status === 200 && itens(fila).length === 1, "300 KB: 200 e guardado", `status=${r.status} itens=${itens(fila).length}`);
  const crm = await subirCrm(portaDoApp);
  await ate(() => crm.recebidos.length === 1);
  confere(crm.recebidos[0]?.corpo === grande, "o CRM recebe os 300 KB, byte a byte", `tamanho=${crm.recebidos[0]?.corpo.length}`);
  g.matar();
  await crm.fechar();
}

diga("caso 14 — ⛔ envio grande (2 MB) pelo tunel, com o CRM de pe");
{
  const { fila, porta, portaDoApp, g } = await cenario("c14");
  const crm = await subirCrm(portaDoApp);
  await ate(() => valorDoEstado(fila, "app_no_ar") === "1");
  const arquivo = "B".repeat(2 * 1024 * 1024);
  const r = await Promise.race([pedir(porta, { metodo: "POST", caminho: "/api/v1/uploads", cabecalhos: { "content-type": "application/octet-stream" }, corpo: arquivo }), dormir(6000).then(() => ({ status: 0, corpo: "sem resposta em 6 s" }))]);
  confere(r.status === 200 && crm.recebidos[0]?.corpo.length === arquivo.length, "os 2 MB chegam inteiros ao CRM e a resposta volta", `status=${r.status} recebido=${crm.recebidos[0]?.corpo.length}`);
  g.matar();
  await crm.fechar();
}

diga("caso 15 — ⛔ item que o CRM nunca responde nao prende a fila");
{
  // Achado da revisao independente: tempo esgotado era tratado como CRM fora e
  // nao contava tentativa — o mesmo item era reenviado para sempre.
  const { fila, porta, portaDoApp, g } = await cenario("c15", { GUARDIAO_ENTREGA_MS: "150", GUARDIAO_TENTATIVAS_SEGUIDAS: "4", GUARDIAO_ADIADOS_MS: "5000" });
  await post(porta, 1);
  await post(porta, 2);
  const recebidos = [];
  const srv = http.createServer((req, res) => {
    const partes = [];
    req.on("data", (p) => partes.push(p));
    req.on("end", () => {
      const n = JSON.parse(Buffer.concat(partes).toString("utf8")).n;
      recebidos.push(n);
      if (n === 1) return; // nunca responde
      res.writeHead(200);
      res.end("{}");
    });
  });
  await new Promise((r) => srv.listen(portaDoApp, "127.0.0.1", r));
  const passou = await ate(() => recebidos.includes(2), 6000);
  confere(passou, "o item 2 chega ao CRM mesmo com o 1 sem resposta", `recebidos=${recebidos.join(",")}`);
  const novo = await post(porta, 3);
  await ate(() => recebidos.includes(3), 3000);
  confere(novo.status === 200 && recebidos.includes(3), "e mensagem nova continua chegando ao CRM", `status=${novo.status} recebidos=${recebidos.join(",")}`);
  const antes = recebidos.filter((n) => n === 1).length;
  confere(antes <= 3, "o item sem resposta nao e reenviado sem parar", `reenvios=${antes}`);
  confere(itens(fila).length === 1, "e continua no disco (nao foi apagado sem ter sido entregue)", `itens=${itens(fila).length}`);
  g.matar();
  srv.closeAllConnections?.();
  srv.close();
}

diga("caso 16 — pedido que o CRM ainda esta respondendo nao e cortado pela saida do guardiao");
{
  const { fila, porta, portaDoApp, g } = await cenario("c16", { GUARDIAO_OCIOSA_MS: "100" });
  const crm = await subirCrm(portaDoApp, () => 200, 1200);
  await ate(() => valorDoEstado(fila, "app_no_ar") === "1");
  const emCurso = pedir(porta, { caminho: "/app/relatorio-lento" }).catch((e) => ({ status: 0, corpo: String(e) }));
  await ate(() => crm.recebidos.length === 1);
  fs.writeFileSync(path.join(fila, "pode-sair"), "");
  const r = await emCurso;
  confere(r.status === 200, "o pedido lento termina com a resposta do CRM", `status=${r.status} ${r.corpo.slice(0, 60)}`);
  const saiu = await ate(() => g.estado.saiu !== null, 5000);
  confere(saiu && g.estado.saiu === 0, "e so depois o guardiao sai", `saiu=${g.estado.saiu}`);
  await crm.fechar();
}

diga("caso 17 — recusa passageira na subida do CRM (404 e depois 200) NAO apaga a mensagem");
{
  const { fila, porta, portaDoApp, g } = await cenario("c17");
  await post(porta, 1);
  fs.writeFileSync(path.join(fila, "pode-sair"), "");
  const crm = await subirCrm(portaDoApp, (_item, vez) => (vez === 1 ? 404 : 200));
  await ate(() => g.estado.saiu !== null);
  confere(crm.recebidos.length === 2 && valorDoEstado(fila, "entregues") === "1" && valorDoEstado(fila, "recusados") === "0", "o 404 foi tentado de novo e a mensagem foi entregue", `recebidos=${crm.recebidos.length} e=${valorDoEstado(fila, "entregues")} r=${valorDoEstado(fila, "recusados")}`);
  await crm.fechar();
}

diga("caso 18 — modo so-entrega (o agente o usa quando sobrou fila): entrega e sai, sem atender porta nenhuma");
{
  const { fila, porta, g } = await cenario("c18");
  await post(porta, 1);
  await post(porta, 2);
  g.matar();
  await ate(() => g.estado.saiu !== null);
  const portaDoApp = await portaLivre();
  const crm = await subirCrm(portaDoApp);
  const portaQueNaoAbre = await portaLivre();
  const so = subirGuardiao({ porta: portaQueNaoAbre, portaDoApp, fila, extra: { GUARDIAO_SO_ENTREGA: "1" } });
  vivos.push(so);
  await ate(() => so.estado.saiu !== null, 6000);
  confere(so.estado.saiu === 0 && crm.recebidos.map((r) => JSON.parse(r.corpo).n).join(",") === "1,2" && itens(fila).length === 0, "entrega os dois na ordem, esvazia a fila e sai com 0", `saiu=${so.estado.saiu} recebidos=${crm.recebidos.length} itens=${itens(fila).length}`);
  const abriu = await pedir(portaQueNaoAbre, { caminho: "/" }).then(() => true, () => false);
  confere(!abriu, "e nunca abriu a porta de atendimento", "");
  await crm.fechar();
  // Sem o CRM: nao entrega nada, nao apaga nada, e sai sozinho no limite de tempo.
  await post((await cenario("c18b")).porta, 7);
  const filaB = path.join(raiz, "c18b");
  vivos[vivos.length - 1].matar();
  const soB = subirGuardiao({ porta: await portaLivre(), portaDoApp: await portaLivre(), fila: filaB, extra: { GUARDIAO_SO_ENTREGA: "1", GUARDIAO_SO_ENTREGA_MAX_MS: "400" } });
  vivos.push(soB);
  await ate(() => soB.estado.saiu !== null, 6000);
  confere(soB.estado.saiu === 0 && itens(filaB).length === 1, "com o CRM fora, o item fica no disco e o processo termina no limite de tempo", `saiu=${soB.estado.saiu} itens=${itens(filaB).length}`);
}

diga("caso 18c — so-entrega com item que o CRM derruba sempre: poucas tentativas, item no disco e marca de espera");
{
  const { porta, g } = await cenario("c18c");
  await post(porta, 1);
  g.matar();
  await ate(() => g.estado.saiu !== null);
  const filaC = path.join(raiz, "c18c");
  const portaDoApp = await portaLivre();
  const crm = await subirCrm(portaDoApp, () => 500);
  const so = subirGuardiao({ porta: await portaLivre(), portaDoApp, fila: filaC, extra: { GUARDIAO_SO_ENTREGA: "1", GUARDIAO_SO_ENTREGA_MAX_MS: "700" } });
  vivos.push(so);
  await ate(() => so.estado.saiu !== null, 6000);
  confere(so.estado.saiu === 0 && itens(filaC).length === 1, "sai no limite e o item continua no disco", `saiu=${so.estado.saiu} itens=${itens(filaC).length}`);
  confere(crm.recebidos.length === 2, "so 2 tentativas nesta passada (a proxima e de outra batida)", `tentativas=${crm.recebidos.length}`);
  confere(fs.existsSync(path.join(filaC, "reentrega-espera")), "e deixa a marca que faz o kit esperar meia hora", "");
  await crm.fechar();
}

diga("caso 19 — ⛔ endereco fora da rede do Docker e recusado (o nome nao pode resolver para fora)");
{
  // Num servidor com dominio de busca no DNS, o nome do conteiner parado pode
  // resolver para um endereco de FORA. Repassar ou reentregar para la vazaria
  // texto de cliente e segredo de canal.
  const fila = path.join(raiz, "c19");
  const portaDoApp = await portaLivre();
  const crm = await subirCrm(portaDoApp);
  const g = subirGuardiao({ porta: await portaLivre(), portaDoApp, fila, extra: { GUARDIAO_EXIGE_APP: "1", GUARDIAO_SUBREDES: "10.99.0.0/16" } });
  vivos.push(g);
  await ate(() => g.estado.saiu !== null, 6000);
  confere(g.estado.saiu === 4 && crm.recebidos.length === 0, "CRM de pe num endereco fora das redes permitidas → o guardiao nao o reconhece e nao sobe", `saiu=${g.estado.saiu} recebidos=${crm.recebidos.length}`);
  await crm.fechar();
}

diga(falhas === 0 ? "✓ guardiao-de-webhooks: ok" : `✗ guardiao-de-webhooks: ${falhas} falha(s)`);
process.exit(falhas === 0 ? 0 : 1);
