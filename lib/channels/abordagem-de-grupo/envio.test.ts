import { describe, expect, it, vi } from "vitest";

import { bancoFalso } from "@/tests/helpers/banco-falso-da-abordagem";

import { registrarMovimentoNoGrupo } from "./entrada";
import { rodadaDaAbordagem } from "./envio";

/**
 * A abordagem de quem entra no grupo (PC-076), de ponta a ponta, sem rede:
 * o aviso do WhatsApp vira fila; o cron manda UM por organização, na janela,
 * pela conexão oficial; quem já é contato e quem respondeu não recebem; o
 * telefone some quando a sequência termina.
 */

const ORG = "org-a";
const OUTRA = "org-b";
const GRUPO = "120363000000000001@g.us";
const D = ["0123456789abcdef01234567", "0123456789abcdef01234568", "0123456789abcdef01234569"];
const SEGUNDA_10H = new Date("2026-12-14T13:00:00Z"); // 10h em São Paulo
const TEL = "553187654321";
/** A entrada no grupo: 3 minutos antes da rodada (o 1º toque espera 3 min). */
const ENTRADA = new Date(SEGUNDA_10H.getTime() - 180_000);
const OFICIAL = "00000000-0000-4000-8000-0000000000a2";
const S = "segredo-do-servidor";

function config(org = ORG, extra: Record<string, unknown> = {}) {
  return {
    organization_id: org,
    ligada: true,
    conexao_oficial_id: org === ORG ? OFICIAL : "00000000-0000-4000-8000-0000000000b2",
    dialogos: D,
    dialogo_por_grupo: {},
    grupos: [GRUPO],
    janela_inicio: 9,
    janela_fim: 19,
    dias: [1, 2, 3, 4, 5, 6],
    intervalo_envios_s: 120,
    intervalo_toques_h: 24,
    numeros_ignorados: [],
    ...extra,
  };
}

function cenario(extra: Record<string, Record<string, unknown>[]> = {}) {
  return bancoFalso({
    organizations: [
      { id: ORG, timezone: "America/Sao_Paulo", status: "active" },
      { id: OUTRA, timezone: "America/Sao_Paulo", status: "active" },
    ],
    abordagem_grupo_config: [config()],
    channel_sessions: [{ id: OFICIAL, organization_id: ORG, provider: "chatguru", chatguru_phone_id: "phone-1" }],
    contacts: [],
    messages: [],
    abordagens_de_grupo: [],
    ...extra,
  });
}

const aviso = (type: string, pn = `${TEL}@c.us`) => ({
  type,
  group: { id: GRUPO },
  participants: [{ id: "100000000000001@lid", pn }],
});

