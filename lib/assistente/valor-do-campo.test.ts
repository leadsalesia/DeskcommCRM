/** PC-107 — o valor que a pessoa escreve, o que fica gravado e o que a prévia mostra. */
import { describe, expect, it } from "vitest";

import { trechoSensivel } from "./avisos";
import type { CampoDoContexto } from "./contexto";
import { descreverCampo, lerValor, mostrarValor, numeroDoTexto } from "./valor-do-campo";

const t = (s: string) => s;
const campo = (tipo: string, extra: Partial<CampoDoContexto> = {}): CampoDoContexto => ({ chave: "x", nome: "Campo", pipeline_id: "f", tipo, opcoes: [], aceita_novo: false, ...extra });
const opcoes = [{ value: "bpc", label: "BPC/LOAS", aliases: ["loas"] }, { value: "apo", label: "Aposentadoria" }];
const ida = (c: CampoDoContexto, texto: string) => {
  const r = lerValor(c, texto);
  return r.ok ? [r.valor, mostrarValor(c, r.valor, t)] : r.erro;
};

describe("valor do campo do card", () => {
  it.each([
    ["10.5", 10.5], ["10,5", 10.5], ["1500.50", 1500.5], ["1.500,50", 1500.5], ["1,500.50", 1500.5], ["5.000", 5000], ["1.234.567", 1234567],
    ["R$ 5.000,00", 5000], ["42", 42], ["-3,5", -3.5], ["1.2.3", null], ["12,34,5", null], ["cinco mil", null], ["5 mil", null], ["", null],
  ])("⭐ número: %s → %s", (texto, n) => expect(numeroDoTexto(texto)).toBe(n));

  it("⭐ cada tipo grava no formato da ficha, e a prévia mostra o valor convertido", () => {
    expect(ida(campo("currency"), "5.000")).toEqual([5000, "R$ 5.000,00"]);
    expect(ida(campo("number"), "1500.50")).toEqual([1500.5, "1.500,5"]);
    expect(ida(campo("date"), "25/12/2026")).toEqual(["2026-12-25", "25/12/2026"]);
    expect(ida(campo("date"), "2026-12-25")).toEqual(["2026-12-25", "25/12/2026"]);
    expect(ida(campo("boolean"), "verdadeiro")).toEqual([true, "Sim"]);
    expect(ida(campo("boolean"), "s")).toEqual([true, "Sim"]);
    expect(ida(campo("boolean"), "não")).toEqual([false, "Não"]);
    expect(ida(campo("select", { opcoes }), "loas")).toEqual(["bpc", "BPC/LOAS"]);
    expect(ida(campo("multiselect", { opcoes }), "BPC/LOAS, aposentadoria")).toEqual([["bpc", "apo"], "BPC/LOAS, Aposentadoria"]);
    const comVirgula = [{ value: "sl", label: "Sim, com laudo" }, { value: "s", label: "Sim" }, { value: "n", label: "Não" }];
    expect(ida(campo("multiselect", { opcoes: comVirgula }), "Sim, com laudo, Não")).toEqual([["sl", "n"], "Sim, com laudo, Não"]);
    expect(ida(campo("multiselect", { opcoes: comVirgula }), "Sim, Não")).toEqual([["s", "n"], "Sim, Não"]);
    expect(ida(campo("searchable_select", { opcoes, aceita_novo: true }), "Outro")).toEqual(["Outro", "Outro"]);
    expect(ida(campo("text"), "")).toEqual([null, ""]);
  });

  it("⭐ o que não dá para ler com certeza é recusado, nunca adivinhado", () => {
    for (const [tipo, texto] of [["number", "muito"], ["currency", "5 mil"], ["date", "31/02/2026"], ["date", "25/12"], ["boolean", "talvez"], ["email", "sem arroba"]] as const) {
      expect(ida(campo(tipo), texto), `${tipo} ${texto}`).toContain("Campo precisa ser");
    }
    for (const tipo of ["select", "multiselect", "searchable_select"]) expect(ida(campo(tipo, { opcoes }), "Pensão")).toContain("BPC/LOAS, Aposentadoria");
  });

  it("a IA recebe o tipo e as opções do campo", () => {
    expect(descreverCampo(campo("date"))).toBe("Campo (data dia/mês/ano)");
    expect(descreverCampo(campo("select", { opcoes }))).toBe("Campo (opções: BPC/LOAS, Aposentadoria)");
    expect(descreverCampo(campo("text"))).toBe("Campo");
  });
});

describe("aviso da OAB no texto", () => {
  it.each(["Garantimos seu benefício", "É causa ganha", "Você vai receber em breve", "O benefício sai em 30 dias", "Temos desconto", "É só hoje", "90% de chance", "Últimas vagas", "Última chance!", "Isso garante o benefício", "Vamos garantir o seu direito", "100% de êxito", "Consulta grátis", "Análise gratuita do seu caso"])(
    "⭐ acusa: %s",
    (x) => expect(trechoSensivel(["ok", x])).not.toBeNull(),
  );
  it("mostra o trecho como foi escrito, com acento e com emoji antes", () => {
    expect(trechoSensivel(["🎄 Corre: ÚLTIMAS vagas!"])).toBe("ÚLTIMAS vagas");
  });
  it.each(["Não garantimos resultado.", "Sua reunião é hoje às 10h.", "O retorno do INSS costuma demorar.", "Responda em até 2 dias.", "Já recebe algum benefício?", "O pedido de justiça gratuita foi feito.", "Não garante resultado."])(
    "não acusa: %s",
    (x) => expect(trechoSensivel([x])).toBeNull(),
  );
});
