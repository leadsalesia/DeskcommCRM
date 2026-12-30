import { describe, expect, it, vi } from "vitest";

import { bancoFalso } from "@/tests/helpers/banco-falso-da-abordagem";

import { cortarOpcao, idCurtoDaMensagem, lerEnquetePostada, pareceRecusa, registrarEnquetePostada } from "./enquete-vista";
import { inicioDaRecuperacao, pedirRecuperacao } from "./pedido-de-releitura";
import { MAX_TENTATIVAS, recuperarVotos, VOTOS_POR_RODADA, type FerramentasDoCanal, type PedidoDeReleitura } from "./recuperar";
import { hashDoTelefone, lerConfig } from "./regras";
import { registrarVotoIlegivel, registrarVotoNaEnquete, segueCadastro } from "./voto";

/**
 * PC-124: a enquete que ninguém cadastrou. O formato dos avisos é o medido em
 * 30/12 no WAHA NOWEB (enquete postada pelo celular, voto por `@lid`).
 */

const ORG = "org-a";
const GRUPO = "120363000000000001@g.us";
const OUTRO_GRUPO = "120363000000000002@g.us";
const MSG = "3EB0AAAA1111BBBB2222";
const DONO = "165000000000001@lid";
const ADM = "165000000000002@lid";
const TEL = "553187654321";
const LID = "100000000000001";
const S = "segredo-do-servidor";
const AGORA = new Date("2026-12-30T14:00:00.000Z");
const SESSAO = { id: "sessao-qr", organization_id: ORG };
const SIM = "🙂 sim, quero saber mais";
const NAO = "❌ agora não 🙃";
const PERGUNTA = "Vamos começar juntos?";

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
  chama_sem_cadastro: true,
  rechama_apos_dias: null,
  recuperar_votos_desde: null,
  ...extra,
});

const cenario = (extra: Record<string, Record<string, unknown>[]> = {}) =>
  bancoFalso({
    abordagem_grupo_config: [config()],
    enquetes_do_grupo: [],
    enquetes_vistas: [],
    agenda_grupos_postagens: [],
    abordagens_de_grupo: [],
    webhook_events_log: [],
    ...extra,
  });

const idDaEnquete = (autor = DONO, grupo = GRUPO, msg = MSG) => `${autor === DONO ? "true" : "false"}_${grupo}_${msg}_${autor}`;

const postagem = (autor = DONO, grupo = GRUPO, opcoes = [SIM, NAO], versao = "pollCreationMessageV3") => ({
  id: idDaEnquete(autor, grupo),
  to: grupo,
  from: grupo,
  fromMe: autor === DONO,
  participant: autor,
  _data: {
    message: {
      messageContextInfo: { messageSecret: "x" },
      [versao]: { name: PERGUNTA, options: opcoes.map((optionName) => ({ optionName })), selectableOptionsCount: 0 },
    },
  },
});

const voto = (opcoes: string[], p: { autor?: string; lid?: string; grupo?: string; msg?: string } = {}) => {
  const { autor = DONO, lid = LID, grupo = GRUPO, msg = MSG } = p;
  return {
    poll: { id: idDaEnquete(autor, grupo, msg), to: grupo, from: autor, fromMe: autor === DONO },
    vote: { id: "false_x", to: grupo, from: `${lid}@lid`, fromMe: false, selectedOptions: opcoes },
  };
};

const canal = (administradores: string[] | null = [DONO, ADM]) => ({
  resolverLid: vi.fn(async (lid: string) => (lid === LID ? `+${TEL}` : `+5531900${lid.slice(-6)}`)),
  lerAdministradores: vi.fn(async () => (administradores ? new Set(administradores) : null)),
});
const base = { agora: AGORA, segredo: S };