/** A plataforma falsa: `dialog_execute` só funciona em chat que existe; `chat_add` cria o chat. */
function plataforma(existentes: string[] = []) {
  const chats = new Set(existentes);
  const todas: Array<Record<string, string>> = [];
  // `chamadas`: só as que tiveram efeito (a tentativa recusada no chat inexistente não conta).
  const chamadas: Array<Record<string, string>> = [];
  const fetch = vi.fn(async (_url: string, init: { body: string }) => {
    const p = Object.fromEntries(new URLSearchParams(init.body));
    todas.push(p);
    if (p.action === "dialog_execute" && !chats.has(p.chat_number!)) {
      return new Response(JSON.stringify({ result: "error", code: 400, description: "Chat não encontrado" }), { status: 200 });
    }
    if (p.action === "chat_add") chats.add(p.chat_number!);
    chamadas.push(p);
    return new Response(JSON.stringify({ result: "success", code: 200 }), { status: 200 });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, chamadas, todas };
}

const credenciais = (async () => ({
  servidor: "s22",
  accountId: "acc",
  phoneId: "phone-1",
  apiKey: "chave",
})) as never;

describe("a entrada (aviso do WhatsApp)", () => {
  it("⭐ com a chave e o grupo na lista: uma linha pendente; o mesmo de novo não cria outra", async () => {
    const b = cenario();
    const r1 = await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    const r2 = await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join", "5531987654321@c.us"), ENTRADA, S);
    expect(r1?.novas).toBe(1);
    expect(r2?.novas).toBe(0); // o mesmo número com o nono dígito
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(1);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "pendente", telefone: TEL, observado_por: "qr-1" });
  });

  it("⭐ aviso do número de OUTRA organização nunca alcança esta configuração", async () => {
    const b = cenario();
    expect(await registrarMovimentoNoGrupo(b.admin, { id: "qr-x", organization_id: OUTRA }, aviso("join"), ENTRADA, S)).toBeNull();
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
  });

  it("chave desligada ou grupo fora da lista: nada é escrito", async () => {
    const desligada = cenario({ abordagem_grupo_config: [config(ORG, { ligada: false })] });
    expect(await registrarMovimentoNoGrupo(desligada.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S)).toBeNull();
    const outroGrupo = cenario({ abordagem_grupo_config: [config(ORG, { grupos: ["120363000000000099@g.us"] })] });
    expect(await registrarMovimentoNoGrupo(outroGrupo.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S)).toBeNull();
    expect(desligada.tabelas.abordagens_de_grupo).toHaveLength(0);
    expect(outroGrupo.tabelas.abordagens_de_grupo).toHaveLength(0);
  });

  it("saiu do grupo antes do toque: para e apaga o número; voltou: de volta à fila", async () => {
    const b = cenario();
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    const saiu = await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("leave"), ENTRADA, S);
    expect(saiu?.encerradas).toBe(1);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "descartada", motivo: "saiu_do_grupo", telefone: null });
    const voltou = await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    expect(voltou?.novas).toBe(1);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "pendente", motivo: null, telefone: TEL });
  });
});

