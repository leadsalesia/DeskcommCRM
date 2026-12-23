import { describe, expect, it } from "vitest";

import { lerEntrega } from "./entrega";

describe("lerEntrega (PC-101)", () => {
  it("campo de erro preenchido é falha, e o motivo sai sem caminho, token nem endereço", () => {
    const r = lerEntrega({
      result: "success",
      code: 200,
      message_status: "error",
      error:
        "Error when normalizing audio file - [Errno 36] File name too long: '/tmp/cg/original/audio-1.ogg?token=eyJabc.def'",
    });
    expect(r.desfecho).toBe("falhou");
    expect(r.motivo).toBe("Error when normalizing audio file - [Errno 36] File name too long");
    expect(JSON.stringify(r)).not.toMatch(/token|eyJ/);
  });

  it("palavra de falha no estado basta, inclusive um nível abaixo", () => {
    expect(lerEntrega({ status: "failed" }).desfecho).toBe("falhou");
    expect(lerEntrega({ message: { status: "erro" } }).desfecho).toBe("falhou");
  });

  it("telefone no motivo sai mascarado", () => {
    expect(lerEntrega({ status: "error", description: "numero 5500900000001 invalido" }).motivo).not.toMatch(/\d{8}/);
  });

  it("entregue e lida são entrega", () => {
    expect(lerEntrega({ message_status: "delivered" }).desfecho).toBe("entregue");
    expect(lerEntrega({ message_status: "read" }).desfecho).toBe("entregue");
  });

  it("a resposta que a documentação da plataforma mostra não muda nada na tela", () => {
    expect(lerEntrega({ message_status: "sent", result: "success", code: 200 })).toEqual({
      desfecho: "nao_sei",
      motivo: null,
      estado: "sent",
    });
    expect(lerEntrega({ message_status: "scheduled", result: "success", code: 200 }).desfecho).toBe("nao_sei");
  });

  it("o que não reconhece é 'não sei', nunca falha: o desfecho DA CONSULTA não é o da mensagem", () => {
    for (const corpo of [
      {},
      { result: "error", code: 400, description: "Message not found" },
      { message_status: "sent" },
      { message_status: "novo_estado" },
      { status: 3 },
      { error: "" },
      { error: null, message_status: "sent" },
    ]) {
      expect(lerEntrega(corpo).desfecho).toBe("nao_sei");
    }
    expect(lerEntrega({ message_status: "novo_estado" }).estado).toBe("novo_estado");
  });
});
