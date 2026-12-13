/**
 * PC-073 — as regras puras da resposta por padrão no modelo menor.
 *
 * Nenhum teste aqui chama IA nem banco: a parte que erra (quem é elegível, o
 * que a leitura aceita, o sorteio da amostra, quando o laço para e quando a vez
 * volta ao modelo do agente) é função pura, e é ela que se mede.
 */
import { randomUUID } from "node:crypto";

import type pg from "pg";

import { describe, expect, it } from "vitest";

import { caminhoDoTurno, aberturaComOPadrao, tentarPeloPadrao } from "@/lib/agent-engine/agent/padroes-do-turno";
import { configPadroesNoModeloMenor, lerChaveDosPadroes } from "@/lib/ai/padroes-de-resposta/config";
import {
  blocoDoPadrao,
  desfechoDaTentativa,
  estaNaAmostra,
  lerRespostaDaLeitura,
  motivoDeInelegibilidade,
  nomesDasFerramentasDoPadrao,
  passadaDoPadraoEncerra,
  promptDaLeitura,
  trechoDoCliente,
  type EntradaDaElegibilidade,
  type PadraoDoTurno,
} from "@/lib/ai/padroes-de-resposta/decisao";
import { criarPadraoSchema, editarPadraoSchema, transicaoPermitida } from "@/lib/ai/padroes-de-resposta/servidor";
import { FERRAMENTA_DE_SUBIDA } from "@/lib/ai/padroes-de-resposta/vocabulario";

const P1: PadraoDoTurno = {
  id: "11111111-1111-4111-8111-111111111111",
  codigo: "P1",
  nome: "Abertura",
  quando_vale: "O cliente só cumprimentou.",
  quando_nao_vale: "Veio pergunta junto.",
  exemplos: [{ cliente: "oi", resposta: "Oi! Sou a assistente virtual do escritório. Como posso ajudar?" }],
  ferramentas: [],
  versao: 1,
};
const H3: PadraoDoTurno = { ...P1, id: "22222222-2222-4222-8222-222222222222", codigo: "H3", nome: "Resposta curta" };

const ELEGIVEL: EntradaDaElegibilidade = {
  chaveLigada: true,
  padroesLiberados: 2,
  modeloMenorEscolhido: true,
  ehTeste: false,
  textoDoCliente: "oi",
  temMidia: false,
  equipeNaConversa: false,
};

describe("a chave da empresa", () => {
  it("nasce desligada: ausente, inválida ou qualquer coisa que não seja ligado: true", () => {
    expect(configPadroesNoModeloMenor({}).ligado).toBe(false);
    expect(configPadroesNoModeloMenor(null).ligado).toBe(false);
    expect(lerChaveDosPadroes({ ligado: "true" }).ligado).toBe(false);
    expect(lerChaveDosPadroes({ ligado: true, extra: 1 }).ligado).toBe(false);
    expect(configPadroesNoModeloMenor({ padroes_no_modelo_menor: { ligado: true } }).ligado).toBe(true);
  });
});

describe("quem nunca cai em padrão (antes de qualquer IA)", () => {
  it("a mensagem curta, sem mídia e sem a equipe, com tudo configurado, segue para a leitura", () => {
    expect(motivoDeInelegibilidade(ELEGIVEL)).toBeNull();
  });

  it.each([
    [{ chaveLigada: false }, "chave_desligada"],
    [{ padroesLiberados: 0 }, "sem_padrao_liberado"],
    [{ modeloMenorEscolhido: false }, "sem_modelo_menor_no_painel"],
    [{ ehTeste: true }, "teste_ou_rascunho"],
    [{ temMidia: true }, "midia"],
    [{ textoDoCliente: "   " }, "sem_texto"],
    [{ textoDoCliente: null }, "sem_texto"],
    [{ equipeNaConversa: true }, "equipe_na_conversa"],
  ] as const)("%o → %s", (mudanca, motivo) => {
    expect(motivoDeInelegibilidade({ ...ELEGIVEL, ...mudanca })).toBe(motivo);
  });

  it("mensagem longa (mais de 30 palavras ou 240 caracteres) vai ao modelo do agente", () => {
    expect(motivoDeInelegibilidade({ ...ELEGIVEL, textoDoCliente: Array(31).fill("palavra").join(" ") })).toBe(
      "mensagem_longa",
    );
    expect(motivoDeInelegibilidade({ ...ELEGIVEL, textoDoCliente: "a".repeat(241) })).toBe("mensagem_longa");
    expect(motivoDeInelegibilidade({ ...ELEGIVEL, textoDoCliente: Array(30).fill("sim").join(" ") })).toBeNull();
  });
});