describe("leitura pura", () => {
  it("reconhece a enquete do NOWEB nas três versões da mensagem, com o grupo e o id curto", () => {
    for (const versao of ["pollCreationMessage", "pollCreationMessageV2", "pollCreationMessageV3"]) {
      expect(lerEnquetePostada(postagem(DONO, GRUPO, [SIM, NAO], versao))).toEqual({
        grupo: GRUPO,
        mensagem: MSG,
        autor: null,
        pergunta: PERGUNTA,
        opcoes: [SIM, NAO],
      });
    }
    expect(lerEnquetePostada(postagem(ADM))?.autor).toBe(ADM);
  });

  it("mensagem comum, enquete fora de grupo e aviso torto não são enquete", () => {
    expect(lerEnquetePostada({ id: "true_x_ABCDEF1234", from: GRUPO, body: "oi", _data: { message: { conversation: "oi" } } })).toBeNull();
    expect(lerEnquetePostada({ ...postagem(), to: `${TEL}@c.us`, from: `${TEL}@c.us` })).toBeNull();
    expect(lerEnquetePostada({ ...postagem(ADM), participant: undefined })).toBeNull();
    expect(lerEnquetePostada(null)).toBeNull();
  });

  it("o id curto sai do composto e do que já é curto; participante nunca é o id", () => {
    expect(idCurtoDaMensagem(idDaEnquete())).toBe(MSG);
    expect(idCurtoDaMensagem(MSG)).toBe(MSG);
    expect(idCurtoDaMensagem(`true_${GRUPO}_y`)).toBeNull();
    expect(idCurtoDaMensagem(null)).toBeNull();
  });

  it.each([
    NAO, "Não", "Agora não 😅", "Ainda não quero", "Ainda não", "Eu não quero", "Acho que não", "Não tenho interesse", "Não posso agora", "Não, obrigada",
    "Quero, mas não agora", "Prefiro particular 🙂", "Quero particular", "Vou esperar mais um pouco", "👎", "Nenhuma", "Nenhuma das opções", "Mais pra frente",
    "Só olhando", "Depois", "Depois eu vejo", "Nunca quis", "Desisti", "Já sou cliente", "Obrigada, não", "Quero não", "Não, já fiz", "Não. Já tenho advogado",
    "Não vou começar agora", "Não quero participar", "Não quero mais", "Não posso este ano", "Quero, mas não posso agora",
    "Não quero contato", "Não quero receber mensagens", "Não me chame", "Não tenho interesse em entrar com processo", "Não vou fazer a cirurgia",
    "Não, já operei", "Não, vou esperar", "Não, só olhando", "Não quero ser chamada",
  ])("recusa: %s", (o) => expect(pareceRecusa(o)).toBe(true));
  it.each([
    SIM, "Quero fazer pelo convênio 🙂", "Tenho dúvidas antes de começar", "Não sei se tenho direito", "Ainda não sei", "Já entrei com o pedido", "Opção A", "Notícias",
    "Não vejo a hora 😍", "Não aguento mais esperar", "Não quero esperar mais", "Não vou desistir", "Não tenho advogado ainda", "Não recebo benefício", "Ainda não pedi",
    "Nunca pedi", "Depois do tratamento", "Não, mas quero saber mais", "Quero, mas não sei como", "Quero pagar parcelado",
    "Não consigo trabalhar", "Não posso trabalhar", "Não quero pagar particular", "Não tenho condições de pagar particular", "Não quero ficar de fora",
    "Não posso ficar sem tratamento", "Quero, mas não posso pagar particular", "Não preciso de laudo?",
    "Não consigo fazer nada", "Não tenho dinheiro", "Não vou esperar mais", "Não quero fazer sozinha", "Não vou fazer a cirurgia particular",
  ])("não é recusa: %s", (o) => expect(pareceRecusa(o)).toBe(false));

  it("opção comprida é cortada sem partir emoji, e o voto nela continua casando", () => {
    const comprida = `${"🙂".repeat(120)} sim`;
    const lida = lerEnquetePostada(postagem(DONO, GRUPO, [comprida]))!.opcoes[0]!;
    expect([...lida]).toHaveLength(100);
    expect(lida.isWellFormed()).toBe(true);
    expect(cortarOpcao(comprida)).toBe(lida);
  });
});

describe("a enquete postada no grupo", () => {
  it("do próprio número: guarda as opções, e a recusa nasce sem chamar", async () => {
    const b = cenario();
    const c = canal();
    await registrarEnquetePostada(b.admin, SESSAO, postagem(), { agora: AGORA, ...c });
    expect(b.tabelas.enquetes_vistas).toHaveLength(1);
    expect(b.tabelas.enquetes_vistas![0]).toMatchObject({
      organization_id: ORG,
      group_chat_id: GRUPO,
      mensagem_id: MSG,
      pergunta: PERGUNTA,
      autor: "proprio",
      opcoes: [
        { valor: SIM, chamar: true },
        { valor: NAO, chamar: false },
      ],
    });
    expect(c.lerAdministradores).not.toHaveBeenCalled();
  });

  it("nenhum identificador de quem postou é guardado", async () => {
    const b = cenario();
    await registrarEnquetePostada(b.admin, SESSAO, postagem(ADM), { agora: AGORA, ...canal() });
    expect(b.tabelas.enquetes_vistas![0]!.autor).toBe("administrador");
    expect(JSON.stringify(b.tabelas.enquetes_vistas)).not.toContain(ADM.split("@")[0]);
  });

  it.each([
    ["chave nova desligada", { chama_sem_cadastro: false }],
    ["abordagem desligada", { ligada: false }],
    ["grupo fora da lista", { grupos: [OUTRO_GRUPO] }],
  ])("%s: nada é escrito", async (_nome, extra) => {
    const b = cenario({ abordagem_grupo_config: [config(extra)] });
    expect(await registrarEnquetePostada(b.admin, SESSAO, postagem(), { agora: AGORA, ...canal() })).toBeNull();
    expect(b.tabelas.enquetes_vistas).toHaveLength(0);
  });

  it("a que saiu pela agenda do CRM segue o cadastro: não é guardada", async () => {
    const b = cenario({ agenda_grupos_postagens: [{ id: "p1", organization_id: ORG, group_chat_id: GRUPO, mensagem_id: MSG }] });
    expect(await registrarEnquetePostada(b.admin, SESSAO, postagem(), { agora: AGORA, ...canal() })).toBeNull();
    expect(b.tabelas.enquetes_vistas).toHaveLength(0);
  });

  it("o mesmo aviso de novo não desfaz a escolha da tela", async () => {
    const b = cenario();
    await registrarEnquetePostada(b.admin, SESSAO, postagem(), { agora: AGORA, ...canal() });
    b.tabelas.enquetes_vistas![0]!.opcoes = [
      { valor: SIM, chamar: false },
      { valor: NAO, chamar: true },
    ];
    await registrarEnquetePostada(b.admin, SESSAO, postagem(), { agora: AGORA, ...canal() });
    expect(b.tabelas.enquetes_vistas).toHaveLength(1);
    expect(b.tabelas.enquetes_vistas![0]!.opcoes).toEqual([
      { valor: SIM, chamar: false },
      { valor: NAO, chamar: true },
    ]);
  });
});

