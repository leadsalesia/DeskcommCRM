/**
 * Grupos no cliente do WAHA — a Task 0 mediu o WAHA real e o formato NÃO bate
 * com o que o brief original assumia:
 *
 *   - `GET /api/{session}/groups` devolve um OBJETO chaveado por id de grupo
 *     (`{ "<id>@g.us": GroupObject, ... }`), não um array. A fixture guarda os
 *     grupos como array (`fixture.groups`) só porque é mais fácil de escrever
 *     à mão; o servidor falso abaixo os re-chaveia por `id` antes de responder,
 *     para exercitar a MESMA forma que o WAHA real devolve.
 *   - `group.id` é string simples (nunca `{ _serialized }`), formato moderno
 *     `<18 dígitos>@g.us` OU legado `<telefone>-<timestamp>@g.us` — os dois
 *     terminam em `@g.us` e são o que `listarGrupos` precisa aceitar.
 *
 * Ver .superpowers/sdd/2026-09-23-grupos-na-inbox/task-0-report.md.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WahaClient } from "./client";

const fixture = JSON.parse(
  readFileSync("lib/waha/__fixtures__/grupos-noweb-2026.7.2.json", "utf8"),
) as { groups: Array<{ id: string; subject: string }> };

/** O WAHA real devolve objeto chaveado por id (Task 0) — não o array cru da fixture. */
const gruposComoOWahaDevolve = Object.fromEntries(fixture.groups.map((g) => [g.id, g]));

let server: Server;
let base = "";
let sessao: {
  name: string;
  status: string;
  engine: { engine: string };
  config: { ignore: Record<string, boolean>; webhooks: unknown[] };
};
let putsRecebidos: unknown[] = [];
/** Controla o caso "PUT responde 200 mas não aplica" sem depender de timing (regra do controlador). */
let ignorarProximoPut = false;
/** O que o servidor responde ao trocar quem escreve no grupo. */
let respostaDoAcesso: { status: number; corpo: string } = { status: 200, corpo: "" };
let acessosRecebidos: Array<{ metodo: string | undefined; url: string | undefined; corpo: unknown }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/groups")) return res.end(JSON.stringify(gruposComoOWahaDevolve));
      if (req.url === "/api/sessions/s1" && req.method === "GET") return res.end(JSON.stringify(sessao));
      if (req.url === "/api/sessions/s1" && req.method === "PUT") {
        const j = JSON.parse(body);
        putsRecebidos.push(j);
        if (!ignorarProximoPut) sessao = { ...sessao, config: j.config };
        ignorarProximoPut = false;
        return res.end(JSON.stringify(sessao));
      }
      if (req.url?.endsWith("/settings/security/messages-admin-only")) {
        acessosRecebidos.push({ metodo: req.method, url: req.url, corpo: JSON.parse(body) });
        res.statusCode = respostaDoAcesso.status;
        return res.end(respostaDoAcesso.corpo);
      }
      if (req.url === "/api/server/version") return res.end(JSON.stringify({ engine: "NOWEB" }));
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  putsRecebidos = [];
  ignorarProximoPut = false;
  respostaDoAcesso = { status: 200, corpo: "" };
  acessosRecebidos = [];
  sessao = {
    name: "s1",
    status: "WORKING",
    engine: { engine: "NOWEB" },
    config: { ignore: { status: true, broadcast: true, channels: true, groups: true }, webhooks: [] },
  };
});

const cliente = () => new WahaClient(base, "chave-teste");

describe("quem escreve no grupo (PC-108)", () => {
  const GRUPO = "120363000000000001@g.us";

  it("pede só administradores ao fechar e todo mundo ao abrir, no grupo e na sessão certos", async () => {
    await cliente().definirQuemEscreve("s1", GRUPO, true);
    await cliente().definirQuemEscreve("s1", GRUPO, false);
    const url = `/api/s1/groups/${encodeURIComponent(GRUPO)}/settings/security/messages-admin-only`;
    expect(acessosRecebidos).toEqual([
      { metodo: "PUT", url, corpo: { adminsOnly: true } },
      { metodo: "PUT", url, corpo: { adminsOnly: false } },
    ]);
  });

  it("recusa do WhatsApp vira erro, também quando vem como 200 com `false` (motor WEBJS)", async () => {
    respostaDoAcesso = { status: 500, corpo: "{}" };
    await expect(cliente().definirQuemEscreve("s1", GRUPO, true)).rejects.toThrow("waha_group_access_500");
    respostaDoAcesso = { status: 200, corpo: "false" };
    await expect(cliente().definirQuemEscreve("s1", GRUPO, true)).rejects.toThrow("waha_group_access_recusado");
    respostaDoAcesso = { status: 200, corpo: "true" };
    await expect(cliente().definirQuemEscreve("s1", GRUPO, true)).resolves.toBeUndefined();
  });
});

