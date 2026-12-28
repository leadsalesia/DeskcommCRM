import { describe, expect, it, vi } from "vitest";

import { bancoFalso } from "@/tests/helpers/banco-falso-da-abordagem";

import { idCurto, idDaMensagemEnviada, rodadaDaAgenda } from "./envio";
import { opcoesParaOGrupo } from "./regras";

/** PC-092 (fase 1): a rodada do cron da agenda dos grupos. */

const ORG = "org-a";
const OUTRA = "org-b";
const SESSAO = "sessao-qr";
const GRUPO = "120363000000000001@g.us";
const AGORA = new Date("2026-12-21T22:00:30Z");

const postagem = (extra: Record<string, unknown> = {}) => ({
  id: "p1",
  organization_id: ORG,
  channel_session_id: SESSAO,
  group_chat_id: GRUPO,
  tipo: "texto",
  texto: "Bom dia, grupo 🦋",
  enquete_codigo: null,
  enviar_em: "2026-12-21T22:00:00Z",
  status: "agendada",
  ...extra,
});

const enquete = {
  id: "e1",
  organization_id: ORG,
  codigo: "primeiro-passo",
  pergunta: "🦋 Quem quer dar o primeiro passo?",
  opcoes: [
    { valor: "🙋‍♀️ Me chama, quero entender meu caso", significado: "", chamar: true },
    { valor: "🙋 Me chama, quero entender meu caso", significado: "", chamar: true },
    { valor: "Me chama, quero entender meu caso", significado: "", chamar: true },
    { valor: "⏳ Vou esperar mais um pouco", significado: "", chamar: false },
    { valor: "Vou esperar mais um pouco", significado: "", chamar: false },
  ],
  ativa: true,
  created_at: "2026-12-01T00:00:00Z",
};

function cenario(extra: Record<string, Record<string, unknown>[]> = {}) {
  return bancoFalso({
    organizations: [
      { id: ORG, status: "active" },
      { id: OUTRA, status: "active" },
    ],
    agenda_grupos_config: [{ organization_id: ORG, ligada: true, ritmo_unidade: "dia", ritmo_maximo: 2, janela_inicio: 8, janela_fim: 20, dias: [1, 2, 3, 4, 5, 6] }],
    channel_sessions: [{ id: SESSAO, organization_id: ORG, provider: "waha", waha_session_name: "sessao-1", status: "WORKING", metadata: {}, archived_at: null }],
    channel_session_groups: [{ id: "g1", organization_id: ORG, channel_session_id: SESSAO, group_chat_id: GRUPO, enabled: true }],
    enquetes_do_grupo: [enquete],
    agenda_grupos_postagens: [postagem()],
    ...extra,
  });
}

const cliente = () => ({
  sendMessage: vi.fn(async () => ({ id: "true_" + GRUPO + "_3EB0AAA111" })),
  sendPoll: vi.fn(async () => ({})),
  sendMedia: vi.fn(async () => ({ key: { id: "3EB0BBB222" } })),
  definirQuemEscreve: vi.fn(async () => undefined),
});

describe("id da mensagem enviada", () => {
  it("lê o id nas formas que o WhatsApp devolve e guarda o curto", () => {
    expect(idDaMensagemEnviada({ id: "true_x@g.us_ABC" })).toBe("true_x@g.us_ABC");
    expect(idDaMensagemEnviada({ key: { id: "ABC" } })).toBe("ABC");
    expect(idDaMensagemEnviada({ id: { _serialized: "true_x_ABC" } })).toBe("true_x_ABC");
    expect(idDaMensagemEnviada(null)).toBeNull();
    expect(idCurto("true_x@g.us_ABC")).toBe("ABC");
  });
});