describe("o voto na enquete sem cadastro", () => {
  it("⭐ 'sim' numa enquete do próprio número entra na fila, ligado à enquete", async () => {
    const b = cenario();
    const c = canal();
    await registrarEnquetePostada(b.admin, SESSAO, postagem(), { agora: AGORA, ...c });
    expect(await registrarVotoNaEnquete(b.admin, SESSAO, voto([SIM]), { ...base, ...c })).toEqual({ status: "na_fila", novas: 1 });
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({
      telefone_hash: hashDoTelefone(TEL, S),
      estado: "pendente",
      enquete_vista_id: b.tabelas.enquetes_vistas![0]!.id,
    });
  });

  it("com a chave nova desligada, o mesmo voto é ignorado como hoje", async () => {
    const b = cenario({ abordagem_grupo_config: [config({ chama_sem_cadastro: false })] });
    expect(await registrarVotoNaEnquete(b.admin, SESSAO, voto([SIM]), { ...base, ...canal() })).toEqual({ status: "ignorado", motivo: "sem_enquete" });
    expect(b.tabelas.enquetes_vistas).toHaveLength(0);
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
  });

  it("sem a mensagem original, a enquete nasce do voto e a pessoa é chamada", async () => {
    const b = cenario();
    expect(await registrarVotoNaEnquete(b.admin, SESSAO, voto([SIM]), { ...base, ...canal() })).toEqual({ status: "na_fila", novas: 1 });
    expect(b.tabelas.enquetes_vistas![0]).toMatchObject({ pergunta: null, autor: "proprio", opcoes: [{ valor: SIM, chamar: true }] });
  });

  it("⭐ enquete de administrador chama; de participante comum, nunca", async () => {
    const adm = cenario();
    expect(await registrarVotoNaEnquete(adm.admin, SESSAO, voto([SIM], { autor: ADM }), { ...base, ...canal() })).toEqual({ status: "na_fila", novas: 1 });
    const comum = cenario();
    const d = await registrarVotoNaEnquete(comum.admin, SESSAO, voto([SIM], { autor: ADM }), { ...base, ...canal([DONO]) });
    expect(d).toEqual({ status: "ignorado", motivo: "autor_sem_autoridade" });
    expect(comum.tabelas.abordagens_de_grupo).toHaveLength(0);
  });

  it("sem conseguir confirmar o administrador, não chama; o próximo voto pergunta de novo", async () => {
    const b = cenario();
    const d = await registrarVotoNaEnquete(b.admin, SESSAO, voto([SIM], { autor: ADM }), { ...base, ...canal(null) });
    expect(d).toEqual({ status: "ignorado", motivo: "autor_nao_confirmado" });
    expect(b.tabelas.enquetes_vistas![0]!.autor).toBe("nao_confirmado");
    expect(b.tabelas.abordagem_grupo_config![0]!.recuperar_votos_desde).toBeNull();
    expect(await registrarVotoNaEnquete(b.admin, SESSAO, voto([SIM], { autor: ADM }), { ...base, ...canal() })).toEqual({ status: "na_fila", novas: 1 });
    expect(b.tabelas.enquetes_vistas![0]!.autor).toBe("administrador");
    // Quem votou antes da confirmação não fica para trás: os votos são relidos.
    expect(b.tabelas.abordagem_grupo_config![0]!.recuperar_votos_desde).toBe("2026-12-23T14:00:00.000Z");
  });

  it("dois números no grupo: a enquete do próprio número vale mesmo que o outro a tenha visto antes", async () => {
    const b = cenario();
    await registrarEnquetePostada(b.admin, SESSAO, postagem(ADM), { agora: AGORA, ...canal([DONO]) });
    expect(b.tabelas.enquetes_vistas![0]!.autor).toBe("participante");
    await registrarEnquetePostada(b.admin, { ...SESSAO, id: "outra" }, { ...postagem(), id: idDaEnquete() }, { agora: AGORA, ...canal([DONO]) });
    expect(b.tabelas.enquetes_vistas![0]!.autor).toBe("proprio");
  });

  it("trocou para a recusa antes da 1ª mensagem: sai da fila; e 'sim' e 'não' juntos esperam o aviso final", async () => {
    const b = cenario();
    const o = { ...base, ...canal() };
    await registrarEnquetePostada(b.admin, SESSAO, postagem(), o);
    await registrarVotoNaEnquete(b.admin, SESSAO, voto([SIM]), o);
    expect(await registrarVotoNaEnquete(b.admin, SESSAO, voto([SIM, NAO]), o)).toEqual({ status: "ignorado", motivo: "voto_com_varias_opcoes" });
    expect(b.tabelas.abordagens_de_grupo![0]!.estado).toBe("pendente");
    expect(await registrarVotoNaEnquete(b.admin, SESSAO, voto([NAO]), o)).toEqual({ status: "fora_da_fila", encerradas: 1 });
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "descartada", telefone: null });
  });

  it("duas opções que chamam são um voto normal (enquete de várias respostas)", async () => {
    const b = cenario();
    expect(await registrarVotoNaEnquete(b.admin, SESSAO, voto(["Opção A", "Opção B"]), { ...base, ...canal() })).toEqual({ status: "na_fila", novas: 1 });
  });

  it("a escolha da tela vence a regra do texto", async () => {
    const b = cenario();
    const o = { ...base, ...canal() };
    await registrarEnquetePostada(b.admin, SESSAO, postagem(), o);
    b.tabelas.enquetes_vistas![0]!.opcoes = [
      { valor: SIM, chamar: false },
      { valor: NAO, chamar: true },
    ];
    expect(await registrarVotoNaEnquete(b.admin, SESSAO, voto([NAO]), o)).toEqual({ status: "na_fila", novas: 1 });
  });

  it("enquete cadastrada segue o cadastro, inclusive a que a empresa desligou com a mesma pergunta", async () => {
    const cadastrada = (extra: Record<string, unknown>) => ({
      id: "e1", organization_id: ORG, codigo: "x", pergunta: PERGUNTA, ativa: true, created_at: "2026-12-01T00:00:00Z",
      opcoes: [{ valor: SIM, significado: "", chamar: false }], ...extra,
    });
    const ativa = cenario({ enquetes_do_grupo: [cadastrada({})] });
    expect(await registrarVotoNaEnquete(ativa.admin, SESSAO, voto([SIM]), { ...base, ...canal() })).toEqual({ status: "fora_da_fila", encerradas: 0 });
    // Aparece na tela, para a empresa ver que ela segue o cadastro.
    expect(ativa.tabelas.enquetes_vistas).toHaveLength(1);

    const desligada = cenario({ enquetes_do_grupo: [cadastrada({ ativa: false })] });
    await registrarEnquetePostada(desligada.admin, SESSAO, postagem(), { agora: AGORA, ...canal() });
    expect(await registrarVotoNaEnquete(desligada.admin, SESSAO, voto([SIM]), { ...base, ...canal() })).toEqual({ status: "ignorado", motivo: "sem_enquete" });

    const antiga = cenario({ enquetes_do_grupo: [cadastrada({ ativa: false, pergunta: "Outra coisa?" })] });
    await registrarEnquetePostada(antiga.admin, SESSAO, postagem(), { agora: AGORA, ...canal() });
    expect(await registrarVotoNaEnquete(antiga.admin, SESSAO, voto([SIM]), { ...base, ...canal() })).toEqual({ status: "na_fila", novas: 1 });
  });

  it("⭐ opção que o cadastro não lista continua sem chamar: vale a enquete inteira, não a opção votada", async () => {
    const enquetes_do_grupo = [
      { id: "e1", organization_id: ORG, codigo: "x", pergunta: "Outra escrita", ativa: true, created_at: "2026-12-01T00:00:00Z", opcoes: [{ valor: SIM, significado: "", chamar: true }] },
    ];
    for (const chama_sem_cadastro of [false, true]) {
      const b = cenario({ enquetes_do_grupo, abordagem_grupo_config: [config({ chama_sem_cadastro })] });
      await registrarEnquetePostada(b.admin, SESSAO, postagem(DONO, GRUPO, [SIM, "Já fiz"]), { agora: AGORA, ...canal() });
      expect(await registrarVotoNaEnquete(b.admin, SESSAO, voto(["Já fiz"]), { ...base, ...canal() })).toEqual({ status: "ignorado", motivo: "sem_enquete" });
    }
  });

  it("uma opção em comum não prende ao cadastro uma enquete nova de várias opções", () => {
    const cadastro = [{ ativa: true, pergunta: "Outra", so_postagem: false, opcoes: [{ valor: "Sim", significado: "", chamar: false }] }] as never;
    expect(segueCadastro(cadastro, ["Sim", "Quero", "Talvez", "Conte mais", "Já pedi"], "Nova?")).toBe(false);
    expect(segueCadastro(cadastro, ["sim", "Já fiz"], "Nova?")).toBe(true);
    expect(segueCadastro(cadastro, ["Quero"], "OUTRA")).toBe(true);
  });

  it("⭐ enquete só de postagem não chama, mesmo quando a agenda não guardou o id da mensagem", async () => {
    const b = cenario({
      enquetes_do_grupo: [{ id: "e1", organization_id: ORG, codigo: "p", pergunta: PERGUNTA, ativa: true, so_postagem: true, created_at: "2026-12-01T00:00:00Z", opcoes: [{ valor: SIM, significado: "", chamar: true }] }],
      agenda_grupos_postagens: [{ id: "p1", organization_id: ORG, group_chat_id: GRUPO, tipo: "enquete", status: "enviada", enquete_codigo: "p", mensagem_id: null, enviada_em: "2026-12-30T13:00:00Z" }],
    });
    expect(await registrarVotoNaEnquete(b.admin, SESSAO, voto([SIM]), { ...base, ...canal() })).toEqual({ status: "ignorado", motivo: "so_postagem" });
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
  });

  it("voto que o WhatsApp não abriu: a enquete aparece sem opções e ninguém é chamado", async () => {
    const b = cenario();
    await registrarVotoIlegivel(b.admin, SESSAO, voto([]), { agora: AGORA, ...canal() });
    expect(b.tabelas.enquetes_vistas![0]).toMatchObject({ opcoes: [], pergunta: null, autor: "proprio" });
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
    const off = cenario({ abordagem_grupo_config: [config({ chama_sem_cadastro: false })] });
    await registrarVotoIlegivel(off.admin, SESSAO, voto([]), { agora: AGORA, ...canal() });
    expect(off.tabelas.enquetes_vistas).toHaveLength(0);
  });
});

