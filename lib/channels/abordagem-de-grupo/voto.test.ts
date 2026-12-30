import { describe, expect, it, vi } from "vitest";

import { bancoFalso } from "@/tests/helpers/banco-falso-da-abordagem";

import { ATRASO_DO_PRIMEIRO_TOQUE_S } from "./entrada";
import { hashDoTelefone } from "./regras";
import { lerVoto, normalizarOpcao, opcaoCadastrada, registrarVotoNaEnquete } from "./voto";

/**
 * PC-086: o voto na enquete do grupo, numa opção cadastrada com "chamar",
 * entra na fila da abordagem de grupo (a mesma de quem entra no grupo).
 * Formato do aviso medido em 18/12 no WAHA (grupo de teste).
 */

const ORG = "org-a";
const OUTRA = "org-b";
const GRUPO = "120363000000000001@g.us";
const OUTRO_GRUPO = "120363000000000002@g.us";
const TEL = "553187654321";
const LID = "100000000000001";
const S = "segredo-do-servidor";
const AGORA = new Date("2026-12-14T13:00:00Z");
const SESSAO = { id: "sessao-qr", organization_id: ORG };

const config = (extra: Record<string, unknown> = {}) => ({
  organization_id: ORG,
  ligada: true,
  conexao_oficial_id: "00000000-0000-4000-8000-0000000000a2",
  dialogos: ["0123456789abcdef01234567"],
  dialogo_por_grupo: {},
  grupos: [GRUPO],
  janela_inicio: 9,
  janela_fim: 19,
  dias: [1, 2, 3, 4, 5, 6],
  intervalo_envios_s: 120,
  intervalo_toques_h: 24,
  numeros_ignorados: [],
  ...extra,
});

const enquete = (extra: Record<string, unknown> = {}) => ({
  id: "enq-1",
  organization_id: ORG,
  codigo: "interesse",
  pergunta: "Quer saber mais?",
  opcoes: [
    { valor: "Quero", significado: "", chamar: true },
    { valor: "Agora não", significado: "", chamar: false },
  ],
  ativa: true,
  created_at: "2026-12-01T00:00:00Z",
  ...extra,
});

function cenario(extra: Record<string, Record<string, unknown>[]> = {}) {
  return bancoFalso({
    abordagem_grupo_config: [config()],
    enquetes_do_grupo: [enquete()],
    abordagens_de_grupo: [],
    ...extra,
  });
}

const aviso = (opcoes: string[], quem = `${LID}@lid`, grupo = GRUPO) => ({
  vote: { id: "false_x", selectedOptions: opcoes, timestamp: 1, from: quem, fromMe: false, to: grupo },
  poll: { id: `true_${grupo}_y`, to: grupo, from: "553100000000@c.us", fromMe: true },
});

const tradutor = (tel: string | null = `+${TEL}`) => vi.fn(async (_lid: string) => tel);

describe("o aviso poll.vote (puro)", () => {
  it("lê grupo, quem votou e a opção", () => {
    expect(lerVoto(aviso(["Quero"]))).toEqual({
      grupo: GRUPO,
      quem: `${LID}@lid`,
      opcoes: ["Quero"],
      mensagem: `true_${GRUPO}_y`,
      autorDaEnquete: null,
    });
  });

  it("`participant` vence `from` quando vem", () => {
    const a = aviso(["Quero"], GRUPO);
    (a.vote as Record<string, unknown>).participant = `${TEL}@c.us`;
    expect(lerVoto(a)?.quem).toBe(`${TEL}@c.us`);
  });

  it("voto fora de grupo, sem opção legível ou sem quem votou é ignorado", () => {
    expect(lerVoto(aviso(["Quero"], `${TEL}@c.us`, "553100000001@c.us"))).toBeNull();
    expect(lerVoto({ vote: { from: `${LID}@lid` }, poll: { to: GRUPO } })).toBeNull(); // poll.vote.failed
    expect(lerVoto(aviso(["Quero"], "lixo"))).toBeNull();
    expect(lerVoto(null)).toBeNull();
  });

  it("o voto do próprio número que observa o grupo é ignorado", () => {
    const a = aviso(["Quero"]);
    a.vote.fromMe = true;
    expect(lerVoto(a)).toBeNull();
  });

  it("a opção casa sem acento e sem caixa; enquete inativa não conta", () => {
    expect(normalizarOpcao("  Agora   NÃO ")).toBe("agora nao");
    expect(opcaoCadastrada([enquete()] as never, "agora nao")?.chamar).toBe(false);
    expect(opcaoCadastrada([enquete({ ativa: false })] as never, "Quero")).toBeNull();
  });
});

