/**
 * O "@all" de verdade nos grupos (PC-103): o preload `docker/waha/marcar-todos.cjs`
 * e o `command` do serviço `waha` que o carrega.
 *
 * O que está em jogo é maior que a marcação: um `--require` que falha MATA o Node
 * na partida, e isso seria todo WhatsApp por QR da instalação fora do ar. Por isso
 * o comando do compose é EXECUTADO aqui, com o arquivo bom, ausente e quebrado.
 *
 * A classe falsa abaixo tem a forma da `WhatsappSessionNoWebCore` do WAHA 2026.11.1
 * (dist/core/engines/noweb/session.noweb.core.js). Ao subir a versão do WAHA,
 * confira na fonte se os nomes continuam, ou se o conserto já veio (d633d48).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const RAIZ = path.resolve(__dirname, "../..");
const PRELOAD = path.join(RAIZ, "docker/waha/marcar-todos.cjs");
const COMPOSE = readFileSync(path.join(RAIZ, "docker-compose.prod.yml"), "utf8");

let pasta = "";
beforeAll(() => {
  pasta = mkdtempSync(path.join(tmpdir(), "marcar-todos-"));
});
afterAll(() => rmSync(pasta, { recursive: true, force: true }));

/** O WAHA de mentira: a sessão guarda o que mandaria ao WhatsApp. */
const SESSAO = `
class WhatsappSessionNoWebCore {
  async conectar() { this.saiu = []; this.sock = await this.makeSocket(); }
  async makeSocket() { return { sendMessage: async (para, conteudo, opcoes) => { this.saiu.push({ para, conteudo, opcoes }); return "ok"; } }; }
  async resolveMentionsAll() { return ["1@lid", "2@lid"]; }
  async sendText(r) { return this.sock.sendMessage(r.chatId, { text: r.text, mentions: r.mentions }, { a: 1 }); }
  async sendImage(r) { return this.sock.sendMessage(r.chatId, { image: 1, caption: r.caption, mentions: r.mentions }, {}); }
  async sendVideo(r) { return this.sock.sendMessage(r.chatId, { video: 1, caption: r.caption, mentions: r.mentions }, {}); }
  async sendFile(r) { return this.sock.sendMessage(r.chatId, { document: 1, caption: r.caption, mentions: r.mentions }, {}); }
}
exports.WhatsappSessionNoWebCore = WhatsappSessionNoWebCore;
`;