describe("o envio (cron)", () => {
  async function comFila(b: ReturnType<typeof cenario>) {
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
  }

  it("⭐ 1º toque: chat_add pela conexão oficial, com o diálogo do 1º toque e o número como o WhatsApp mandou", async () => {
    const b = cenario();
    await comFila(b);
    const p = plataforma();
    const audit = vi.fn(async () => {});
    const r = await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, audit, credenciais });
    expect(r.enviados).toBe(1);
    expect(p.chamadas).toHaveLength(1);
    expect(p.chamadas[0]).toMatchObject({ action: "chat_add", chat_number: TEL, dialog_id: D[0], phone_id: "phone-1" });
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "em_sequencia", toques: 1, telefone: TEL });
    // Auditoria sem o número.
    expect(JSON.stringify(audit.mock.calls)).not.toContain(TEL);
  });

  it("⭐ fora da janela (domingo, ou 8h) e sem espaço desde o último envio: não manda", async () => {
    const b = cenario();
    await comFila(b);
    const p = plataforma();
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => new Date("2026-12-13T15:00:00Z"), credenciais });
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => new Date("2026-12-14T11:00:00Z"), credenciais });
    expect(p.chamadas).toHaveLength(0);
    b.tabelas.abordagens_de_grupo!.push({
      id: "outra",
      organization_id: ORG,
      telefone_hash: "f".repeat(64),
      telefone: null,
      group_chat_id: GRUPO,
      estado: "concluida",
      toques: 3,
      ultimo_toque_em: new Date(SEGUNDA_10H.getTime() - 60_000).toISOString(),
    });
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    expect(p.chamadas).toHaveLength(0);
  });

  it("⭐ quem já é contato da organização não recebe nada", async () => {
    const b = cenario({ contacts: [{ id: "c1", organization_id: ORG, phone_number: "+5531987654321", is_merged_into: null }] });
    await comFila(b);
    const p = plataforma();
    const r = await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    expect(p.chamadas).toHaveLength(0);
    expect(r.parados.ja_e_contato).toBe(1);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "descartada", motivo: "ja_e_contato", telefone: null });
  });

  it("⭐ respondeu depois do 1º toque: o 2º não sai; sem resposta, o 2º sai 24 h depois", async () => {
    const b = cenario();
    await comFila(b);
    const p = plataforma();
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    const terca = new Date(SEGUNDA_10H.getTime() + 24 * 3_600_000);

    // Cenário B: sem resposta → dialog_execute com o 2º diálogo.
    const semResposta = cenario({ abordagens_de_grupo: b.tabelas.abordagens_de_grupo!.map((l) => ({ ...l })) });
    const p2 = plataforma([TEL]);
    await rodadaDaAbordagem(semResposta.admin, { fetch: p2.fetch, agora: () => terca, credenciais });
    expect(p2.chamadas[0]).toMatchObject({ action: "dialog_execute", chat_number: TEL, dialog_id: D[1] });

    // Cenário A: a pessoa escreveu → para, sem chamada.
    b.tabelas.contacts!.push({ id: "c9", organization_id: ORG, phone_number: "+5531987654321", is_merged_into: null });
    b.tabelas.messages!.push({
      id: "m1",
      organization_id: ORG,
      contact_id: "c9",
      direction: "inbound",
      created_at: new Date(SEGUNDA_10H.getTime() + 3_600_000).toISOString(),
    });
    const p3 = plataforma();
    const r = await rodadaDaAbordagem(b.admin, { fetch: p3.fetch, agora: () => terca, credenciais });
    expect(p3.chamadas).toHaveLength(0);
    expect(r.parados.respondeu).toBe(1);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "respondeu", telefone: null });
  });

  it("o último toque conclui e apaga o número", async () => {
    const b = cenario({ abordagem_grupo_config: [config(ORG, { dialogos: [D[0]] })] });
    await comFila(b);
    const p = plataforma();
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "concluida", toques: 1, telefone: null });
  });

  it("⭐ a plataforma recusou: falhou, sem reenvio, erro sem o número", async () => {
    const b = cenario();
    await comFila(b);
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ result: "error", code: 400, description: `chat ${TEL} inválido` }), { status: 200 }),
    ) as unknown as typeof globalThis.fetch;
    const r = await rodadaDaAbordagem(b.admin, { fetch, agora: () => SEGUNDA_10H, credenciais, audit: vi.fn(async () => {}) });
    expect(r.falhas).toBe(1);
    const linha = b.tabelas.abordagens_de_grupo![0]!;
    expect(linha).toMatchObject({ estado: "falhou", telefone: null });
    expect(String(linha.ultimo_erro)).not.toContain(TEL);
    // A rodada seguinte não tenta de novo.
    const p = plataforma();
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => new Date(SEGUNDA_10H.getTime() + 600_000), credenciais });
    expect(p.chamadas).toHaveLength(0);
  });

  it("conexão sem credencial: a pessoa volta para a fila, nada sai", async () => {
    const b = cenario();
    await comFila(b);
    const p = plataforma();
    const r = await rodadaDaAbordagem(b.admin, {
      fetch: p.fetch,
      agora: () => SEGUNDA_10H,
      credenciais: (async () => null) as never,
    });
    expect(p.chamadas).toHaveLength(0);
    expect(r.pulados.sem_credencial).toBe(1);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "pendente", telefone: TEL });
  });

  it("organização parada não entra na rodada", async () => {
    const b = cenario();
    await comFila(b);
    b.tabelas.organizations![0]!.status = "suspended";
    const p = plataforma();
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    expect(p.chamadas).toHaveLength(0);
  });
});

describe("o atraso do 1º toque", () => {
  it("⭐ o 1º toque espera 3 minutos depois da entrada", async () => {
    const b = cenario();
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), SEGUNDA_10H, S);
    const p = plataforma();
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => new Date(SEGUNDA_10H.getTime() + 170_000), credenciais });
    expect(p.todas).toHaveLength(0);
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => new Date(SEGUNDA_10H.getTime() + 180_000), credenciais });
    expect(p.chamadas).toHaveLength(1);
  });
});

