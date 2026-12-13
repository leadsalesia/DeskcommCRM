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

import { caminhoDoTurno, aberturaComOPadrao } from "@/lib/agent-engine/agent/padroes-do-turno";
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

describe("⭐ o cliente nunca recebe duas respostas", () => {
  const permitidas = new Set(["send_message", FERRAMENTA_DE_SUBIDA]);

  it("com mensagem já enviada, não há subida — nem se ele pediu a subida depois", () => {
    const passadas = [
      { toolCalls: [{ toolName: "send_message" }], toolResults: [{ toolName: "send_message", output: { ok: true } }] },
      { toolCalls: [{ toolName: FERRAMENTA_DE_SUBIDA }], toolResults: [] },
    ];
    expect(desfechoDaTentativa(1, passadas, permitidas, false)).toEqual({ tipo: "respondeu", subidaTardia: true });
    expect(desfechoDaTentativa(1, [], permitidas, true)).toEqual({ tipo: "respondeu", subidaTardia: false });
  });

  it("sem nada enviado, a vez volta, com o motivo", () => {
    expect(desfechoDaTentativa(0, [], permitidas, true)).toEqual({ tipo: "subiu", motivo: "falhou" });
    expect(
      desfechoDaTentativa(0, [{ toolCalls: [{ toolName: FERRAMENTA_DE_SUBIDA }], toolResults: [] }], permitidas, false),
    ).toEqual({ tipo: "subiu", motivo: "pediu_subida" });
    expect(
      desfechoDaTentativa(0, [{ toolCalls: [{ toolName: "create_proposal" }], toolResults: [] }], permitidas, false),
    ).toEqual({ tipo: "subiu", motivo: "ferramenta_fora" });
    expect(
      desfechoDaTentativa(
        0,
        [{ toolCalls: [{ toolName: "send_message" }], toolResults: [{ toolName: "send_message", output: { ok: false } }] }],
        permitidas,
        false,
      ),
    ).toEqual({ tipo: "subiu", motivo: "envio_recusado" });
    expect(desfechoDaTentativa(0, [{ toolCalls: [], toolResults: [] }], permitidas, false)).toEqual({
      tipo: "subiu",
      motivo: "nao_respondeu",
    });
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