describe("a leitura da situação", () => {
  const liberados = [P1, H3];

  it("aceita só UM código liberado exato, sem ligar para caixa, aspas ou ponto final", () => {
    expect(lerRespostaDaLeitura("P1", liberados)?.codigo).toBe("P1");
    expect(lerRespostaDaLeitura(" `h3`. ", liberados)?.codigo).toBe("H3");
    expect(lerRespostaDaLeitura('"P1"', liberados)?.codigo).toBe("P1");
  });

  it("na dúvida, nenhum: NENHUM, código fora da lista, dois códigos, frase", () => {
    expect(lerRespostaDaLeitura("NENHUM", liberados)).toBeNull();
    expect(lerRespostaDaLeitura("P9", liberados)).toBeNull();
    expect(lerRespostaDaLeitura("P1 ou H3", liberados)).toBeNull();
    expect(lerRespostaDaLeitura("Acho que é P1", liberados)).toBeNull();
    expect(lerRespostaDaLeitura("", liberados)).toBeNull();
  });

  it("o pedido leva quando vale e quando não vale, e NÃO leva os exemplos", () => {
    const { system, user } = promptDaLeitura(liberados, "Posso te ajudar?", "oi");
    expect(system).toContain("NENHUM");
    expect(user).toContain("P1 — Abertura");
    expect(user).toContain("NÃO vale quando: Veio pergunta junto.");
    expect(user).not.toContain(P1.exemplos[0]!.resposta);
    expect(user).toContain('Mensagem do cliente: "oi"');
  });
});

describe("a amostra que fica no modelo do agente", () => {
  it("é estável por contato", () => {
    const id = randomUUID();
    expect(estaNaAmostra(id)).toBe(estaNaAmostra(id));
  });

  it("fica perto de 1 a cada 15 em 10 mil contatos simulados (sem IA)", () => {
    let naAmostra = 0;
    for (let i = 0; i < 10_000; i += 1) if (estaNaAmostra(randomUUID())) naAmostra += 1;
    // 1/15 de 10 mil = 667; folga larga para o acaso, estreita para um sorteio torto.
    expect(naAmostra).toBeGreaterThan(560);
    expect(naAmostra).toBeLessThan(780);
  });
});

describe("as ferramentas do modelo menor", () => {
  it("responder, só as da lista fechada que o agente tem, e a subida — nada de passagem, proposta ou etapa", () => {
    const doAgente = new Set(["send_message", "save_lead_note", "request_human_handoff", "update_lead_state"]);
    const comNota = { ...P1, ferramentas: ["save_lead_note", "get_lead_note", "request_human_handoff"] };
    expect(nomesDasFerramentasDoPadrao(comNota, doAgente)).toEqual(["send_message", "save_lead_note", FERRAMENTA_DE_SUBIDA]);
    expect(nomesDasFerramentasDoPadrao(P1, doAgente)).toEqual(["send_message", FERRAMENTA_DE_SUBIDA]);
  });

  it("o bloco do padrão diz a situação, os exemplos e a saída para o modelo principal", () => {
    const bloco = blocoDoPadrao(P1);
    expect(bloco).toContain("## Situação desta resposta: P1 · Abertura");
    expect(bloco).toContain(P1.exemplos[0]!.resposta);
    expect(bloco).toContain(FERRAMENTA_DE_SUBIDA);
  });

  it("o bloco entra no fim da abertura, sem tocar no resto", () => {
    expect(aberturaComOPadrao([{ role: "user", content: "abertura" }], "BLOCO")).toEqual([
      { role: "user", content: "abertura\n\nBLOCO" },
    ]);
    const partes = aberturaComOPadrao([{ role: "user", content: [{ type: "text", text: "a" }] }], "BLOCO");
    expect(partes[0]!.content).toEqual([
      { type: "text", text: "a" },
      { type: "text", text: "BLOCO" },
    ]);
  });
});

