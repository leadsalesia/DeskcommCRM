import { describe, expect, it } from "vitest";

import {
  CONFIG_PADRAO,
  configPronta,
  decidir,
  dentroDaJanela,
  depoisDoToque,
  espacoCumprido,
  hashDoTelefone,
  lerConfig,
  lerMovimento,
  numeroIgnorado,
  type ConfigDaAbordagem,
} from "./regras";

const GRUPO = "120363000000000001@g.us";
const D1 = "0123456789abcdef01234567";
const D2 = "0123456789abcdef01234568";
const D3 = "0123456789abcdef01234569";
const CONFIG: ConfigDaAbordagem = {
  ...CONFIG_PADRAO,
  ligada: true,
  conexao_oficial_id: "00000000-0000-4000-8000-000000000001",
  dialogos: [D1, D2, D3],
  grupos: [GRUPO],
};

describe("o aviso do WhatsApp (group.v2.participants)", () => {
  it("entrada com o telefone em `pn` (formato medido em produção)", () => {
    const m = lerMovimento({
      type: "join",
      group: { id: GRUPO },
      participants: [{ id: "100000000000001@lid", pn: "553187654321@c.us", role: "participant" }],
    });
    expect(m).toEqual({ tipo: "entrou", grupo: GRUPO, telefones: ["553187654321"], semTelefone: 0 });
  });

  it("telefone no próprio `id` @c.us; quem vem só com @lid é contado e não abordado", () => {
    const m = lerMovimento({
      type: "join",
      group: { id: GRUPO },
      participants: [{ id: "5531987654321@c.us" }, { id: "100000000000002@lid", pn: "" }],
    });
    expect(m?.telefones).toEqual(["5531987654321"]);
    expect(m?.semTelefone).toBe(1);
  });

  it("saída (leave e remove) vira `saiu`; promoção e outros tipos não são movimento", () => {
    expect(lerMovimento({ type: "leave", group: { id: GRUPO }, participants: [] })?.tipo).toBe("saiu");
    expect(lerMovimento({ type: "remove", group: { id: GRUPO }, participants: [] })?.tipo).toBe("saiu");
    expect(lerMovimento({ type: "promote", group: { id: GRUPO }, participants: [] })).toBeNull();
  });

  it("aviso sem grupo legível ou fora do formato é ignorado", () => {
    expect(lerMovimento({ type: "join", group: { id: "5531999990000@c.us" }, participants: [] })).toBeNull();
    expect(lerMovimento(null)).toBeNull();
    expect(lerMovimento({ type: "join" })).toBeNull();
  });
});

describe("a chave que impede a segunda abordagem", () => {
  const S = "segredo-do-servidor";
  it("o mesmo celular com e sem o nono dígito dá o mesmo valor", () => {
    expect(hashDoTelefone("553187654321", S)).toBe(hashDoTelefone("5531987654321", S));
    expect(hashDoTelefone("553187654321", S)).toMatch(/^[0-9a-f]{64}$/);
  });
  it("números diferentes dão valores diferentes", () => {
    expect(hashDoTelefone("5531987654321", S)).not.toBe(hashDoTelefone("5531987654322", S));
  });
  it("⭐ depende do segredo do servidor (sem ele, não se reverte por força bruta) e sem segredo não calcula", () => {
    expect(hashDoTelefone("5531987654321", S)).not.toBe(hashDoTelefone("5531987654321", "outro"));
    expect(() => hashDoTelefone("5531987654321", "")).toThrow(/abordagem_sem_segredo/);
  });
  it("a lista de ignorados considera o nono dígito", () => {
    expect(numeroIgnorado("553187654321", ["5531987654321"])).toBe(true);
    expect(numeroIgnorado("553187654321", ["5531911112222"])).toBe(false);
  });
});

describe("a janela da organização", () => {
  // 2026-12-14 é segunda-feira. São Paulo = UTC-3.
  const c = { janela_inicio: 9, janela_fim: 19, dias: [1, 2, 3, 4, 5, 6] };
  it("dentro: segunda 9h no fuso dela", () => {
    expect(dentroDaJanela(new Date("2026-12-14T12:00:00Z"), "America/Sao_Paulo", c)).toBe(true);
  });
  it("fora: 8h59, 19h (fim exclusivo) e domingo", () => {
    expect(dentroDaJanela(new Date("2026-12-14T11:59:00Z"), "America/Sao_Paulo", c)).toBe(false);
    expect(dentroDaJanela(new Date("2026-12-14T22:00:00Z"), "America/Sao_Paulo", c)).toBe(false);
    expect(dentroDaJanela(new Date("2026-12-13T15:00:00Z"), "America/Sao_Paulo", c)).toBe(false);
  });
  it("fuso inválido é fora (na dúvida, não manda)", () => {
    expect(dentroDaJanela(new Date("2026-12-14T15:00:00Z"), "Fuso/Inexistente", c)).toBe(false);
  });
  it("espaço entre envios", () => {
    const agora = new Date("2026-12-14T15:00:00Z");
    expect(espacoCumprido(agora, null, 120)).toBe(true);
    expect(espacoCumprido(agora, new Date("2026-12-14T14:58:30Z"), 120)).toBe(false);
    expect(espacoCumprido(agora, new Date("2026-12-14T14:58:00Z"), 120)).toBe(true);
  });
});