describe("quem já tem conversa na plataforma", () => {
  it("⭐ o 1º toque roda o diálogo no chat que já existe, sem cadastrar de novo", async () => {
    const b = cenario();
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    const p = plataforma([TEL]);
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    expect(p.todas).toHaveLength(1);
    expect(p.todas[0]).toMatchObject({ action: "dialog_execute", chat_number: TEL, dialog_id: D[0] });
  });

  it("⭐ erro de rede no 1º toque NÃO cadastra de novo (o diálogo pode ter rodado): falhou, sem chat_add", async () => {
    const b = cenario();
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    const acoes: string[] = [];
    const fetch = vi.fn(async (_u: string, init: { body: string }) => {
      acoes.push(new URLSearchParams(init.body).get("action")!);
      throw new Error("timeout");
    }) as unknown as typeof globalThis.fetch;
    const r = await rodadaDaAbordagem(b.admin, { fetch, agora: () => SEGUNDA_10H, credenciais, audit: vi.fn(async () => {}) });
    expect(acoes).toEqual(["dialog_execute"]);
    expect(r.falhas).toBe(1);
  });

  it("⭐ o roteiro do grupo vale no 1º toque", async () => {
    const proprio = "0123456789abcdef0123456a";
    const b = cenario({ abordagem_grupo_config: [config(ORG, { dialogo_por_grupo: { [GRUPO]: proprio } })] });
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    const p = plataforma();
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    expect(p.todas.at(-1)).toMatchObject({ action: "chat_add", dialog_id: proprio });
  });
});

describe("a arrumação (o número não fica guardado sem uso)", () => {
  async function comFila(b: ReturnType<typeof cenario>) {
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
  }

  it("⭐ linha presa em `enviando` há mais de 10 min vira `falhou`, sem reenvio e sem o número", async () => {
    const b = cenario();
    await comFila(b);
    Object.assign(b.tabelas.abordagens_de_grupo![0]!, { estado: "enviando", updated_at: new Date(SEGUNDA_10H.getTime() - 11 * 60_000).toISOString() });
    const p = plataforma();
    const r = await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    expect(p.chamadas).toHaveLength(0);
    expect(r.arrumados.interrompido).toBe(1);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "falhou", telefone: null });
  });

  it("⭐ com um envio em andamento (outra rodada), a organização espera: o espaço entre envios não fura", async () => {
    const b = cenario();
    await comFila(b);
    b.tabelas.abordagens_de_grupo!.push({
      id: "em-envio",
      organization_id: ORG,
      telefone_hash: "e".repeat(64),
      telefone: "5531911112222",
      group_chat_id: GRUPO,
      estado: "enviando",
      toques: 0,
      updated_at: SEGUNDA_10H.toISOString(),
    });
    const p = plataforma();
    const r = await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    expect(p.chamadas).toHaveLength(0);
    expect(r.pulados.outra_rodada).toBe(1);
  });

  it("⭐ chave desligada: a fila é descartada e o número apagado", async () => {
    const b = cenario();
    await comFila(b);
    b.tabelas.abordagem_grupo_config![0]!.ligada = false;
    const p = plataforma();
    const r = await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    expect(p.chamadas).toHaveLength(0);
    expect(r.arrumados.sem_configuracao).toBe(1);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "descartada", motivo: "sem_configuracao", telefone: null });
  });

  it("⭐ esperou mais de 72 h (organização parada, fila que não anda): expira e apaga o número", async () => {
    const b = cenario();
    await comFila(b);
    b.tabelas.organizations![0]!.status = "suspended";
    Object.assign(b.tabelas.abordagens_de_grupo![0]!, { proximo_toque_em: new Date(SEGUNDA_10H.getTime() - 73 * 3_600_000).toISOString() });
    const p = plataforma();
    const r = await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    expect(p.chamadas).toHaveLength(0);
    expect(r.arrumados.expirou).toBe(1);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "descartada", motivo: "expirou", telefone: null });
  });

  it("⭐ a arrumação deixa rastro agregado na organização (só contagens), e a rodada vazia não", async () => {
    const vazia = cenario();
    const auditVazia = vi.fn(async () => {});
    await rodadaDaAbordagem(vazia.admin, { fetch: plataforma().fetch, agora: () => SEGUNDA_10H, credenciais, audit: auditVazia });
    expect(auditVazia).not.toHaveBeenCalled();

    const b = cenario();
    await comFila(b);
    b.tabelas.abordagem_grupo_config![0]!.ligada = false;
    const audit = vi.fn(async () => {});
    await rodadaDaAbordagem(b.admin, { fetch: plataforma().fetch, agora: () => SEGUNDA_10H, credenciais, audit });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "grupo.abordagem_arrumada", organizationId: ORG, metadata: { sem_configuracao: 1 } }),
    );
    expect(JSON.stringify(audit.mock.calls)).not.toContain(TEL);
  });

  it("quem saiu e voltou ao grupo depois de 72 h da 1ª entrada volta à fila e NÃO expira", async () => {
    const b = cenario();
    const antes = new Date(SEGUNDA_10H.getTime() - 100 * 3_600_000);
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), antes, S);
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("leave"), antes, S);
    Object.assign(b.tabelas.abordagens_de_grupo![0]!, { created_at: antes.toISOString() });
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    const p = plataforma();
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, credenciais });
    expect(p.chamadas).toHaveLength(1);
  });

  it("⭐ bloqueado depois do 1º toque: o 2º não sai", async () => {
    const b = cenario();
    await comFila(b);
    await rodadaDaAbordagem(b.admin, { fetch: plataforma().fetch, agora: () => SEGUNDA_10H, credenciais });
    b.tabelas.contacts!.push({ id: "c7", organization_id: ORG, phone_number: "+5531987654321", is_merged_into: null, is_blocked: true });
    const p = plataforma();
    const r = await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => new Date(SEGUNDA_10H.getTime() + 24 * 3_600_000), credenciais });
    expect(p.chamadas).toHaveLength(0);
    expect(r.parados.bloqueado).toBe(1);
  });
});