describe("quando o laço do modelo menor para", () => {
  const permitidas = new Set(["send_message", "save_lead_note", "get_lead_note", FERRAMENTA_DE_SUBIDA]);
  const passada = (calls: string[], results: Array<[string, unknown]>) => ({
    toolCalls: calls.map((toolName) => ({ toolName })),
    toolResults: results.map(([toolName, output]) => ({ toolName, output })),
  });

  it("para quando pediu a subida, quando pediu ferramenta fora do padrão e quando o envio foi recusado", () => {
    expect(passadaDoPadraoEncerra(passada([FERRAMENTA_DE_SUBIDA], []), permitidas)).toBe(true);
    expect(passadaDoPadraoEncerra(passada(["request_human_handoff"], []), permitidas)).toBe(true);
    expect(passadaDoPadraoEncerra(passada(["send_message"], [["send_message", { ok: false }]]), permitidas)).toBe(true);
  });

  it("para quando respondeu; segue quando pediu uma leitura junto, ou quando nada aconteceu", () => {
    expect(passadaDoPadraoEncerra(passada(["send_message"], [["send_message", { ok: true }]]), permitidas)).toBe(true);
    expect(
      passadaDoPadraoEncerra(
        passada(["send_message", "get_lead_note"], [["send_message", { ok: true }], ["get_lead_note", { ok: true }]]),
        permitidas,
      ),
    ).toBe(false);
    expect(passadaDoPadraoEncerra(passada([], []), permitidas)).toBe(false);
    expect(passadaDoPadraoEncerra(undefined, permitidas)).toBe(false);
  });
});

describe("⭐ o cliente nunca recebe duas respostas (regra pura)", () => {
  const permitidas = new Set(["send_message", FERRAMENTA_DE_SUBIDA]);

  it("com mensagem já enviada, não há subida — nem se ele pediu a subida depois", () => {
    const passadas = [
      { toolCalls: [{ toolName: "send_message" }], toolResults: [{ toolName: "send_message", output: { ok: true } }] },
      { toolCalls: [{ toolName: FERRAMENTA_DE_SUBIDA }], toolResults: [] },
    ];
    expect(desfechoDaTentativa(1, passadas, permitidas, false, true)).toEqual({ tipo: "respondeu", subidaTardia: true });
    expect(desfechoDaTentativa(1, [], permitidas, true, true)).toEqual({ tipo: "respondeu", subidaTardia: false });
  });

  it("sem envio aceito mas com o turno tocado (bolha que saiu, canal, janela), para — sem subida", () => {
    const recusado = [
      { toolCalls: [{ toolName: "send_message" }], toolResults: [{ toolName: "send_message", output: { ok: false } }] },
    ];
    expect(desfechoDaTentativa(0, recusado, permitidas, false, false)).toEqual({ tipo: "parou" });
    expect(desfechoDaTentativa(0, [], permitidas, true, false)).toEqual({ tipo: "parou" });
  });

  it("sem nada enviado e o turno intocado, a vez volta, com o motivo", () => {
    expect(desfechoDaTentativa(0, [], permitidas, true, true)).toEqual({ tipo: "subiu", motivo: "falhou" });
    expect(
      desfechoDaTentativa(0, [{ toolCalls: [{ toolName: FERRAMENTA_DE_SUBIDA }], toolResults: [] }], permitidas, false, true),
    ).toEqual({ tipo: "subiu", motivo: "pediu_subida" });
    expect(
      desfechoDaTentativa(0, [{ toolCalls: [{ toolName: "create_proposal" }], toolResults: [] }], permitidas, false, true),
    ).toEqual({ tipo: "subiu", motivo: "ferramenta_fora" });
    expect(
      desfechoDaTentativa(
        0,
        [{ toolCalls: [{ toolName: "send_message" }], toolResults: [{ toolName: "send_message", output: { ok: false } }] }],
        permitidas,
        false,
        true,
      ),
    ).toEqual({ tipo: "subiu", motivo: "envio_recusado" });
    expect(desfechoDaTentativa(0, [{ toolCalls: [], toolResults: [] }], permitidas, false, true)).toEqual({
      tipo: "subiu",
      motivo: "nao_respondeu",
    });
  });
});

