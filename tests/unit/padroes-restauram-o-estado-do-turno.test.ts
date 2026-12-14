/**
 * PC-073 — A SUBIDA DEVOLVE O TURNO COMO ESTAVA.
 *
 * Quando o modelo menor devolve a vez sem nada ter saído, o modelo do agente
 * responde no MESMO turno. Os contadores dos fail-safes da cadeia de envio são
 * do turno: a 2ª recusa da mesma trava abre caso, solta o envio ou move o funil.
 * Se a tentativa do modelo menor gastasse a 1ª recusa, o modelo do agente
 * começaria sem a chance de ensino — e uma frase barrada sairia, ou um caso
 * abriria por um veto que nem foi dele.
 *
 * Esta cerca lê a FONTE: todo contador `let …VetoCount`/`…BarradasNoTurno` do
 * turno, mais `tentativasDeEnvio` e `vetosSemFonteNoTurno`, tem de estar no
 * retrato antes da tentativa e na restauração da subida — e `vetosDoTurno`
 * volta ao comprimento de antes. Contador novo que alguém criar e esquecer de
 * restaurar reprova aqui.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const FONTE = readFileSync(path.join(process.cwd(), "lib/agent-engine/agent/inbound-turn.ts"), "utf8");

function blocoEntre(inicio: string, fim: string): string {
  const i = FONTE.indexOf(inicio);
  expect(i, `âncora ausente: ${inicio}`).toBeGreaterThan(-1);
  const j = FONTE.indexOf(fim, i);
  expect(j, `âncora ausente: ${fim}`).toBeGreaterThan(i);
  return FONTE.slice(i, j);
}

describe("a subida do padrão devolve os contadores do turno", () => {
  const contadoresDoTurno = Array.from(
    FONTE.matchAll(/^ {2}let ([a-zA-Z]+(?:VetoCount|BarradasNoTurno|SemFonteNoTurno)) = 0;/gm),
    (m) => m[1]!,
  );
  const esperados = ["tentativasDeEnvio", ...contadoresDoTurno];

  it("a varredura acha os contadores (sem isto a cerca passaria vazia)", () => {
    expect(contadoresDoTurno.length).toBeGreaterThanOrEqual(6);
    expect(contadoresDoTurno).toContain("casePromiseVetoCount");
    expect(contadoresDoTurno).toContain("internalVocabularyVetoCount");
  });

  it("todo contador entra no retrato e volta na subida; os vetos voltam ao comprimento de antes", () => {
    const retrato = blocoEntre("const contadoresAntesDoPadrao = {", "};");
    const subida = blocoEntre("if (tentativa.desfecho.tipo === 'subiu') {", "situacaoDoPadrao = `subiu:");
    for (const nome of esperados) {
      expect(retrato, `${nome} fora do retrato antes da tentativa`).toContain(`${nome},`);
      expect(subida, `${nome} não volta na subida`).toContain(`${nome},`);
    }
    expect(subida).toContain("} = contadoresAntesDoPadrao);");
    expect(subida).toContain("vetosDoTurno.length = vetosAntes;");
  });

  it("a subida só acontece com o turno intocado — a regra lê o turno, não a ferramenta", () => {
    const pode = blocoEntre("podeSubir: () =>", "},\n        );");
    for (const termo of [
      "seq === seqAntes",
      "outcomes.length === enviadasAntes",
      "runError === null",
      "!turnoDescartado",
      "!optedOutThisTurn",
      "!capDeEnvioAtingido()",
      "TRAVAS_QUE_CALAM",
    ]) {
      expect(pode, `podeSubir sem ${termo}`).toContain(termo);
    }
  });

  it("chave desligada: a chamada de sempre recebe só o que recebia (a marca é spread condicional)", () => {
    expect(FONTE).toContain("...(situacaoDoPadrao !== null ? { situacaoDoPadrao } : {}),");
    expect(FONTE).toContain("    const turn = turnoPeloPadrao ?? await runModelCall(");
  });
});

describe("a tentativa do padrão usa o mesmo teto de tempo do agente", () => {
  it("o disjuntor da tentativa recebe umaTentativa com ferramentaTempoMaximoMs", () => {
    const bloco = blocoEntre("ferramentasDoAgente: wrapToolsWithBreaker(", "podeSubir:");
    expect(bloco).toMatch(/umaTentativa:/);
    expect(bloco).toMatch(/tempoMaximoMs: deps\.knobs\.ferramentaTempoMaximoMs/);
  });

  it("o turno da passagem entre agentes nunca entra em padrão", () => {
    expect(FONTE).toMatch(
      /if \(!preview && liveJob\(\)\.kind === 'inbound_turn' && input\.turnoDaPassagem !== true\) \{\n\s*\/\/ A rajada inteira/,
    );
  });
});

