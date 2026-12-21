import { describe, expect, it } from "vitest";

import { bancoFalso } from "@/tests/helpers/banco-falso-da-abordagem";

import { lerInteracao, registrarInteracaoNaPostagem } from "./interacao";

const ORG = "org-a";
const GRUPO = "120363000000000001@g.us";
const OUTRO_GRUPO = "120363000000000002@g.us";
const TEL = "553187654321";
const SESSAO = { id: "sessao-qr", organization_id: ORG };
const AGORA = new Date("2026-12-14T13:00:00Z");
const ID = "3EB0AAAA1111BBBB2222";

const abordagem = { organization_id: ORG, ligada: true, conexao_oficial_id: "00000000-0000-4000-8000-0000000000a2", dialogos: ["0123456789abcdef01234567"], dialogo_por_grupo: {}, grupos: [GRUPO], janela_inicio: 9, janela_fim: 19, dias: [1, 2, 3, 4, 5, 6], intervalo_envios_s: 120, intervalo_toques_h: 24, numeros_ignorados: [] };

function cenario(agenda: Record<string, unknown> = {}) {
  return bancoFalso({
    abordagem_grupo_config: [abordagem],
    agenda_grupos_config: [{ organization_id: ORG, ligada: true, ritmo_unidade: "dia", ritmo_maximo: 2, janela_inicio: 8, janela_fim: 20, dias: [1, 2, 3, 4, 5, 6], gatilho_resposta: true, gatilho_reacao: true, ...agenda }],
    agenda_grupos_postagens: [{ id: "p1", organization_id: ORG, group_chat_id: GRUPO, mensagem_id: ID, status: "enviada" }],
    abordagens_de_grupo: [],
  });
}

const resposta = (extra: Record<string, unknown> = {}) => ({
  id: "false_x_Z",
  from: GRUPO,
  participant: `${TEL}@c.us`,
  fromMe: false,
  body: "quero",
  replyTo: { id: `true_${GRUPO}_${ID}` },
  ...extra,
});
const reacao = (texto = "❤️") => ({ id: "r1", from: GRUPO, participant: `${TEL}@c.us`, fromMe: false, reaction: { text: texto, messageId: `true_${GRUPO}_${ID}` } });

describe("leitura da interação", () => {
  it("resposta e reação de terceiro em grupo", () => {
    expect(lerInteracao("message", resposta())).toMatchObject({ tipo: "resposta", grupo: GRUPO });
    expect(lerInteracao("message.reaction", reacao())).toMatchObject({ tipo: "reacao" });
  });
  it("ignora o próprio número, remoção de reação, conversa 1:1 e mensagem sem citação", () => {
    expect(lerInteracao("message", resposta({ fromMe: true }))).toBeNull();
    expect(lerInteracao("message.reaction", reacao(""))).toBeNull();
    expect(lerInteracao("message", resposta({ from: `${TEL}@c.us` }))).toBeNull();
    expect(lerInteracao("message", resposta({ replyTo: null }))).toBeNull();
  });
  it("lê a citação crua do contextInfo", () => {
    const p = resposta({ replyTo: undefined, _data: { message: { extendedTextMessage: { contextInfo: { stanzaId: ID } } } } });
    expect(lerInteracao("message", p)).toMatchObject({ alvo: ID });
  });
});

describe("interação com postagem da agenda", () => {
  it("resposta à postagem põe o autor na fila", async () => {
    const b = cenario();
    const r = await registrarInteracaoNaPostagem(b.admin, SESSAO, "message", resposta(), { agora: AGORA, segredo: "s" });
    expect(r).toEqual({ status: "na_fila", novas: 1 });
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(1);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ telefone: TEL, group_chat_id: GRUPO, estado: "pendente" });
  });

  it("reação à postagem também, e a segunda vez não duplica", async () => {
    const b = cenario();
    await registrarInteracaoNaPostagem(b.admin, SESSAO, "message.reaction", reacao(), { agora: AGORA, segredo: "s" });
    await registrarInteracaoNaPostagem(b.admin, SESSAO, "message.reaction", reacao(), { agora: AGORA, segredo: "s" });
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(1);
  });

  it("com a chave da reação desligada, a reação não faz nada (a resposta segue)", async () => {
    const b = cenario({ gatilho_reacao: false });
    expect(await registrarInteracaoNaPostagem(b.admin, SESSAO, "message.reaction", reacao(), { agora: AGORA, segredo: "s" })).toBeNull();
    expect(await registrarInteracaoNaPostagem(b.admin, SESSAO, "message", resposta(), { agora: AGORA, segredo: "s" })).toMatchObject({ status: "na_fila" });
  });

  it("chaves desligadas por padrão: nada", async () => {
    const b = cenario({ gatilho_resposta: undefined, gatilho_reacao: undefined });
    expect(await registrarInteracaoNaPostagem(b.admin, SESSAO, "message", resposta(), { agora: AGORA, segredo: "s" })).toBeNull();
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
  });

  it("resposta a mensagem que não é postagem da agenda: ignorada", async () => {
    const b = cenario();
    const r = await registrarInteracaoNaPostagem(b.admin, SESSAO, "message", resposta({ replyTo: { id: "OUTRA_MSG" } }), { agora: AGORA, segredo: "s" });
    expect(r).toEqual({ status: "ignorado", motivo: "nao_e_postagem" });
  });

  it("grupo fora da lista da abordagem: nada", async () => {
    const b = cenario();
    expect(await registrarInteracaoNaPostagem(b.admin, SESSAO, "message", resposta({ from: OUTRO_GRUPO }), { agora: AGORA, segredo: "s" })).toBeNull();
  });

  it("@lid sem tradução: ignorado sem telefone", async () => {
    const b = cenario();
    const r = await registrarInteracaoNaPostagem(b.admin, SESSAO, "message", resposta({ participant: "100000000000001@lid" }), { agora: AGORA, segredo: "s" });
    expect(r).toEqual({ status: "ignorado", motivo: "sem_telefone" });
  });
});