describe("a rajada do cliente", () => {
  it("o texto é o trecho inteiro depois da última saída; mídia em qualquer mensagem dele conta", () => {
    expect(
      trechoDoCliente([
        { direction: "outbound", body: "Posso ajudar?" },
        { direction: "inbound", body: "oi" },
        { direction: "inbound", body: "queria saber do meu benefício negado" },
      ]),
    ).toEqual({ texto: "oi\nqueria saber do meu benefício negado", temMidia: false });
    expect(
      trechoDoCliente([
        { direction: "outbound", body: "Posso ajudar?" },
        { direction: "inbound", body: "[áudio transcrito] sim", type: "audio" },
        { direction: "inbound", body: "ok" },
      ]).temMidia,
    ).toBe(true);
    expect(trechoDoCliente([{ direction: "outbound", body: "x" }])).toEqual({ texto: null, temMidia: false });
  });
});

/**
 * A tentativa inteira, com o modelo FALSO (sem IA): o falso faz o que um modelo
 * faria — chama as ferramentas que recebeu — e devolve as passadas.
 */
describe("⭐ a tentativa pelo modelo menor (sem IA)", () => {
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
  type Chamada = { toolName: string; input: unknown };
  type Ferramentas = Record<string, { execute?: (i: unknown, o: unknown) => Promise<unknown> }>;

  /** Um "modelo" que pede `chamadas` numa passada só (as ferramentas rodam juntas, como no SDK). */
  function modeloFalso(chamadas: Chamada[], opcoes: { lancaDepois?: boolean } = {}) {
    const recebido: { purpose?: string; tools?: string[] } = {};
    const fn = async (_db: unknown, _cfg: unknown, input: { purpose?: string; tools?: Ferramentas }) => {
      recebido.purpose = input.purpose;
      recebido.tools = Object.keys(input.tools ?? {});
      const resultados = await Promise.all(
        chamadas.map(async (c) => ({ toolName: c.toolName, output: await input.tools![c.toolName]?.execute?.(c.input, {}) })),
      );
      if (opcoes.lancaDepois) throw new Error("o provedor caiu");
      return {
        result: { steps: [{ toolCalls: chamadas.map((c) => ({ toolName: c.toolName })), toolResults: resultados }] },
        callId: "llm-1",
      };
    };
    return { fn: fn as never, recebido };
  }

  function cenario(envio: () => Promise<unknown>) {
    const enviosReais: unknown[] = [];
    const notas: unknown[] = [];
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
      query: async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        return { rows: [] };
      },
    } as never;
    const ferramentasDoAgente = {
      send_message: {
        description: "x",
        execute: async (i: unknown) => {
          enviosReais.push(i);
          return envio();
        },
      },
      save_lead_note: { description: "n", execute: async (i: unknown) => (notas.push(i), { ok: true }) },
      request_human_handoff: { description: "h", execute: async () => ({ ok: true }) },
    } as never;
    return { db, ferramentasDoAgente, enviosReais, notas, queries };
  }

  const base = (c: ReturnType<typeof cenario>, podeSubir = () => true) => ({
    tenantId: "o",
    leadId: "c",
    jobId: null,
    agentId: null,
    padrao: { ...P1, ferramentas: ["save_lead_note"] },
    system: "prefixo do agente",
    abertura: [{ role: "user" as const, content: "abertura" }],
    ferramentasDoAgente: c.ferramentasDoAgente,
    podeSubir,
  });

  it("respondeu: o envio do AGENTE foi usado, pelo ponto agent_turn_padrao, sem passagem nem etapa à mão", async () => {
    const c = cenario(async () => ({ ok: true }));
    const m = modeloFalso([{ toolName: "send_message", input: { body: "Oi!" } }]);
    const r = await tentarPeloPadrao(c.db, {} as never, { log, chamarModelo: m.fn }, base(c));
    expect(r.desfecho).toEqual({ tipo: "respondeu", subidaTardia: false });
    expect(r.turn).not.toBeNull();
    expect(c.enviosReais).toEqual([{ body: "Oi!" }]);
    expect(m.recebido.purpose).toBe("agent_turn_padrao");
    expect(m.recebido.tools).toEqual(["send_message", "save_lead_note", FERRAMENTA_DE_SUBIDA]);
  });

  it("subida e envio na MESMA passada: nada sai, nem a nota; a vez volta e a linha é remarcada", async () => {
    const c = cenario(async () => ({ ok: true }));
    const m = modeloFalso([
      { toolName: FERRAMENTA_DE_SUBIDA, input: {} },
      { toolName: "send_message", input: { body: "Oi!" } },
      { toolName: "save_lead_note", input: { texto: "x" } },
    ]);
    const r = await tentarPeloPadrao(c.db, {} as never, { log, chamarModelo: m.fn }, base(c));
    expect(r.desfecho).toEqual({ tipo: "subiu", motivo: "pediu_subida" });
    expect(r.turn).toBeNull();
    expect(c.enviosReais).toEqual([]);
    expect(c.notas).toEqual([]);
    expect(c.queries.map((q) => q.params)).toContainEqual(["llm-1", "tentativa_subiu:P1"]);
  });

  it("⭐ bolha parcial: o envio devolveu ok:false depois de tocar o canal — NÃO sobe", async () => {
    const c = cenario(async () => ({ ok: false, error: "a 2ª bolha falhou" }));
    const m = modeloFalso([{ toolName: "send_message", input: { body: "Oi!" } }]);
    let canalTocado = false;
    const r = await tentarPeloPadrao(c.db, {} as never, { log, chamarModelo: m.fn }, {
      ...base(c, () => !canalTocado),
      ferramentasDoAgente: {
        ...(c.ferramentasDoAgente as object),
        send_message: {
          description: "x",
          execute: async () => {
            canalTocado = true; // a 1ª bolha saiu
            return { ok: false };
          },
        },
      } as never,
    });
    expect(r.desfecho).toEqual({ tipo: "parou" });
    expect(r.turn).not.toBeNull();
    expect(c.queries.map((q) => q.params)).toContainEqual(["llm-1", "tentativa_parou:P1"]);
  });

  it("UMA candidata por vez: o 2º envio em paralelo é recusado sem passar pela cadeia", async () => {
    const c = cenario(async () => ({ ok: false, error: "vetado" }));
    const m = modeloFalso([
      { toolName: "send_message", input: { body: "Oi!" } },
      { toolName: "send_message", input: { body: "Olá!" } },
    ]);
    const r = await tentarPeloPadrao(c.db, {} as never, { log, chamarModelo: m.fn }, base(c));
    expect(c.enviosReais).toEqual([{ body: "Oi!" }]);
    expect(r.desfecho).toEqual({ tipo: "subiu", motivo: "envio_recusado" });
  });

  it("envio recusado por trava de ensino, turno intocado: a vez volta ao modelo do agente", async () => {
    const c = cenario(async () => ({ ok: false, error: "frase proibida" }));
    const m = modeloFalso([{ toolName: "send_message", input: { body: "Oi!" } }]);
    const r = await tentarPeloPadrao(c.db, {} as never, { log, chamarModelo: m.fn }, base(c));
    expect(r.desfecho).toEqual({ tipo: "subiu", motivo: "envio_recusado" });
  });

  it("o modelo menor cai antes de responder: sobe; cai com o turno tocado: a falha segue o caminho do turno", async () => {
    const c = cenario(async () => ({ ok: true }));
    const caiu = modeloFalso([], { lancaDepois: true });
    const r = await tentarPeloPadrao(c.db, {} as never, { log, chamarModelo: caiu.fn }, base(c));
    expect(r.desfecho).toEqual({ tipo: "subiu", motivo: "falhou" });
    await expect(
      tentarPeloPadrao(c.db, {} as never, { log, chamarModelo: caiu.fn }, base(c, () => false)),
    ).rejects.toThrow("o provedor caiu");
    const depoisDeEnviar = modeloFalso([{ toolName: "send_message", input: { body: "Oi!" } }], { lancaDepois: true });
    await expect(
      tentarPeloPadrao(c.db, {} as never, { log, chamarModelo: depoisDeEnviar.fn }, base(c)),
    ).rejects.toThrow("o provedor caiu");
  });
});