describe("a configuração", () => {
  it("linha que não fecha com o schema vira a configuração desligada", () => {
    expect(lerConfig({ ligada: true, dialogos: ["x"] })).toEqual(CONFIG_PADRAO);
    expect(lerConfig(null)).toEqual(CONFIG_PADRAO);
  });
  it("pronta só com chave, conexão e ao menos um diálogo", () => {
    expect(configPronta(CONFIG)).toBe(true);
    expect(configPronta({ ...CONFIG, ligada: false })).toBe(false);
    expect(configPronta({ ...CONFIG, conexao_oficial_id: null })).toBe(false);
    expect(configPronta({ ...CONFIG, dialogos: [] })).toBe(false);
  });
});

describe("a próxima linha da fila", () => {
  const linha = { toques: 0, telefone: "553187654321", group_chat_id: GRUPO };
  const base = { config: CONFIG, jaEContato: false, respondeu: false, bloqueado: false };

  it("1º toque: cadastra o chat já com o 1º diálogo", () => {
    expect(decidir(linha, base)).toEqual({ faz: "enviar", acao: "chat_add", dialogo: D1, toque: 1 });
  });
  it("⭐ 1º toque usa o roteiro do grupo quando ele existe", () => {
    const outro = "0123456789abcdef0123456a";
    expect(decidir(linha, { ...base, config: { ...CONFIG, dialogo_por_grupo: { [GRUPO]: outro } } })).toMatchObject({ dialogo: outro, toque: 1 });
    expect(decidir({ ...linha, toques: 1 }, { ...base, config: { ...CONFIG, dialogo_por_grupo: { [GRUPO]: outro } } })).toMatchObject({ dialogo: D2 });
  });
  it("toques seguintes executam o diálogo do toque no chat", () => {
    expect(decidir({ ...linha, toques: 1 }, base)).toEqual({ faz: "enviar", acao: "dialog_execute", dialogo: D2, toque: 2 });
    expect(decidir({ ...linha, toques: 2 }, base)).toEqual({ faz: "enviar", acao: "dialog_execute", dialogo: D3, toque: 3 });
  });
  it("⭐ respondeu depois do 1º toque: para, a IA já está na conversa", () => {
    expect(decidir({ ...linha, toques: 1 }, { ...base, respondeu: true })).toEqual({ faz: "parar", estado: "respondeu", motivo: null });
  });
  it("⭐ contato bloqueado (ou que pediu para parar) não recebe em toque nenhum", () => {
    expect(decidir({ ...linha, toques: 1 }, { ...base, bloqueado: true })).toEqual({ faz: "parar", estado: "descartada", motivo: "bloqueado" });
    expect(decidir(linha, { ...base, bloqueado: true, jaEContato: true }).faz).toBe("parar");
  });
  it("⭐ quem já é contato nunca recebe o 1º toque", () => {
    expect(decidir(linha, { ...base, jaEContato: true })).toEqual({ faz: "parar", estado: "descartada", motivo: "ja_e_contato" });
  });
  it("⭐ número ignorado (equipe) e grupo que saiu da lista não recebem", () => {
    expect(decidir(linha, { ...base, config: { ...CONFIG, numeros_ignorados: ["5531987654321"] } })).toEqual({
      faz: "parar",
      estado: "descartada",
      motivo: "numero_ignorado",
    });
    expect(decidir(linha, { ...base, config: { ...CONFIG, grupos: [] } })).toEqual({
      faz: "parar",
      estado: "descartada",
      motivo: "grupo_fora_da_lista",
    });
  });
  it("diálogos encurtados na tela: a sequência termina", () => {
    expect(decidir({ ...linha, toques: 1 }, { ...base, config: { ...CONFIG, dialogos: [D1] } })).toEqual({
      faz: "parar",
      estado: "concluida",
      motivo: null,
    });
  });
  it("depois do toque: o próximo em N horas; o último conclui", () => {
    const agora = new Date("2026-12-14T15:00:00Z");
    expect(depoisDoToque(1, agora, CONFIG)).toEqual({ estado: "em_sequencia", proximo: new Date("2026-12-15T15:00:00Z") });
    expect(depoisDoToque(3, agora, CONFIG)).toEqual({ estado: "concluida", proximo: null });
  });
});