describe("mídia na agenda", () => {
  const midia = (extra: Record<string, unknown> = {}) =>
    postagem({ tipo: "imagem", texto: null, midia_path: `${ORG}/agenda-grupos/a.jpg`, midia_mime: "image/jpeg", nome_arquivo: "a.jpg", legenda: "Olha só", ...extra });

  it("imagem sai com link assinado na hora e legenda, e guarda o id", async () => {
    const b = cenario({ agenda_grupos_postagens: [midia()] });
    const c = cliente();
    const assinar = vi.fn(async (p: string) => `https://assinado/${p}`);
    const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit: vi.fn(), assinar });
    expect(r.enviadas).toBe(1);
    expect(assinar).toHaveBeenCalledWith(`${ORG}/agenda-grupos/a.jpg`);
    expect(c.sendMedia).toHaveBeenCalledWith("sessao-1", GRUPO, {
      endpoint: "sendImage",
      payload: { file: { url: `https://assinado/${ORG}/agenda-grupos/a.jpg`, mimetype: "image/jpeg", filename: "a.jpg" }, caption: "Olha só" },
    });
    expect(b.tabelas.agenda_grupos_postagens![0]).toMatchObject({ status: "enviada", mensagem_id: "3EB0BBB222" });
  });

  it("áudio vai como nota de voz, sem legenda", async () => {
    const b = cenario({ agenda_grupos_postagens: [midia({ tipo: "audio", midia_mime: "audio/ogg", midia_path: `${ORG}/agenda-grupos/v.ogg`, legenda: null })] });
    const c = cliente();
    await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit: vi.fn(), assinar: async () => "https://x" });
    expect(c.sendMedia).toHaveBeenCalledWith("sessao-1", GRUPO, expect.objectContaining({ endpoint: "sendVoice" }));
  });

  it("arquivo de outra organização: falhou, sem enviar", async () => {
    const b = cenario({ agenda_grupos_postagens: [midia({ midia_path: `${OUTRA}/agenda-grupos/a.jpg` })] });
    const c = cliente();
    const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit: vi.fn(), assinar: async () => "https://x" });
    expect(r.falhas).toBe(1);
    expect(c.sendMedia).not.toHaveBeenCalled();
  });
});

describe("marcar todos (PC-102)", () => {
  const rodar = async (linha: Record<string, unknown>) => {
    const b = cenario({ agenda_grupos_postagens: [linha] });
    const c = cliente();
    const audit = vi.fn();
    const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit, assinar: async () => "https://x" });
    expect(r.enviadas).toBe(1);
    return { c, audit };
  };

  it("texto que pediu sai marcando o grupo, com o @all escrito no fim, e o registro diz que marcou", async () => {
    const { c, audit } = await rodar(postagem({ marcar_todos: true }));
    expect(c.sendMessage).toHaveBeenCalledWith("sessao-1", GRUPO, "Bom dia, grupo 🦋\n\n@all", null, { marcarTodos: true });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: { tipo: "texto", marcar_todos: true } }));
  });

  it("sem pedir (falso, nulo ou ausente): sai como sempre, sem marcar ninguém", async () => {
    for (const extra of [{}, { marcar_todos: false }, { marcar_todos: null }]) {
      const { c, audit } = await rodar(postagem(extra));
      expect(c.sendMessage).toHaveBeenCalledWith("sessao-1", GRUPO, "Bom dia, grupo 🦋");
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: { tipo: "texto" } }));
    }
  });

  it("imagem, vídeo e documento levam a marcação; áudio e enquete não, mesmo com a coluna ligada no banco", async () => {
    const midia = { texto: null, midia_path: `${ORG}/agenda-grupos/a`, marcar_todos: true };
    for (const [tipo, mime] of [["imagem", "image/jpeg"], ["video", "video/mp4"], ["documento", "application/pdf"]]) {
      const { c } = await rodar(postagem({ ...midia, tipo, midia_mime: mime }));
      expect(c.sendMedia).toHaveBeenCalledWith(
        "sessao-1",
        GRUPO,
        expect.objectContaining({ payload: expect.objectContaining({ mentions: ["all"] }) }),
      );
    }
    const audio = await rodar(postagem({ ...midia, tipo: "audio", midia_mime: "audio/ogg" }));
    expect(audio.c.sendMedia).toHaveBeenCalledWith(
      "sessao-1",
      GRUPO,
      expect.objectContaining({ payload: expect.not.objectContaining({ mentions: expect.anything() }) }),
    );
    const poll = await rodar(postagem({ tipo: "enquete", texto: null, enquete_codigo: "primeiro-passo", marcar_todos: true }));
    expect(poll.c.sendPoll.mock.calls[0]).toHaveLength(4);
  });

  it("mídia: sem legenda sai só o @all, com legenda ele entra no fim, e sem pedir a legenda fica como está (PC-103)", async () => {
    const midia = { texto: null, tipo: "imagem", midia_mime: "image/jpeg", midia_path: `${ORG}/agenda-grupos/a` };
    const legendaDe = async (extra: Record<string, unknown>) => {
      const { c } = await rodar(postagem({ ...midia, ...extra }));
      const [, , plano] = c.sendMedia.mock.calls[0] as unknown as [string, string, { payload: { caption?: string } }];
      return plano.payload.caption;
    };
    expect(await legendaDe({ marcar_todos: true })).toBe("@all");
    expect(await legendaDe({ marcar_todos: true, legenda: "Feliz Natal" })).toBe("Feliz Natal\n\n@all");
    expect(await legendaDe({ marcar_todos: true, legenda: "@all Feliz Natal" })).toBe("@all Feliz Natal");
    expect(await legendaDe({ legenda: "Feliz Natal" })).toBe("Feliz Natal");
    expect(await legendaDe({})).toBeUndefined();
  });

  it("a rodada LÊ a coluna do banco (o banco falso devolve a linha inteira e esconderia a falta)", async () => {
    const b = cenario();
    const lidas: string[] = [];
    const real = b.admin as unknown as { from: (t: string) => { select: (c?: string) => unknown } };
    const admin = {
      from: (t: string) => {
        const q = real.from(t);
        const select = q.select;
        q.select = (c?: string) => {
          if (t === "agenda_grupos_postagens" && c) lidas.push(c);
          return select(c);
        };
        return q;
      },
    } as never;
    await rodadaDaAgenda(admin, { esperar: async () => {}, agora: () => AGORA, cliente: cliente(), audit: vi.fn() });
    expect(lidas.some((c) => c.includes("group_chat_id") && c.split(/,\s*/).includes("marcar_todos"))).toBe(true);
  });
});