describe("modo número próprio (PC-092)", () => {
  const PROPRIO = "00000000-0000-4000-8000-0000000000c3";
  const proprio = (extra: Record<string, unknown> = {}) =>
    config(ORG, {
      modo: "canal_proprio",
      canal_proprio_id: PROPRIO,
      mensagens_canal_proprio: [{ texto: "Oi, vi que você se interessou no grupo" }, { texto: "Posso te ajudar?" }],
      ...extra,
    });

  it("o 1º toque sai pelo número próprio com a 1ª mensagem, sem tocar a plataforma externa", async () => {
    const b = cenario({ abordagem_grupo_config: [proprio()] });
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    const enviarPeloCanal = vi.fn(async () => {});
    const p = plataforma();
    const r = await rodadaDaAbordagem(b.admin, { agora: () => SEGUNDA_10H, fetch: p.fetch, credenciais, enviarPeloCanal });
    expect(r.enviados).toBe(1);
    expect(enviarPeloCanal).toHaveBeenCalledWith(b.admin, expect.objectContaining({ org: ORG, canalId: PROPRIO, telefone: TEL, mensagem: { texto: "Oi, vi que você se interessou no grupo" } }));
    expect(p.todas).toHaveLength(0);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "em_sequencia", toques: 1 });
  });

  it("falha no envio próprio: a linha vai a falhou, sem reenvio", async () => {
    const b = cenario({ abordagem_grupo_config: [proprio()] });
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    const r = await rodadaDaAbordagem(b.admin, { agora: () => SEGUNDA_10H, credenciais, enviarPeloCanal: async () => { throw new Error("canal em teste"); } });
    expect(r.falhas).toBe(1);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "falhou", telefone: null });
  });

  it("sem número próprio escolhido a configuração não está pronta: ninguém é chamado", async () => {
    const b = cenario({ abordagem_grupo_config: [proprio({ canal_proprio_id: null })] });
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    const enviarPeloCanal = vi.fn(async () => {});
    await rodadaDaAbordagem(b.admin, { agora: () => SEGUNDA_10H, credenciais, enviarPeloCanal });
    expect(enviarPeloCanal).not.toHaveBeenCalled();
  });
});