describe("⭐ chave desligada: nenhuma consulta e nenhuma chamada de modelo a mais", () => {
  it("caminhoDoTurno devolve na hora sem tocar no banco", async () => {
    const bancoQueExplode = {
      query: () => {
        throw new Error("o banco não podia ser consultado com a chave desligada");
      },
    } as unknown as pg.Pool;
    const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
    const caminho = await caminhoDoTurno(bancoQueExplode, {} as never, { log }, {
      settingsDaOrg: {},
      tenantId: "o",
      leadId: "c",
      jobId: null,
      agentId: null,
      agente: null,
      conversationId: "v",
      ehTeste: false,
      textoDoCliente: "oi",
      temMidia: false,
      ultimaDaIa: null,
    });
    expect(caminho).toEqual({ tipo: "sem_padrao", motivo: "chave_desligada", situacao: null });
  });
});

describe("o cadastro pela tela", () => {
  const texto = {
    nome: "Abertura",
    quando_vale: "Só oi.",
    quando_nao_vale: "Pergunta junto.",
    exemplos: [{ cliente: "oi", resposta: "Oi!" }],
  };

  it("código em maiúsculas, sem espaço; exemplos de 1 a 3; ferramentas só da lista", () => {
    expect(criarPadraoSchema.safeParse({ ...texto, codigo: "p1" }).data?.codigo).toBe("P1");
    expect(criarPadraoSchema.safeParse({ ...texto, codigo: "P 1" }).success).toBe(false);
    expect(criarPadraoSchema.safeParse({ ...texto, codigo: "P1", exemplos: [] }).success).toBe(false);
    expect(
      criarPadraoSchema.safeParse({ ...texto, codigo: "P1", exemplos: Array(4).fill(texto.exemplos[0]) }).success,
    ).toBe(false);
    expect(criarPadraoSchema.safeParse({ ...texto, codigo: "P1", ferramentas: ["request_human_handoff"] }).success).toBe(
      false,
    );
  });

  it("a edição muda o texto OU o estado, nunca os dois no mesmo clique", () => {
    expect(editarPadraoSchema.safeParse({ estado: "liberado" }).success).toBe(true);
    expect(editarPadraoSchema.safeParse({ texto }).success).toBe(true);
    expect(editarPadraoSchema.safeParse({ estado: "liberado", texto }).success).toBe(false);
  });

  it("liberar só depois da observação; suspender sempre", () => {
    expect(transicaoPermitida("rascunho", "liberado")).toBe(false);
    expect(transicaoPermitida("rascunho", "observacao")).toBe(true);
    expect(transicaoPermitida("observacao", "liberado")).toBe(true);
    expect(transicaoPermitida("suspenso", "liberado")).toBe(true);
    for (const de of ["rascunho", "observacao", "liberado"]) expect(transicaoPermitida(de, "suspenso")).toBe(true);
    expect(transicaoPermitida("liberado", "liberado")).toBe(false);
  });
});