/** Roda `roteiro` num Node com o preload e devolve o que saiu, o stdout e o stderr. */
function rodar(sessao: string, roteiro: string): { json: unknown; stderr: string } {
  const dir = mkdtempSync(path.join(pasta, "waha-"));
  writeFileSync(path.join(dir, "session.noweb.core.js"), sessao);
  const saida = path.join(dir, "saida.json");
  writeFileSync(
    path.join(dir, "main.js"),
    `const m = require("./session.noweb.core");
     (async () => { const r = await (async () => { ${roteiro} })(); require("fs").writeFileSync(${JSON.stringify(saida)}, JSON.stringify(r)); })();`,
  );
  const r = spawnSync(process.execPath, ["--require", PRELOAD, path.join(dir, "main.js")], { encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  // O entrypoint do WAHA lê o stdout de um `node -e`: nada nosso pode aparecer ali.
  expect(r.stdout).toBe("");
  return { json: JSON.parse(readFileSync(saida, "utf8")), stderr: r.stderr };
}

const ABRIR = "const s = new m.WhatsappSessionNoWebCore(); await s.conectar(); const todos = () => s.resolveMentionsAll('g');";

describe("o preload liga o sinal do @all só quando o CRM pediu para marcar todos", () => {
  it("texto, imagem, vídeo e documento com @all: sai com mentionAll e a lista continua junto", () => {
    const { json, stderr } = rodar(
      SESSAO,
      `${ABRIR}
       await s.sendText({ chatId: "g@g.us", text: "Bom dia\\n\\n@all", mentions: await todos() });
       for (const f of ["sendImage", "sendVideo", "sendFile"]) await s[f]({ chatId: "g@g.us", caption: "@all", mentions: await todos() });
       return s.saiu;`,
    );
    const saiu = json as Array<{ para: string; conteudo: Record<string, unknown>; opcoes: unknown }>;
    expect(saiu).toHaveLength(4);
    for (const e of saiu) expect(e.conteudo).toMatchObject({ mentionAll: true, mentions: ["1@lid", "2@lid"] });
    expect(saiu[0]).toMatchObject({ para: "g@g.us", conteudo: { text: "Bom dia\n\n@all" }, opcoes: { a: 1 } });
    expect(stderr).toBe("[crm] marcar todos: ligado\n");
  });

  it("qualquer outro envio sai igual ao do WAHA, mesmo ao lado de um que marca todos", () => {
    const { json } = rodar(
      SESSAO,
      `${ABRIR}
       await s.sendText({ chatId: "5@c.us", text: "oi" });
       await s.sendText({ chatId: "5@c.us", text: "@all oi" });
       await s.sendText({ chatId: "g@g.us", text: "@all oi", mentions: ["55@c.us"] });
       await s.sendText({ chatId: "g@g.us", text: "oi", mentions: await todos() });
       await s.sendText({ chatId: "g@g.us", text: "oi @allan", mentions: await todos() });
       await s.sendImage({ chatId: "g@g.us", mentions: await todos() });
       const lista = await todos();
       await Promise.all([
         s.sendText({ chatId: "g@g.us", text: "@all", mentions: lista }),
         s.sendText({ chatId: "5@c.us", text: "ao mesmo tempo" }),
       ]);
       return s.saiu.map((e) => [e.conteudo.text ?? null, "mentionAll" in e.conteudo]);`,
    );
    expect(json).toEqual([
      ["oi", false],
      ["@all oi", false],
      ["@all oi", false],
      ["oi", false],
      ["oi @allan", false],
      [null, false],
      ["@all", true],
      ["ao mesmo tempo", false],
    ]);
  });

  it("WAHA diferente do que conhecemos: avisa e deixa tudo como veio", () => {
    const { json, stderr } = rodar(
      SESSAO.replace("async resolveMentionsAll()", "async outroNome()"),
      `const s = new m.WhatsappSessionNoWebCore(); await s.conectar();
       await s.sendText({ chatId: "g@g.us", text: "@all", mentions: ["1@lid"] });
       return s.saiu.map((e) => e.conteudo);`,
    );
    expect(json).toEqual([{ text: "@all", mentions: ["1@lid"] }]);
    expect(stderr).toMatch(/desligado \(a sessão não tem resolveMentionsAll\)/);
  });
});

describe("o command do serviço waha nunca impede o WhatsApp de subir", () => {
  /** O script do `command`, como o contêiner o recebe (`$$` vira `$`), com as pastas trocadas. */
  function subir(opcoes: { arquivo: "bom" | "ausente" | "quebrado"; env?: Record<string, string> }): string {
    const bloco = /^ {4}command:\n {6}- \/bin\/sh\n {6}- -c\n {6}- \|\n((?: {8}.*\n)+)/m.exec(COMPOSE);
    expect(bloco, "o command do waha mudou de forma: atualize este teste").not.toBeNull();
    const dir = mkdtempSync(path.join(pasta, "command-"));
    const extra = path.join(dir, "crm", "marcar-todos.cjs");
    mkdirSync(path.dirname(extra));
    if (opcoes.arquivo !== "ausente") writeFileSync(extra, opcoes.arquivo === "bom" ? readFileSync(PRELOAD) : "isto não é {{ código");
    const entrada = path.join(dir, "entrypoint.sh");
    // Igual ao do WAHA: um `node -e` cuja saída é lida, e depois o programa.
    writeFileSync(entrada, '#!/bin/sh\nn=$(node -e "console.log(7)") || n=falhou\nnode -e "process.stdout.write(\\"subiu $n \\" + (process.env.NODE_OPTIONS || \\"\\"))"\n');
    chmodSync(entrada, 0o755);
    const script = bloco![1]!
      .replace(/^ {8}/gm, "")
      .replaceAll("$$", "$")
      .replace("/opt/crm/marcar-todos.cjs", extra)
      .replace("/entrypoint.sh", entrada);
    const env = { PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`, NODE_OPTIONS: "--max-old-space-size=512", ...opcoes.env };
    return execFileSync("/bin/sh", ["-c", script], { encoding: "utf8", env: env as unknown as NodeJS.ProcessEnv }).replace(extra, "EXTRA");
  }

  it("arquivo no lugar: sobe com o preload e mantém as opções que a imagem já trazia", () => {
    expect(subir({ arquivo: "bom" })).toBe("subiu 7 --max-old-space-size=512 --require EXTRA");
  });

  it("arquivo ausente, quebrado ou desligado no .env: sobe como a imagem veio", () => {
    expect(subir({ arquivo: "ausente" })).toBe("subiu 7 --max-old-space-size=512");
    expect(subir({ arquivo: "quebrado" })).toBe("subiu 7 --max-old-space-size=512");
    expect(subir({ arquivo: "bom", env: { WAHA_MARCAR_TODOS: "off" } })).toBe("subiu 7 --max-old-space-size=512");
  });

  it("a pasta montada é a do repositório, só leitura, no caminho que o command usa", () => {
    expect(COMPOSE).toMatch(/^ {6}- \.\/docker\/waha:\/opt\/crm:ro/m);
    expect(COMPOSE).toContain("extra=/opt/crm/marcar-todos.cjs");
  });
});