describe("limite diário do número próprio", () => {
  it("com o limite batido nas últimas 24h, o 1º toque espera", async () => {
    const PROPRIO = "00000000-0000-4000-8000-0000000000c3";
    const b = cenario({
      abordagem_grupo_config: [
        config(ORG, { modo: "canal_proprio", canal_proprio_id: PROPRIO, mensagens_canal_proprio: [{ texto: "Oi" }], limite_diario: 1 }),
      ],
      abordagens_de_grupo: [
        { id: "ja", organization_id: ORG, telefone_hash: "h0", estado: "concluida", toques: 1, primeiro_toque_em: new Date(SEGUNDA_10H.getTime() - 3_600_000).toISOString(), ultimo_toque_em: new Date(SEGUNDA_10H.getTime() - 3_600_000).toISOString() },
      ],
    });
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    const enviarPeloCanal = vi.fn(async () => {});
    await rodadaDaAbordagem(b.admin, { agora: () => SEGUNDA_10H, credenciais, enviarPeloCanal });
    expect(enviarPeloCanal).not.toHaveBeenCalled();
  });
});

describe("a segunda chamada (PC-124)", () => {
  const D2 = ["abcdef0123456789abcdef01", "abcdef0123456789abcdef02"];
  const naFila = (extra: Record<string, unknown> = {}) => ({
    id: "l1", organization_id: ORG, telefone_hash: "h", telefone: TEL, group_chat_id: GRUPO, estado: "pendente", motivo: null,
    toques: 0, primeiro_toque_em: null, ultimo_toque_em: null, proximo_toque_em: ENTRADA.toISOString(), rechamada: true, ...extra,
  });

  it("⭐ quem é chamado de novo recebe a sequência própria, do primeiro ao último toque, sem o diálogo do grupo", async () => {
    const b = cenario({
      abordagem_grupo_config: [config(ORG, { dialogos_rechamada: D2, rechama_apos_dias: 3, dialogo_por_grupo: { [GRUPO]: D[2] } })],
      abordagens_de_grupo: [naFila()],
    });
    const p = plataforma([TEL]);
    const audit = vi.fn(async () => {});
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, audit, credenciais });
    expect(p.chamadas.map((c) => c.dialog_id)).toEqual([D2[0]]);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "em_sequencia", toques: 1 });
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => new Date(SEGUNDA_10H.getTime() + 24 * 3_600_000), audit, credenciais });
    expect(p.chamadas.map((c) => c.dialog_id)).toEqual(D2);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "concluida", telefone: null });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ toque: 2, de: 2, rechamada: true }) }));
  });

  it("⭐ contato: só com a conversa parada pelo mesmo prazo e sem compromisso marcado, sem depender da chave de contato parado", async () => {
    const rodar = async (horas: number, compromisso: boolean) => {
      const b = cenario({
        organizations: [{ id: ORG, timezone: "America/Sao_Paulo", status: "active", settings: {} }],
        abordagem_grupo_config: [config(ORG, { dialogos_rechamada: D2, rechama_apos_dias: 3 })],
        abordagens_de_grupo: [naFila()],
        contacts: [{ id: "c1", organization_id: ORG, phone_number: `+${TEL}`, is_blocked: false, is_merged_into: null }],
        messages: [{ id: "m1", organization_id: ORG, contact_id: "c1", direction: "inbound", created_at: new Date(SEGUNDA_10H.getTime() - horas * 3_600_000).toISOString() }],
        calendar_appointments: compromisso ? [{ id: "a1", organization_id: ORG, contact_id: "c1", cancelled_at: null, starts_at: new Date(SEGUNDA_10H.getTime() + 86_400_000).toISOString() }] : [],
      });
      const p = plataforma([TEL]);
      await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, audit: vi.fn(async () => {}), credenciais });
      return p.chamadas.length;
    };
    expect(await rodar(30, false)).toBe(0);
    expect(await rodar(80, false)).toBe(1);
    expect(await rodar(80, true)).toBe(0);
  });

  it("⭐ cadência própria (PC-125): de 2 em 2 dias só na segunda chamada, e o domingo passa para a segunda-feira", async () => {
    const proximo = async (rechamada: boolean, intervalo_rechamada_h: number | null) => {
      const b = cenario({ abordagem_grupo_config: [config(ORG, { dialogos_rechamada: D2, intervalo_rechamada_h })], abordagens_de_grupo: [naFila({ rechamada })] });
      await rodadaDaAbordagem(b.admin, { fetch: plataforma([TEL]).fetch, agora: () => SEGUNDA_10H, audit: vi.fn(async () => {}), credenciais });
      return (new Date(b.tabelas.abordagens_de_grupo![0]!.proximo_toque_em as string).getTime() - SEGUNDA_10H.getTime()) / 3_600_000;
    };
    expect(await proximo(true, 48)).toBe(48);
    expect(await proximo(false, 48)).toBe(24);
    expect(await proximo(true, null)).toBe(24);

    // Sexta + 48 h cai no domingo, fora dos dias de envio: sai na segunda, às 9h.
    const DOMINGO_10H = new Date("2026-12-13T13:00:00Z");
    const b = cenario({
      abordagem_grupo_config: [config(ORG, { dialogos_rechamada: D2, intervalo_rechamada_h: 48 })],
      abordagens_de_grupo: [naFila({ estado: "em_sequencia", toques: 1, primeiro_toque_em: "2026-12-11T13:00:00Z", ultimo_toque_em: "2026-12-11T13:00:00Z", proximo_toque_em: DOMINGO_10H.toISOString() })],
    });
    const p = plataforma([TEL]);
    const rodar = (agora: Date) => rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => agora, audit: vi.fn(async () => {}), credenciais });
    await rodar(DOMINGO_10H);
    expect(p.chamadas).toHaveLength(0);
    await rodar(new Date("2026-12-14T12:00:00Z"));
    expect(p.chamadas.map((c) => c.dialog_id)).toEqual([D2[1]]);
  });

  it("a sequência foi esvaziada depois: sai da fila sem mandar nada", async () => {
    const b = cenario({ abordagens_de_grupo: [naFila()] });
    const p = plataforma([TEL]);
    await rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, audit: vi.fn(async () => {}), credenciais });
    expect(p.todas).toHaveLength(0);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "descartada", motivo: "sem_configuracao", telefone: null });
  });
});