describe("abrir e fechar o grupo (PC-108)", () => {
  const acesso = (tipo: string, extra: Record<string, unknown> = {}) => postagem({ tipo, texto: null, ...extra });
  const rodar = (b: ReturnType<typeof cenario>, c: ReturnType<typeof cliente>, agora = AGORA, audit = vi.fn()) =>
    rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => agora, cliente: c, audit });

  it("abrir libera todo mundo, fechar deixa só os administradores; nenhuma mensagem sai", async () => {
    for (const [tipo, soAdministradores] of [["abrir_grupo", false], ["fechar_grupo", true]] as const) {
      const b = cenario({ agenda_grupos_postagens: [acesso(tipo)] });
      const c = cliente();
      const audit = vi.fn();
      expect((await rodar(b, c, AGORA, audit)).enviadas).toBe(1);
      expect(c.definirQuemEscreve).toHaveBeenCalledExactlyOnceWith("sessao-1", GRUPO, soAdministradores);
      expect(c.sendMessage).not.toHaveBeenCalled();
      expect(c.sendMedia).not.toHaveBeenCalled();
      expect(b.tabelas.agenda_grupos_postagens![0]).toMatchObject({ status: "enviada", erro: null });
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "grupo.agenda_postagem_enviada", metadata: { tipo } }));
    }
  });

  it("fora da janela: fechar acontece, abrir espera", async () => {
    // 22h de São Paulo, com a agenda das 8h às 20h.
    const noite = new Date("2026-12-22T01:00:30Z");
    const enviar_em = "2026-12-22T01:00:00Z";
    const fechar = cliente();
    expect((await rodar(cenario({ agenda_grupos_postagens: [acesso("fechar_grupo", { enviar_em })] }), fechar, noite)).enviadas).toBe(1);
    expect(fechar.definirQuemEscreve).toHaveBeenCalledTimes(1);
    const abrir = cliente();
    expect((await rodar(cenario({ agenda_grupos_postagens: [acesso("abrir_grupo", { enviar_em })] }), abrir, noite)).esperando).toBe(1);
    expect(abrir.definirQuemEscreve).not.toHaveBeenCalled();
  });

  it("com a chave desligada nem o fechamento sai", async () => {
    const c = cliente();
    const r = await rodar(cenario({ agenda_grupos_config: [], agenda_grupos_postagens: [acesso("fechar_grupo")] }), c);
    expect(r.esperando).toBe(1);
    expect(c.definirQuemEscreve).not.toHaveBeenCalled();
  });

  it("abrir que falha não tenta de novo, e a frase separa a recusa do WhatsApp fora do ar", async () => {
    for (const [erro, frase] of [
      ["waha_group_access_500", /não aceitou abrir o grupo\. Confira se o número está conectado e é administrador/],
      ["waha_group_access_recusado", /não aceitou abrir o grupo/],
      ["waha_group_access_401", /^Não consegui falar com o WhatsApp \(waha_group_access_401\)\. Confira no celular se o grupo abriu/],
      ["fetch failed", /^Não consegui falar com o WhatsApp \(fetch failed\)/],
      ["waha_timeout: o WAHA não respondeu em 15000ms (http://waha/api/s1/groups/1)", /^Não consegui falar com o WhatsApp \(sem resposta a tempo\)\. Confira/],
    ] as const) {
      const b = cenario({ agenda_grupos_postagens: [acesso("abrir_grupo")] });
      const c = cliente();
      c.definirQuemEscreve.mockRejectedValueOnce(new Error(erro));
      expect((await rodar(b, c)).falhas).toBe(1);
      expect(b.tabelas.agenda_grupos_postagens![0]).toMatchObject({ status: "falhou", erro: expect.stringMatching(frase) });
      expect((await rodar(b, c)).enviadas).toBe(0);
      expect(c.definirQuemEscreve).toHaveBeenCalledTimes(1);
    }
  });

  it("fechar que falha tenta de novo na rodada seguinte, sem auditar falha, e o sucesso limpa o motivo", async () => {
    const b = cenario({ agenda_grupos_postagens: [acesso("fechar_grupo")] });
    const c = cliente();
    const audit = vi.fn();
    c.definirQuemEscreve.mockRejectedValueOnce(new Error("fetch failed"));
    expect(await rodar(b, c, AGORA, audit)).toMatchObject({ falhas: 0, esperando: 1 });
    expect(b.tabelas.agenda_grupos_postagens![0]).toMatchObject({ status: "agendada", erro: expect.stringMatching(/fetch failed/) });
    expect(audit).not.toHaveBeenCalled();
    expect((await rodar(b, c, new Date(AGORA.getTime() + 60_000), audit)).enviadas).toBe(1);
    expect(b.tabelas.agenda_grupos_postagens![0]).toMatchObject({ status: "enviada", erro: null });
  });

  it("fechamentos que falham não tomam a vez de quem ainda não saiu", async () => {
    const travados = Array.from({ length: 8 }, (_, i) => acesso("fechar_grupo", { id: `f${i}` }));
    const b = cenario({ agenda_grupos_postagens: [...travados, postagem({ id: "novo", enviar_em: "2026-12-21T22:00:10Z" })] });
    const c = cliente();
    c.definirQuemEscreve.mockRejectedValue(new Error("fetch failed"));
    await rodar(b, c); // a primeira rodada gasta as 8 vagas nos fechamentos
    expect(c.sendMessage).not.toHaveBeenCalled();
    await rodar(b, c, new Date(AGORA.getTime() + 60_000));
    expect(c.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("número desconectado: o fechamento espera ele voltar por 10 minutos e depois falha de vez", async () => {
    const b = cenario({ agenda_grupos_postagens: [acesso("fechar_grupo")] });
    b.tabelas.channel_sessions![0]!.status = "STOPPED";
    const c = cliente();
    const audit = vi.fn();
    expect((await rodar(b, c, AGORA, audit)).esperando).toBe(1);
    expect((await rodar(b, c, new Date(AGORA.getTime() + 11 * 60_000), audit)).falhas).toBe(1);
    expect(b.tabelas.agenda_grupos_postagens![0]).toMatchObject({ status: "falhou", erro: expect.stringMatching(/desconectado/) });
    expect(audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: "grupo.agenda_postagem_falhou" }));
    expect(c.definirQuemEscreve).not.toHaveBeenCalled();
  });
});