describe("chamar de novo quem votou outra vez", () => {
  const linha = (extra: Record<string, unknown> = {}) => ({
    id: "l1", organization_id: ORG, telefone_hash: hashDoTelefone(TEL, S), telefone: null, group_chat_id: GRUPO,
    estado: "concluida", motivo: null, toques: 3, primeiro_toque_em: "2026-12-23T15:00:00.000Z", ultimo_toque_em: "2026-12-25T15:00:00.000Z",
    ...extra,
  });
  const D2 = "abcdef0123456789abcdef01";
  const votar = async (dias: number | null, extra: Record<string, unknown> = {}, dialogos_rechamada = [D2]) => {
    const b = cenario({ abordagem_grupo_config: [config({ rechama_apos_dias: dias, dialogos_rechamada })], abordagens_de_grupo: [linha(extra)] });
    const d = await registrarVotoNaEnquete(b.admin, SESSAO, voto([SIM]), { ...base, ...canal() });
    return { d, linha: b.tabelas.abordagens_de_grupo![0]! };
  };

  it("sem a escolha da empresa, quem já recebeu a sequência não volta", async () => {
    const r = await votar(null);
    expect(r.d).toEqual({ status: "na_fila", novas: 0 });
    expect(r.linha.estado).toBe("concluida");
  });
  it("⭐ com 3 dias, volta do zero", async () => {
    const r = await votar(3);
    expect(r.d).toEqual({ status: "na_fila", novas: 1 });
    expect(r.linha).toMatchObject({ estado: "pendente", toques: 0, primeiro_toque_em: null, motivo: null, telefone: TEL, rechamada: true });
  });
  it("⭐ sem a sequência da segunda chamada, ninguém é chamado de novo (a primeira não se repete)", async () => {
    expect((await votar(3, {}, [])).d).toEqual({ status: "na_fila", novas: 0 });
  });
  it("já era contato: segunda chamada; saiu da fila sem receber nada: a primeira", async () => {
    const nunca = { toques: 0, ultimo_toque_em: null, primeiro_toque_em: null, estado: "descartada" };
    expect((await votar(3, { ...nunca, motivo: "ja_e_contato" })).linha).toMatchObject({ estado: "pendente", rechamada: true });
    expect((await votar(3, { ...nunca, motivo: "expirou" })).linha).toMatchObject({ estado: "pendente", rechamada: false });
  });
  it("⭐ quem já recebeu a segunda chamada só recebe outra depois de 30 dias", async () => {
    const segunda = { rechamada: true, toques: 3 };
    expect((await votar(3, segunda)).d).toEqual({ status: "na_fila", novas: 0 });
    expect((await votar(3, { ...segunda, ultimo_toque_em: "2026-11-29T15:00:00.000Z" })).d).toEqual({ status: "na_fila", novas: 1 });
  });
  it("antes do prazo, não volta", async () => {
    expect((await votar(7)).d).toEqual({ status: "na_fila", novas: 0 });
  });
  it.each([
    ["bloqueado", { estado: "descartada", motivo: "bloqueado", ultimo_toque_em: null }],
    ["número ignorado", { estado: "descartada", motivo: "numero_ignorado", ultimo_toque_em: null }],
    ["envio que falhou", { estado: "falhou" }],
    ["sequência andando", { estado: "em_sequencia", telefone: TEL }],
  ])("%s nunca volta por aqui", async (_n, extra) => {
    expect((await votar(3, extra)).d).toEqual({ status: "na_fila", novas: 0 });
  });
});