describe("grupos no cliente do WAHA", () => {
  it("lista grupos como { chatId, subject } a partir do formato real medido", async () => {
    const grupos = await cliente().listarGrupos("s1");
    expect(grupos.length).toBeGreaterThan(0);
    expect(grupos.length).toBe(fixture.groups.length);
    for (const g of grupos) {
      expect(g.chatId).toMatch(/@g\.us$/);
      expect(typeof g.subject === "string" || g.subject === null).toBe(true);
    }
  });

  it("ligar grupos grava ignore.groups=false preservando o resto do config, e confirma relendo", async () => {
    await expect(cliente().definirRecebimentoDeGrupos("s1", true)).resolves.toBe(true);
    expect(putsRecebidos).toHaveLength(1);
    expect(
      (putsRecebidos[0] as { config: { ignore: Record<string, boolean>; webhooks: unknown } }).config,
    ).toMatchObject({
      ignore: { status: true, broadcast: true, channels: true, groups: false },
      webhooks: [],
    });
  });

  it("I1: pedir o valor que a sessão JÁ tem confirma sem PUT (sem reinício de sessão)", async () => {
    sessao.config.ignore.groups = false;
    await expect(cliente().definirRecebimentoDeGrupos("s1", true)).resolves.toBe(true);
    sessao.config.ignore.groups = true;
    await expect(cliente().definirRecebimentoDeGrupos("s1", false)).resolves.toBe(true);
    expect(putsRecebidos).toHaveLength(0);
  });

  it("devolve false quando o WAHA responde 200 mas o GET não reflete a troca", async () => {
    ignorarProximoPut = true;
    await expect(cliente().definirRecebimentoDeGrupos("s1", true)).resolves.toBe(false);
    // o PUT foi de fato tentado — o caso mede "200 sem efeito", não "PUT nunca aconteceu"
    expect(putsRecebidos).toHaveLength(1);
  });

  it("sessão com groups=false continua compatível e a convergência NÃO a reverte", async () => {
    sessao.config.ignore.groups = false;
    await cliente().convergirConfigDaSessao("s1");
    expect(putsRecebidos).toHaveLength(0);
  });

  it("a convergência ainda corrige as outras chaves e preserva groups", async () => {
    sessao.config.ignore = { status: false, broadcast: true, channels: true, groups: false };
    await cliente().convergirConfigDaSessao("s1");
    expect((putsRecebidos[0] as { config: { ignore: Record<string, boolean> } }).config.ignore).toEqual({
      status: true,
      broadcast: true,
      channels: true,
      groups: false,
    });
  });
});

describe("quem administra o grupo (PC-124)", () => {
  const cliente = (respostas: Record<string, { status: number; corpo: unknown } | "rede">) => {
    const pedidos: string[] = [];
    const c = new WahaClient("http://waha.test", "k");
    (c as unknown as { fetchComTeto: unknown }).fetchComTeto = async (url: string) => {
      const rota = url.endsWith("/v2") ? "v2" : "v1";
      pedidos.push(rota);
      const r = respostas[rota];
      if (!r || r === "rede") throw new Error("rede");
      return new Response(JSON.stringify(r.corpo), { status: r.status });
    };
    return { c, pedidos };
  };
  const GRUPO = "120363000000000001@g.us";

  it("⭐ devolve só os administradores, em todas as formas do endereço", async () => {
    const { c } = cliente({
      v2: {
        status: 200,
        corpo: [
          { id: "1@lid", pn: "553100000001@c.us", role: "superadmin" },
          { id: "2@lid", pn: "553100000002@s.whatsapp.net", role: "admin" },
          { id: "3@lid", pn: "553100000003@c.us", role: "participant" },
          { id: "4@lid", role: "left" },
        ],
      },
    });
    const adms = await c.administradoresDoGrupo("s", GRUPO);
    expect([...adms!].sort()).toEqual(
      ["1@lid", "2@lid", "553100000001@c.us", "553100000001@s.whatsapp.net", "553100000002@c.us", "553100000002@s.whatsapp.net"].sort(),
    );
  });

  it("a rota nova falhou: usa a antiga, no formato dela", async () => {
    const { c, pedidos } = cliente({
      v2: { status: 404, corpo: {} },
      v1: { status: 200, corpo: [{ id: "1@lid", admin: "admin" }, { id: "2@lid", admin: null }] },
    });
    expect([...(await c.administradoresDoGrupo("s", GRUPO))!]).toEqual(["1@lid"]);
    expect(pedidos).toEqual(["v2", "v1"]);
  });

  it("⭐ sem resposta que dê para confiar é `null` (não sei), nunca lista vazia", async () => {
    expect(await cliente({ v2: "rede", v1: { status: 500, corpo: {} } }).c.administradoresDoGrupo("s", GRUPO)).toBeNull();
    expect(await cliente({ v2: { status: 200, corpo: [{ id: "1@lid" }] }, v1: { status: 200, corpo: [] } }).c.administradoresDoGrupo("s", GRUPO)).toBeNull();
  });
});