describe("o voto entra na fila da abordagem", () => {
  it("opção com chamar: linha pendente, 1º toque em 3 minutos, telefone pela tradução do @lid", async () => {
    const b = cenario();
    const resolverLid = tradutor();
    const d = await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Quero"]), { agora: AGORA, segredo: S, resolverLid });
    expect(d).toEqual({ status: "na_fila", novas: 1 });
    expect(resolverLid).toHaveBeenCalledWith(LID);
    const [linha] = b.tabelas.abordagens_de_grupo!;
    expect(linha).toMatchObject({
      organization_id: ORG,
      telefone_hash: hashDoTelefone(TEL, S),
      telefone: TEL,
      group_chat_id: GRUPO,
      observado_por: SESSAO.id,
      estado: "pendente",
      proximo_toque_em: new Date(AGORA.getTime() + ATRASO_DO_PRIMEIRO_TOQUE_S * 1000).toISOString(),
    });
  });

  it("a mesma pessoa votando de novo não cria segunda linha (nem quem já entrou pelo grupo)", async () => {
    const b = cenario();
    await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Quero"]), { agora: AGORA, segredo: S, resolverLid: tradutor() });
    const d = await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Quero"], `${TEL}@c.us`), { agora: AGORA, segredo: S });
    expect(d).toEqual({ status: "na_fila", novas: 0 });
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(1);
  });

  it("troca para opção sem chamar antes do 1º toque: sai da fila e o telefone some", async () => {
    const b = cenario();
    await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Quero"]), { agora: AGORA, segredo: S, resolverLid: tradutor() });
    const d = await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Agora nao"]), { agora: AGORA, segredo: S, resolverLid: tradutor() });
    expect(d).toEqual({ status: "fora_da_fila", encerradas: 1 });
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "descartada", telefone: null, proximo_toque_em: null });

    // E voltar atrás devolve à fila.
    const volta = await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Quero"]), { agora: AGORA, segredo: S, resolverLid: tradutor() });
    expect(volta).toEqual({ status: "na_fila", novas: 1 });
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "pendente", telefone: TEL });
  });

  it("depois do 1º toque, votar sem chamar não mexe na sequência", async () => {
    const b = cenario({
      abordagens_de_grupo: [
        { id: "l1", organization_id: ORG, telefone_hash: hashDoTelefone(TEL, S), telefone: TEL, group_chat_id: GRUPO, estado: "em_sequencia", toques: 1 },
      ],
    });
    const d = await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Agora não"]), { agora: AGORA, segredo: S, resolverLid: tradutor() });
    expect(d).toEqual({ status: "fora_da_fila", encerradas: 0 });
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "em_sequencia", telefone: TEL });
  });

  it("quem parou por já ser contato não volta para a fila pelo voto", async () => {
    const b = cenario({
      abordagens_de_grupo: [
        { id: "l1", organization_id: ORG, telefone_hash: hashDoTelefone(TEL, S), telefone: null, group_chat_id: GRUPO, estado: "descartada", motivo: "ja_e_contato", toques: 0 },
      ],
    });
    const d = await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Quero"]), { agora: AGORA, segredo: S, resolverLid: tradutor() });
    expect(d).toEqual({ status: "na_fila", novas: 0 });
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "descartada", motivo: "ja_e_contato" });
  });

  it("voto com duas opções (aviso passageiro da troca) é ignorado", async () => {
    const b = cenario();
    const d = await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Quero", "Agora não"]), { agora: AGORA, segredo: S, resolverLid: tradutor() });
    expect(d).toEqual({ status: "ignorado", motivo: "voto_com_varias_opcoes" });
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
  });

  it("sem enquete cadastrada com a opção, nada acontece", async () => {
    const b = cenario({ enquetes_do_grupo: [] });
    const d = await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Quero"]), { agora: AGORA, segredo: S, resolverLid: tradutor() });
    expect(d).toEqual({ status: "ignorado", motivo: "sem_enquete" });
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
  });

  // PC-107 — o assistente do CRM cria enquetes que são só postagem.
  const postada = (codigo: string, mensagem_id: string | null, enviada_em = "2026-12-14T12:00:00Z") => ({
    organization_id: ORG, group_chat_id: GRUPO, tipo: "enquete", status: "enviada", enquete_codigo: codigo, mensagem_id, enviada_em,
  });
  const soPostagem = enquete({
    id: "enq-2",
    codigo: "horario",
    so_postagem: true,
    created_at: "2026-11-01T00:00:00Z",
    opcoes: ["Quero", "Agora não"].map((valor) => ({ valor, significado: "", chamar: false })),
  });
  const votar = (b: ReturnType<typeof cenario>, opcao = "Quero", semId = false) => {
    const a = aviso([opcao]);
    if (semId) delete (a.poll as { id?: string }).id;
    return registrarVotoNaEnquete(b.admin, SESSAO, a, { agora: AGORA, segredo: S, resolverLid: tradutor() });
  };

  it.each([["Quero"], ["Agora não"]])("⭐ voto “%s” na enquete que é só postagem não chama nem tira da fila, com a campanha ativa", async (opcao) => {
    const naFila = { id: "l1", organization_id: ORG, telefone_hash: hashDoTelefone(TEL, S), telefone: TEL, group_chat_id: GRUPO, estado: "pendente", toques: 0 };
    // Com o id; sem o id na postagem; sem o id no aviso.
    for (const [mensagem, semId] of [["y", false], [null, false], ["y", true]] as const) {
      const b = cenario({ enquetes_do_grupo: [soPostagem, enquete()], agenda_grupos_postagens: [postada("horario", mensagem)], abordagens_de_grupo: [naFila] });
      expect(await votar(b, opcao, semId), `${mensagem} ${semId}`).toEqual({ status: "ignorado", motivo: "so_postagem" });
      expect(b.tabelas.abordagens_de_grupo).toEqual([naFila]);
    }
  });

  it("⭐ a campanha continua chamando com uma de postagem igual ao lado: postada pela agenda ou à mão", async () => {
    for (const postagens of [
      [postada("horario", "outra"), postada("interesse", "y")],
      [postada("horario", "outra")],
      [postada("horario", null, "2026-12-01T12:00:00Z")], // sem id, mas antiga
      [],
    ]) {
      const b = cenario({ enquetes_do_grupo: [soPostagem, enquete()], agenda_grupos_postagens: postagens });
      expect(await votar(b)).toEqual({ status: "na_fila", novas: 1 });
    }
  });

  it("⭐ id da enquete em formato inesperado não derruba o voto da campanha", async () => {
    const a = aviso(["Quero"]);
    (a.poll as Record<string, unknown>).id = { _serialized: "x" };
    const b = cenario();
    expect(await registrarVotoNaEnquete(b.admin, SESSAO, a, { agora: AGORA, segredo: S, resolverLid: tradutor() })).toEqual({ status: "na_fila", novas: 1 });
  });

  it("⭐ sem enquete de postagem no cadastro, a regra é a de sempre: cadastro trocado, desativado ou sem chamar não perde o voto", async () => {
    const outra = (extra: object) => enquete({ id: "enq-3", codigo: "nova", created_at: "2026-12-10T00:00:00Z", ...extra });
    for (const cadastro of [
      [outra({ ativa: false }), enquete()], // a que foi postada está desativada; outra ativa chama
      [enquete()], // a postada saiu do cadastro
      [enquete(), outra({ opcoes: [{ valor: "Quero", significado: "", chamar: false }] })], // a mais antiga vence
    ]) {
      const b = cenario({ enquetes_do_grupo: cadastro, agenda_grupos_postagens: [postada("nova", "y")] });
      expect(await votar(b)).toEqual({ status: "na_fila", novas: 1 });
    }
  });

  it("enquete de OUTRA organização não vale", async () => {
    const b = cenario({ enquetes_do_grupo: [enquete({ organization_id: OUTRA })] });
    const d = await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Quero"]), { agora: AGORA, segredo: S, resolverLid: tradutor() });
    expect(d).toEqual({ status: "ignorado", motivo: "sem_enquete" });
  });

  it("sem tradução do @lid (histórico desligado), ninguém é abordado", async () => {
    const b = cenario();
    const d = await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Quero"]), { agora: AGORA, segredo: S, resolverLid: tradutor(null) });
    expect(d).toEqual({ status: "ignorado", motivo: "sem_telefone" });
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
  });

  it("chave desligada, grupo fora da lista ou config de outra organização: nada é escrito", async () => {
    for (const b of [
      cenario({ abordagem_grupo_config: [config({ ligada: false })] }),
      cenario({ abordagem_grupo_config: [config({ grupos: [OUTRO_GRUPO] })] }),
      cenario({ abordagem_grupo_config: [config({ organization_id: OUTRA })] }),
    ]) {
      const resolverLid = tradutor();
      expect(await registrarVotoNaEnquete(b.admin, SESSAO, aviso(["Quero"]), { agora: AGORA, segredo: S, resolverLid })).toBeNull();
      expect(resolverLid).not.toHaveBeenCalled();
      expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
    }
  });
});