describe("a releitura dos votos na rodada (PC-124)", () => {
  const DESDE = "2026-12-10T13:00:00+00:00";
  const pedido = () => cenario({ abordagem_grupo_config: [config(ORG, { recuperar_votos_desde: DESDE })] });
  const rodar = (b: ReturnType<typeof cenario>, p: ReturnType<typeof plataforma>, audit: unknown, recuperarVotos: unknown) =>
    rodadaDaAbordagem(b.admin, { fetch: p.fetch, agora: () => SEGUNDA_10H, audit, credenciais, recuperarVotos } as never);

  it("⭐ com pedido, relê e deixa rastro só com contagens; sem pedido, nem chama", async () => {
    const recuperarVotos = vi.fn(async () => ({ lidos: 4, chamados: 2, terminou: true }));
    const audit = vi.fn(async () => {});
    const r = await rodar(pedido(), plataforma(), audit, recuperarVotos);
    expect(recuperarVotos).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ org: ORG, pedido: { desde: DESDE, falhaDesde: null, tentativas: 0, valemDesde: null } }));
    expect(r.recuperados).toBe(2);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "grupo.votos_recuperados", organizationId: ORG, metadata: { lidos: 4, chamados: 2 } }),
    );
    recuperarVotos.mockClear();
    await rodar(cenario(), plataforma(), audit, recuperarVotos);
    expect(recuperarVotos).not.toHaveBeenCalled();
  });

  it("⭐ a releitura que falha não segura o envio da rodada", async () => {
    const b = pedido();
    await registrarMovimentoNoGrupo(b.admin, { id: "qr-1", organization_id: ORG }, aviso("join"), ENTRADA, S);
    const p = plataforma();
    const r = await rodar(b, p, vi.fn(async () => {}), vi.fn(async () => {
      throw new Error("banco lento");
    }));
    expect(r.recuperados).toBe(0);
    expect(p.chamadas).toHaveLength(1);
  });
});
