import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CredenciaisDoAtendimentoExterno } from "../atendimento-externo/credenciais";
import { chatguruAdapter, urlComNomeDoArquivo, urlDoAudioComNomeCurto } from "./chatguru";

const { resolver } = vi.hoisted(() => ({
  resolver: vi.fn<(...args: unknown[]) => Promise<CredenciaisDoAtendimentoExterno | null>>(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
// A guarda de DNS é do repo e tem teste próprio; aqui o que se mede é o pedido.
vi.mock("@/lib/automation/outbound-ip", () => ({ assertDestinoResolvidoSeguro: async () => {} }));
vi.mock("../atendimento-externo/credenciais", async (original) => ({
  ...((await original()) as Record<string, unknown>),
  resolverCredenciais: (...args: unknown[]) => resolver(...args),
}));

const ORG = "00000000-0000-4000-8000-0000000000aa";

function creds(config: Partial<CredenciaisDoAtendimentoExterno["config"]> = {}): CredenciaisDoAtendimentoExterno {
  return {
    channelSessionId: "sess-1",
    servidor: "s7",
    accountId: "conta_teste",
    phoneId: "fone_teste",
    apiKey: "chave-de-teste-0123456789",
    config: {
      dialogoTransferencia: null,
      campoDaIa: null,
      acoes: [],
      valorQuandoEquipeAssume: null,
      iaSoSemResponsavel: false,
      variavelQuandoEquipeAssume: null,
      roteirosForaDaJanela: {},
      ...config,
    },
  };
}

const chamadas: URLSearchParams[] = [];
beforeEach(() => {
  chamadas.length = 0;
  resolver.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      chamadas.push(new URLSearchParams(String(init.body)));
      return new Response(JSON.stringify({ code: 201, result: "success", message_id: "m-1" }), { status: 200 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("adapter do canal dentro da plataforma (PC-047)", () => {
  it("responde pelo número COMO A PLATAFORMA O TEM, não pelo do cadastro", async () => {
    resolver.mockResolvedValue(creds());
    const r = await chatguruAdapter.send({
      organizationId: ORG,
      sessionRef: "fone_teste",
      to: "5500900000001",
      providerConversationId: "550090000001",
      kind: "text",
      body: "Olá!",
    });
    expect(r.externalId).toBe("m-1");
    expect(chamadas[0]?.get("action")).toBe("message_send");
    expect(chamadas[0]?.get("chat_number")).toBe("550090000001");
    expect(chamadas[0]?.get("text")).toBe("Olá!");
    // A credencial é buscada pela organização do envelope, nunca por outra.
    expect(resolver).toHaveBeenCalledWith(expect.anything(), { organizationId: ORG, phoneId: "fone_teste" });
  });

  it("mídia sai por URL, com a legenda", async () => {
    resolver.mockResolvedValue(creds());
    await chatguruAdapter.send({
      organizationId: ORG,
      sessionRef: "fone_teste",
      to: "5500900000001",
      kind: "image",
      media: { url: "https://storage.exemplo.com/a.jpg", mime: "image/jpeg", caption: "segue" },
    });
    expect(chamadas[0]?.get("action")).toBe("message_file_send");
    expect(chamadas[0]?.get("file_url")).toBe("https://storage.exemplo.com/a.jpg");
    expect(chamadas[0]?.get("caption")).toBe("segue");
  });

  it("PC-065: vídeo sem texto leva legenda vazia e a URL assinada termina no nome do arquivo", async () => {
    resolver.mockResolvedValue(creds());
    const assinada =
      "https://x.supabase.co/storage/v1/object/sign/agenda-media/org/video-1.mp4?token=abc.def";
    await chatguruAdapter.send({
      organizationId: ORG,
      sessionRef: "fone_teste",
      to: "5500900000001",
      kind: "video",
      media: { url: assinada, mime: "video/mp4" },
    });
    expect(chamadas[0]?.get("action")).toBe("message_file_send");
    expect(chamadas[0]?.get("caption")).toBe("");
    const enviada = chamadas[0]?.get("file_url") ?? "";
    expect(enviada.endsWith("video-1.mp4")).toBe(true);
    expect(new URL(enviada).searchParams.get("token")).toBe("abc.def");
  });

  it("PC-065: URL que não é assinada do Storage vai como veio; nunca lança", () => {
    expect(urlComNomeDoArquivo("https://storage.exemplo.com/a.jpg?sig=1")).toBe("https://storage.exemplo.com/a.jpg?sig=1");
    expect(urlComNomeDoArquivo("não é url")).toBe("não é url");
    const ja = "https://x.supabase.co/storage/v1/object/sign/b/a.jpg?token=t&download=a.jpg";
    expect(urlComNomeDoArquivo(ja)).toBe(ja);
    expect(urlComNomeDoArquivo("https://x.supabase.co/storage/v1/object/sign/b/semextensao?token=t")).toBe(
      "https://x.supabase.co/storage/v1/object/sign/b/semextensao?token=t",
    );
  });

  it("PC-101: pergunta o estado da mensagem pelo id; a recusa da consulta não vira falha da mensagem", async () => {
    resolver.mockResolvedValue(creds());
    const consulta = { organizationId: ORG, sessionRef: "fone_teste", externalId: "m-1" };
    await chatguruAdapter.consultarEntrega!(consulta);
    expect(chamadas[0]?.get("action")).toBe("message_status");
    expect(chamadas[0]?.get("message_id")).toBe("m-1");

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ result: "error", code: 400, description: "Message not found" })));
    expect(await chatguruAdapter.consultarEntrega!(consulta)).toMatchObject({ desfecho: "nao_sei", estado: "consulta_chatguru_400" });
    resolver.mockResolvedValue(null);
    expect((await chatguruAdapter.consultarEntrega!(consulta)).desfecho).toBe("nao_sei");
  });

  it("PC-100: depois da última barra, a URL do áudio tem só um nome curto (a plataforma salva o arquivo com esse nome)", async () => {
    resolver.mockResolvedValue(creds());
    // Tamanhos parecidos com os reais: nome com resumo de 64 letras e token de ~500.
    const token = `${"a".repeat(120)}.${"b".repeat(330)}.${"c".repeat(86)}`;
    const assinada = `https://x.supabase.co/storage/v1/object/sign/whatsapp-media/org/conv/audio-pronto/${"d".repeat(64)}-1700000000000.ogg?token=${token}`;
    const nomeNaPlataforma = (url: string) => `audio-20260101000000000000-${url.split("/").pop()}`;
    // O defeito: com a URL de antes o nome não cabe no sistema de arquivos.
    expect(nomeNaPlataforma(urlComNomeDoArquivo(assinada)).length).toBeGreaterThan(255);

    await chatguruAdapter.send({
      organizationId: ORG,
      sessionRef: "fone_teste",
      to: "5500900000001",
      kind: "audio",
      media: { url: assinada, mime: "audio/ogg;codecs=opus" },
    });
    expect(chamadas[0]?.get("action")).toBe("message_file_send");
    const enviada = chamadas[0]?.get("file_url") ?? "";
    expect(enviada.split("/").pop()).toMatch(/^audio-[0-9a-f]{10}\.ogg$/);
    expect(nomeNaPlataforma(enviada).length).toBeLessThan(255);
    // O Storage continua recebendo o mesmo arquivo e o mesmo token.
    expect(new URL(enviada).pathname).toBe(new URL(assinada).pathname);
    expect(new URL(enviada).searchParams.get("token")).toBe(token);
  });

  it("PC-100: dois áudios nunca dividem o mesmo nome; o mesmo áudio dá sempre o mesmo", () => {
    const url = (conversa: string) =>
      `https://x.supabase.co/storage/v1/object/sign/whatsapp-media/org/${conversa}/audio-pronto/fala.ogg?token=t`;
    const nome = (u: string) => urlDoAudioComNomeCurto(u).split("/").pop();
    expect(nome(url("conversa-a"))).not.toBe(nome(url("conversa-b")));
    expect(nome(url("conversa-a"))).toBe(nome(url("conversa-a")));
  });

  it("PC-100: vídeo e imagem seguem com a URL do PC-065, sem o nome curto", async () => {
    resolver.mockResolvedValue(creds());
    const assinada = "https://x.supabase.co/storage/v1/object/sign/agenda-media/org/video-1.mp4?token=abc.def";
    await chatguruAdapter.send({
      organizationId: ORG,
      sessionRef: "fone_teste",
      to: "5500900000001",
      kind: "video",
      media: { url: assinada, mime: "video/mp4" },
    });
    expect(chamadas[0]?.get("file_url")).toBe(urlComNomeDoArquivo(assinada));
  });

  it("PC-100: áudio que não é URL assinada do Storage, ou sem extensão, vai como veio; nunca lança", () => {
    for (const url of [
      "https://storage.exemplo.com/a.ogg?sig=1",
      "https://x.supabase.co/storage/v1/object/sign/b/semextensao?token=t",
      // Com fragmento, o que se somasse ao fim nem chegaria ao servidor.
      "https://x.supabase.co/storage/v1/object/sign/b/a.ogg?token=t&download=a.ogg#x",
      "não é url",
    ]) {
      expect(urlDoAudioComNomeCurto(url)).toBe(url);
    }
    expect(urlDoAudioComNomeCurto("https://x.supabase.co/storage/v1/object/sign/b/a.OGG?token=t&download=a.OGG")).toMatch(
      /\?token=t&download=a\.OGG&arquivo=\/audio-[0-9a-f]{10}\.ogg$/,
    );
  });

  it("sem credencial, LANÇA com o código de 'não configurado' (o handler grava queued)", async () => {
    resolver.mockResolvedValue(null);
    await expect(
      chatguruAdapter.send({ organizationId: ORG, sessionRef: "fone_teste", to: "5500900000001", kind: "text", body: "x" }),
    ).rejects.toThrow(new RegExp(`^${chatguruAdapter.codes.notConfigured}`));
    expect(chamadas).toHaveLength(0);
  });

  it("saúde: credencial gravada = de pé; sem credencial = FAILED (sem chamar a plataforma)", async () => {
    resolver.mockResolvedValueOnce(creds());
    expect(await chatguruAdapter.checkHealth!({ organizationId: ORG, sessionRef: "fone_teste" })).toEqual({
      reachable: true,
      status: "WORKING",
      detail: null,
    });
    resolver.mockResolvedValueOnce(null);
    expect((await chatguruAdapter.checkHealth!({ organizationId: ORG, sessionRef: "fone_teste" })).status).toBe("FAILED");
    expect(chamadas).toHaveLength(0);
  });

  it("grupo não tem endereço neste canal", () => {
    expect(
      chatguruAdapter.resolveRecipient({ isGroup: true, groupChatId: "g", phoneNumber: "+5500900000001", waIdentity: null }),
    ).toBeNull();
    expect(
      chatguruAdapter.resolveRecipient({ isGroup: false, groupChatId: null, phoneNumber: "+55 00 90000-0001", waIdentity: null }),
    ).toBe("5500900000001");
  });

  it("passagem para a equipe: resumo, campo da IA e diálogo de transferência, nessa ordem", async () => {
    resolver.mockResolvedValue(
      creds({ dialogoTransferencia: "dlg_transfer_01", campoDaIa: { nome: "IA_ATIVA", valorAoPassar: "" } }),
    );
    await chatguruAdapter.aoPassarParaAEquipe!({
      organizationId: ORG,
      sessionRef: "fone_teste",
      recipient: "5500900000001",
      nota: "[IA] Atendimento passado para a equipe.",
    });
    expect(chamadas.map((c) => c.get("action"))).toEqual(["note_add", "chat_update_custom_fields", "dialog_execute"]);
    expect(chamadas[1]?.get("field__IA_ATIVA")).toBe("");
    expect(chamadas[2]?.get("dialog_id")).toBe("dlg_transfer_01");
  });

  it("passagem sem nada configurado não chama a plataforma", async () => {
    resolver.mockResolvedValue(creds());
    await chatguruAdapter.aoPassarParaAEquipe!({
      organizationId: ORG,
      sessionRef: "fone_teste",
      recipient: "5500900000001",
      nota: null,
    });
    expect(chamadas).toHaveLength(0);
  });

  it("mídia recebida: sem seguir redirecionamento e com teto de tamanho (SSRF)", async () => {
    const pedidos: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        pedidos.push(init);
        return new Response("x", { status: 200, headers: { "content-length": String(500 * 1024 * 1024) } });
      }),
    );
    await expect(
      chatguruAdapter.fetchInboundMedia!({ organizationId: ORG, sessionRef: "fone_teste", url: "https://arquivos.exemplo.com.br/a.ogg" }),
    ).rejects.toThrow(/exceeds/);
    expect(pedidos[0]?.redirect).toBe("error");
    // Endereço interno é recusado antes de qualquer pedido.
    await expect(
      chatguruAdapter.fetchInboundMedia!({ organizationId: ORG, sessionRef: "fone_teste", url: "http://169.254.169.254/latest" }),
    ).rejects.toThrow();
    expect(pedidos).toHaveLength(1);
  });

  it("PC-060: tipo genérico do armazenamento cede ao tipo deduzido da mensagem", async () => {
    const resposta = (ct: string) => new Response("abc", { status: 200, headers: { "content-type": ct } });
    vi.stubGlobal("fetch", vi.fn(async () => resposta("binary/octet-stream")));
    const a = await chatguruAdapter.fetchInboundMedia!({ organizationId: ORG, sessionRef: "fone_teste", url: "https://arquivos.exemplo.com.br/a.ogg", hintMime: "audio/ogg" });
    expect(a.mime).toBe("audio/ogg");
    vi.stubGlobal("fetch", vi.fn(async () => resposta("image/jpeg")));
    const b = await chatguruAdapter.fetchInboundMedia!({ organizationId: ORG, sessionRef: "fone_teste", url: "https://arquivos.exemplo.com.br/b.jpg", hintMime: "image/jpeg" });
    expect(b.mime).toBe("image/jpeg");
    vi.stubGlobal("fetch", vi.fn(async () => resposta("application/octet-stream")));
    const c = await chatguruAdapter.fetchInboundMedia!({ organizationId: ORG, sessionRef: "fone_teste", url: "https://arquivos.exemplo.com.br/c" });
    expect(c.mime).toBe("application/octet-stream");
  });

  it("a IA só executa ação LIBERADA na tela, pela chave", async () => {
    resolver.mockResolvedValue(
      creds({ acoes: [{ chave: "etiquetar", nome: "Etiquetar", dialogoId: "dlg_tag_01", quandoUsar: "teste" }] }),
    );
    const acoes = await chatguruAdapter.acoesDoAtendimento!({
      organizationId: ORG,
      sessionRef: "fone_teste",
      recipient: "5500900000001",
    });
    expect(acoes?.acoes.map((a) => a.chave)).toEqual(["etiquetar"]);
    await acoes!.executar("etiquetar");
    expect(chamadas[0]?.get("dialog_id")).toBe("dlg_tag_01");
    await expect(acoes!.executar("dlg_qualquer")).rejects.toThrow(/não liberada/);
    expect(chamadas).toHaveLength(1);
  });
});