describe("opções da enquete no grupo", () => {
  it("só a primeira grafia de cada opção (com e sem emoji contam como a mesma)", () => {
    expect(opcoesParaOGrupo(enquete)).toEqual(["🙋‍♀️ Me chama, quero entender meu caso", "⏳ Vou esperar mais um pouco"]);
  });
});

describe("rodada da agenda", () => {
  it("texto vencido sai pelo número de QR, uma vez, e fica enviada", async () => {
    const b = cenario();
    const c = cliente();
    const audit = vi.fn();
    const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit });
    expect(r.enviadas).toBe(1);
    expect(c.sendMessage).toHaveBeenCalledWith("sessao-1", GRUPO, "Bom dia, grupo 🦋");
    expect(b.tabelas.agenda_grupos_postagens![0]).toMatchObject({ status: "enviada", erro: null });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "grupo.agenda_postagem_enviada", organizationId: ORG }));

    // A rodada seguinte não manda de novo.
    const r2 = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit });
    expect(r2.enviadas).toBe(0);
    expect(c.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("enquete sai com a pergunta do cadastro e as opções sem repetir grafia", async () => {
    const b = cenario({ agenda_grupos_postagens: [postagem({ tipo: "enquete", texto: null, enquete_codigo: "primeiro-passo" })] });
    const c = cliente();
    await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit: vi.fn() });
    expect(c.sendPoll).toHaveBeenCalledWith("sessao-1", GRUPO, "🦋 Quem quer dar o primeiro passo?", [
      "🙋‍♀️ Me chama, quero entender meu caso",
      "⏳ Vou esperar mais um pouco",
    ]);
  });

  it("enquete desativada ou inexistente: falhou, sem enviar", async () => {
    const b = cenario({ agenda_grupos_postagens: [postagem({ tipo: "enquete", texto: null, enquete_codigo: "nao-existe" })] });
    const c = cliente();
    const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit: vi.fn() });
    expect(r.falhas).toBe(1);
    expect(c.sendPoll).not.toHaveBeenCalled();
    expect(b.tabelas.agenda_grupos_postagens![0]).toMatchObject({ status: "falhou" });
  });

  it("chave desligada: espera; passou de 2 horas: falhou sem enviar atrasada", async () => {
    const b = cenario({ agenda_grupos_config: [] });
    const c = cliente();
    const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit: vi.fn() });
    expect(r.esperando).toBe(1);
    expect(b.tabelas.agenda_grupos_postagens![0]).toMatchObject({ status: "agendada" });

    const tarde = new Date(AGORA.getTime() + 3 * 3_600_000);
    const r2 = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => tarde, cliente: c, audit: vi.fn() });
    expect(r2.falhas).toBe(1);
    expect(c.sendMessage).not.toHaveBeenCalled();
    expect(b.tabelas.agenda_grupos_postagens![0]).toMatchObject({ status: "falhou" });
  });

  it("organização parada: espera", async () => {
    const b = cenario({ organizations: [{ id: ORG, status: "suspended" }] });
    const c = cliente();
    const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit: vi.fn() });
    expect(r.esperando).toBe(1);
    expect(c.sendMessage).not.toHaveBeenCalled();
  });

  it("número de outra empresa ou fora do QR: falhou, sem enviar", async () => {
    for (const sessao of [
      { id: SESSAO, organization_id: OUTRA, provider: "waha", waha_session_name: "x", archived_at: null },
      { id: SESSAO, organization_id: ORG, provider: "chatguru", waha_session_name: null, archived_at: null },
    ]) {
      const b = cenario({ channel_sessions: [sessao] });
      const c = cliente();
      const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit: vi.fn() });
      expect(r.falhas).toBe(1);
      expect(c.sendMessage).not.toHaveBeenCalled();
    }
  });

  it("erro do canal: falhou com o motivo sem números longos; nunca reenvia", async () => {
    const b = cenario();
    const c = cliente();
    c.sendMessage.mockRejectedValueOnce(new Error("waha_500 chat 5531999990000"));
    const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit: vi.fn() });
    expect(r.falhas).toBe(1);
    const linha = b.tabelas.agenda_grupos_postagens![0]!;
    expect(linha.status).toBe("falhou");
    expect(String(linha.erro)).not.toMatch(/5531999990000/);
  });

  it("presa em 'enviando' há mais de 10 minutos vira falhou", async () => {
    const b = cenario({
      agenda_grupos_postagens: [postagem({ status: "enviando", reivindicada_em: "2026-12-21T21:30:00Z" })],
    });
    const audit = vi.fn();
    const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: cliente(), audit });
    expect(r.arrumadas).toBe(1);
    expect(b.tabelas.agenda_grupos_postagens![0]).toMatchObject({ status: "falhou" });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "grupo.agenda_arrumada" }));
  });

  it("grupo desligado, número pausado ou desconectado depois de agendar: falhou, sem enviar", async () => {
    for (const extra of <Array<Record<string, Record<string, unknown>[]>>>[
      { channel_session_groups: [{ id: "g1", organization_id: ORG, channel_session_id: SESSAO, group_chat_id: GRUPO, enabled: false }] },
      { channel_sessions: [{ id: SESSAO, organization_id: ORG, provider: "waha", waha_session_name: "sessao-1", status: "WORKING", metadata: { disabled: true }, archived_at: null }] },
      { channel_sessions: [{ id: SESSAO, organization_id: ORG, provider: "waha", waha_session_name: "sessao-1", status: "STOPPED", metadata: {}, archived_at: null }] },
    ]) {
      const b = cenario(extra);
      const c = cliente();
      const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit: vi.fn() });
      expect(r.falhas).toBe(1);
      expect(c.sendMessage).not.toHaveBeenCalled();
    }
  });

  it("organização desligada não ocupa a vez das outras; no máximo 8 envios por rodada, espaçados", async () => {
    const esperando = Array.from({ length: 30 }, (_, i) =>
      postagem({ id: `b${i}`, organization_id: OUTRA, enviar_em: "2026-12-21T21:59:00Z" }),
    );
    const daOrg = Array.from({ length: 10 }, (_, i) => postagem({ id: `a${i}` }));
    const b = cenario({ agenda_grupos_postagens: [...esperando, ...daOrg] });
    const c = cliente();
    const esperar = vi.fn(async () => {});
    const r = await rodadaDaAgenda(b.admin, { esperar, agora: () => AGORA, cliente: c, audit: vi.fn() });
    expect(r.esperando).toBe(30);
    expect(r.enviadas).toBe(8);
    expect(esperar).toHaveBeenCalledTimes(7);
  });

  it("rodada sem nada vencido não audita nada", async () => {
    const b = cenario({ agenda_grupos_postagens: [postagem({ enviar_em: "2026-12-22T22:00:00Z" })] });
    const audit = vi.fn();
    const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: cliente(), audit });
    expect(r).toEqual({ enviadas: 0, falhas: 0, esperando: 0, arrumadas: 0 });
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("janela reconferida no envio", () => {
  it("fora da janela a postagem espera e não sai", async () => {
    const b = cenario({ agenda_grupos_config: [{ organization_id: ORG, ligada: true, ritmo_unidade: "dia", ritmo_maximo: 2, janela_inicio: 0, janela_fim: 1, dias: [0, 1, 2, 3, 4, 5, 6] }] });
    const c = cliente();
    const r = await rodadaDaAgenda(b.admin, { esperar: async () => {}, agora: () => AGORA, cliente: c, audit: vi.fn() });
    expect(r.enviadas).toBe(0);
    expect(c.sendMessage).not.toHaveBeenCalled();
  });
});