describe("quem votou antes", () => {
  const DESDE = "2026-12-29T14:00:00.123456+00:00";
  const arquivado = (i: number, payload: unknown, quando: string, extra: Record<string, unknown> = {}) => ({
    id: `w${i}`, organization_id: ORG, provider: "waha", event_type: "poll.vote", channel_session_id: SESSAO.id, received_at: quando, payload, ...extra,
  });
  const rodar = (b: ReturnType<typeof cenario>, c: FerramentasDoCanal = canal(), parar?: number) => {
    const linha = b.tabelas.abordagem_grupo_config![0]!;
    const pedido: PedidoDeReleitura = {
      desde: (linha.recuperar_votos_desde as string | null) ?? DESDE,
      falhaDesde: (linha.recuperar_votos_falha_desde as string | null) ?? null,
      tentativas: Number(linha.recuperar_votos_tentativas ?? 0),
      valemDesde: (linha.votos_valem_desde as string | null) ?? null,
    };
    return recuperarVotos(b.admin, { org: ORG, config: lerConfig(linha), pedido, agora: AGORA, segredo: S, parar, ferramentas: async () => c });
  };

  it("⭐ chama quem votou, com a pergunta vinda da mensagem original, e apaga o pedido", async () => {
    const b = cenario({
      abordagem_grupo_config: [config({ recuperar_votos_desde: DESDE })],
      webhook_events_log: [
        arquivado(0, postagem(), "2026-12-30T13:41:26.000000+00:00", { event_type: "message.any", external_id: idDaEnquete() }),
        arquivado(1, voto([SIM], { lid: "100000000000011" }), "2026-12-30T13:42:00.000001+00:00"),
        arquivado(2, voto([NAO], { lid: "100000000000012" }), "2026-12-30T13:43:00.000001+00:00"),
      ],
    });
    expect(await rodar(b)).toEqual({ lidos: 2, chamados: 1, terminou: true });
    expect(b.tabelas.enquetes_vistas![0]).toMatchObject({ pergunta: PERGUNTA, opcoes: [{ valor: SIM, chamar: true }, { valor: NAO, chamar: false }] });
    expect(b.tabelas.abordagem_grupo_config![0]!.recuperar_votos_desde).toBeNull();
    expect((await rodar(b)).chamados).toBe(0);
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(1);
  });

  it("vale o último voto da pessoa: 'sim' trocado por 'não' não chama", async () => {
    const b = cenario({
      webhook_events_log: [arquivado(1, voto([SIM]), "2026-12-30T13:42:00+00:00"), arquivado(2, voto([NAO]), "2026-12-30T13:43:00+00:00")],
    });
    expect((await rodar(b)).chamados).toBe(0);
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
  });

  it("enquete cadastrada depois do voto também chama quem já tinha votado", async () => {
    const b = cenario({
      enquetes_do_grupo: [{ id: "e1", organization_id: ORG, codigo: "x", pergunta: PERGUNTA, ativa: true, created_at: "2026-12-30T14:16:00Z", opcoes: [{ valor: SIM, significado: "", chamar: true }] }],
      webhook_events_log: [arquivado(1, voto([SIM]), "2026-12-30T13:42:00+00:00")],
    });
    expect((await rodar(b)).chamados).toBe(1);
  });

  it("anda em porções, sem perder nem repetir, e não atropela um pedido novo", async () => {
    const n = VOTOS_POR_RODADA + 5;
    const b = cenario({
      abordagem_grupo_config: [config({ recuperar_votos_desde: DESDE })],
      webhook_events_log: Array.from({ length: n }, (_, i) =>
        arquivado(i, voto([SIM], { lid: `1000000001${String(i).padStart(5, "0")}` }), `2026-12-30T13:${String(10 + i).padStart(2, "0")}:00.000001+00:00`),
      ),
    });
    const primeira = await rodar(b);
    expect(primeira).toEqual({ lidos: VOTOS_POR_RODADA, chamados: VOTOS_POR_RODADA, terminou: false });
    const meio = b.tabelas.abordagem_grupo_config![0]!.recuperar_votos_desde as string;
    expect(meio).toContain(".000001");
    expect(await rodar(b)).toEqual({ lidos: 5, chamados: 5, terminou: true });
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(n);

    // Um pedido novo, feito enquanto a rodada lia, continua de pé.
    const c = b.tabelas.abordagem_grupo_config![0]!;
    c.recuperar_votos_desde = DESDE;
    const lendo = { ...canal(), resolverLid: async () => ((c.recuperar_votos_desde = "2026-12-28T00:00:00+00:00"), `+${TEL}`) };
    await rodar(b, lendo);
    expect(c.recuperar_votos_desde).toBe("2026-12-28T00:00:00+00:00");
  });

  it("⭐ voto antigo não passa por cima do que veio depois: recusa em outra enquete, saída do grupo, linha já tratada", async () => {
    const outra = "3EB0CCCC1111DDDD2222";
    const depois = cenario({
      webhook_events_log: [
        arquivado(1, voto([SIM]), "2026-12-30T13:42:00+00:00"),
        arquivado(2, voto([NAO], { msg: outra }), "2026-12-30T13:43:00+00:00"),
      ],
    });
    expect((await rodar(depois)).chamados).toBe(0);
    for (const motivo of [null, "saiu_do_grupo"]) {
      const parada = { id: "l1", organization_id: ORG, telefone_hash: hashDoTelefone(TEL, S), telefone: null, group_chat_id: GRUPO, estado: "descartada", motivo, toques: 0, ultimo_toque_em: null };
      const rodarCom = async (updated_at: string) => {
        const b = cenario({ abordagens_de_grupo: [{ ...parada, updated_at }], webhook_events_log: [arquivado(1, voto([SIM]), "2026-12-30T13:42:00+00:00")] });
        return (await rodar(b)).chamados;
      };
      expect(await rodarCom("2026-12-30T13:50:00+00:00")).toBe(0);
      expect(await rodarCom("2026-12-30T13:30:00+00:00")).toBe(1);
    }
  });

  it("⭐ trocou para 'não' enquanto a rodada lia: sai da fila antes da 1ª mensagem", async () => {
    const b = cenario({ webhook_events_log: [arquivado(1, voto([SIM]), "2026-12-30T13:42:00+00:00")] });
    const c = { ...canal(), resolverLid: async () => {
      if (b.tabelas.webhook_events_log!.length === 1) b.tabelas.webhook_events_log!.push(arquivado(2, voto([NAO]), "2026-12-30T13:59:59+00:00"));
      return `+${TEL}`;
    } };
    await rodar(b, c);
    expect(b.tabelas.abordagens_de_grupo![0]).toMatchObject({ estado: "descartada", telefone: null });
  });

  it("⭐ o canal não traduziu o número: tenta de novo, sem perder o voto, e desiste depois do teto", async () => {
    const pedido = { abordagem_grupo_config: [config({ recuperar_votos_desde: DESDE })] };
    const log = [arquivado(1, voto([SIM]), "2026-12-30T13:42:00.000001+00:00"), arquivado(2, voto([SIM], { lid: "100000000000012" }), "2026-12-30T13:43:00.000001+00:00")];
    const b = cenario({ ...pedido, webhook_events_log: log });
    const mudo = { ...canal(), resolverLid: async (lid: string) => (lid === LID ? null : "+5531900000012") };
    expect(await rodar(b, mudo)).toEqual({ lidos: 2, chamados: 1, terminou: false });
    expect(b.tabelas.abordagem_grupo_config![0]).toMatchObject({ recuperar_votos_desde: "2026-12-30T13:41:59.999Z", recuperar_votos_falha_desde: null, recuperar_votos_tentativas: 1 });
    expect(await rodar(b)).toEqual({ lidos: 2, chamados: 1, terminou: true });
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(2);
    expect(b.tabelas.abordagem_grupo_config![0]).toMatchObject({ recuperar_votos_desde: null, recuperar_votos_tentativas: 0 });

    const nunca = cenario({ ...pedido, webhook_events_log: log.slice(0, 1) });
    let rodadas = 0;
    while (!(await rodar(nunca, mudo)).terminou) rodadas += 1;
    expect(rodadas).toBe(MAX_TENTATIVAS - 1);
    expect(nunca.tabelas.abordagem_grupo_config![0]!.recuperar_votos_desde).toBeNull();
  });

  it("⭐ número fora do ar: espera ele voltar sem perguntar nada ao canal nem gastar tentativa", async () => {
    const b = cenario({ abordagem_grupo_config: [config({ recuperar_votos_desde: DESDE })], webhook_events_log: [arquivado(1, voto([SIM]), "2026-12-30T13:42:00+00:00")] });
    const c = canal();
    for (let k = 0; k < MAX_TENTATIVAS + 5; k += 1) expect((await rodar(b, { ...c, foraDoAr: true })).terminou).toBe(false);
    expect(c.resolverLid).not.toHaveBeenCalled();
    expect(b.tabelas.abordagem_grupo_config![0]!.recuperar_votos_tentativas).toBe(0);
    expect(await rodar(b)).toEqual({ lidos: 1, chamados: 1, terminou: true });
  });

  it("⭐ a recusa numa enquete de participante comum não cala o 'sim' da campanha; na de administrador, cala", async () => {
    const outra = "3EB0EEEE1111FFFF2222";
    const montar = () =>
      cenario({
        webhook_events_log: [
          arquivado(1, voto([SIM]), "2026-12-30T13:42:00+00:00"),
          arquivado(2, voto([NAO], { msg: outra, autor: ADM }), "2026-12-30T13:43:00+00:00"),
        ],
      });
    const chamadosNoFim = async (administradores: string[]) => {
      const banco = montar();
      while (!(await rodar(banco, canal(administradores))).terminou);
      return banco.tabelas.abordagens_de_grupo!.length;
    };
    expect(await chamadosNoFim([DONO])).toBe(1);
    expect(await chamadosNoFim([DONO, ADM])).toBe(0);
    // Sem saber quem postou, o "sim" espera; confirmado, a recusa vale.
    const b = montar();
    expect(await rodar(b, canal(null))).toMatchObject({ chamados: 0, terminou: false });
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
    while (!(await rodar(b, canal([DONO, ADM]))).terminou);
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(0);
  });

  it("saiu da fila porque a empresa desligou a chave: o voto traz de volta, relido ou na hora", async () => {
    const parada = { id: "l1", organization_id: ORG, telefone_hash: hashDoTelefone(TEL, S), telefone: null, group_chat_id: GRUPO, estado: "descartada", motivo: "sem_configuracao", toques: 0, ultimo_toque_em: null, updated_at: "2026-12-30T13:50:00+00:00" };
    const relido = cenario({ abordagens_de_grupo: [parada], webhook_events_log: [arquivado(1, voto([SIM]), "2026-12-30T13:42:00+00:00")] });
    expect((await rodar(relido)).chamados).toBe(1);
    const naHora = cenario({ abordagens_de_grupo: [parada] });
    expect(await registrarVotoNaEnquete(naHora.admin, SESSAO, voto([SIM]), { ...base, ...canal() })).toEqual({ status: "na_fila", novas: 1 });
  });

  it("acabou o tempo da rodada: para onde está, sem apagar o pedido", async () => {
    const b = cenario({ abordagem_grupo_config: [config({ recuperar_votos_desde: DESDE })], webhook_events_log: [arquivado(1, voto([SIM]), "2026-12-30T13:42:00+00:00")] });
    expect(await rodar(b, canal(), Date.now() - 1)).toEqual({ lidos: 0, chamados: 0, terminou: false });
    expect(b.tabelas.abordagem_grupo_config![0]!.recuperar_votos_desde).toBe(DESDE);
  });

  it("⭐ a empresa disse que só valem os votos daqui para a frente: nenhum pedido alcança os de antes", async () => {
    const b = cenario({
      abordagem_grupo_config: [config({ votos_valem_desde: "2026-12-30T13:42:30+00:00" })],
      webhook_events_log: [arquivado(1, voto([SIM]), "2026-12-30T13:42:00+00:00"), arquivado(2, voto([SIM], { lid: "100000000000012" }), "2026-12-30T13:43:00+00:00")],
    });
    expect(await pedirRecuperacao(b.admin, ORG, AGORA)).toBe(true);
    expect(b.tabelas.abordagem_grupo_config![0]!.recuperar_votos_desde).toBe("2026-12-30T13:42:30+00:00");
    expect(await rodar(b)).toEqual({ lidos: 1, chamados: 1, terminou: true });
    // Nem um pedido antigo, que sobrou de antes do corte.
    const c = b.tabelas.abordagem_grupo_config![0]!;
    c.recuperar_votos_desde = DESDE;
    b.tabelas.abordagens_de_grupo = [];
    expect(await rodar(b)).toEqual({ lidos: 1, chamados: 1, terminou: true });
  });

  it("⭐ canal lento ao dizer quem administra não segura os votos sem relação com a dúvida", async () => {
    const outra = "3EB0EEEE1111FFFF3333";
    const b = cenario({
      abordagem_grupo_config: [config({ recuperar_votos_desde: DESDE })],
      webhook_events_log: [
        arquivado(1, voto([SIM]), "2026-12-30T13:42:00+00:00"),
        arquivado(2, voto([SIM], { lid: "100000000000012" }), "2026-12-30T13:42:30+00:00"),
        arquivado(3, voto([NAO], { msg: outra, autor: ADM }), "2026-12-30T13:43:00+00:00"),
      ],
    });
    const c = { ...canal(), lerAdministradores: async () => { throw new Error("tempo"); } };
    expect((await rodar(b, c)).chamados).toBe(1);
    expect(b.tabelas.abordagens_de_grupo).toHaveLength(1);
  });

  it("nunca lê antes de 7 dias, e a data do banco volta inteira", () => {
    expect(inicioDaRecuperacao(AGORA, "2026-01-01T00:00:00+00:00")).toBe("2026-12-23T14:00:00.000Z");
    expect(inicioDaRecuperacao(AGORA)).toBe("2026-12-23T14:00:00.000Z");
    expect(inicioDaRecuperacao(AGORA, DESDE)).toBe(DESDE);
  });
});
