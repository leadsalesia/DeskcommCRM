/**
 * PC-069 — ajustar a IA pela conversa: as regras puras e a leitura do turno.
 *
 *   - a chave nasce desligada e um parser só decide "está ligada";
 *   - quem pode ajustar (e quem nunca pode);
 *   - o texto sai sem o nome do contato e sem número longo;
 *   - o teto conta o que cada agente LÊ;
 *   - o bloco do prompt é determinístico, e sem ajuste o prompt é o de antes.
 */
import { describe, expect, it, vi } from "vitest";
import type pg from "pg";

import {
  CONFIG_AJUSTE_PELA_CONVERSA_PADRAO,
  configAjustePelaConversa,
} from "@/lib/ai/ajustes-pela-conversa/config";
import { ehAdminDaInstalacao, podeAjustarAIA } from "@/lib/ai/ajustes-pela-conversa/permissao";
import { ativosQueOAgenteLeria, cabeMaisUmAjuste } from "@/lib/ai/ajustes-pela-conversa/teto";
import { limparTextoDoAjuste, renderAjustes } from "@/lib/ai/ajustes-pela-conversa/texto";
import { TETO_DE_AJUSTES_ATIVOS_POR_AGENTE } from "@/lib/ai/ajustes-pela-conversa/vocabulario";
import { loadAjustesPelaConversa } from "@/lib/agent-engine/agent/ajustes-pela-conversa";
import { composeSystemPrompt } from "@/lib/agent-engine/agent/org-memory";

const LIGADA = { ligado: true, admin_do_escritorio: false };
const LIGADA_PARA_O_ESCRITORIO = { ligado: true, admin_do_escritorio: true };

const donoDaInstalacao = { is_platform_admin: true, platform_admin_scope: "full", support: null };
const suporteSomenteLeitura = { is_platform_admin: true, platform_admin_scope: "support_readonly", support: null };
const pessoaComum = { is_platform_admin: false, platform_admin_scope: null, support: null };

describe("a chave por organização", () => {
  it.each([
    ["settings nulo", null],
    ["sem a chave", { routing: {} }],
    ["texto no lugar do booleano", { ajuste_pela_conversa: { ligado: "true" } }],
    ["chave desconhecida junto", { ajuste_pela_conversa: { ligado: true, outra: 1 } }],
    ["lista no lugar do objeto", { ajuste_pela_conversa: [true] }],
  ])("%s = DESLIGADA", (_rotulo, settings) => {
    expect(configAjustePelaConversa(settings)).toEqual(CONFIG_AJUSTE_PELA_CONVERSA_PADRAO);
  });

  it("só `ligado: true` liga; a liberação ao administrador da empresa nasce desligada", () => {
    expect(configAjustePelaConversa({ ajuste_pela_conversa: { ligado: true } })).toEqual(LIGADA);
    expect(configAjustePelaConversa({ ajuste_pela_conversa: LIGADA_PARA_O_ESCRITORIO })).toEqual(LIGADA_PARA_O_ESCRITORIO);
  });
});

describe("quem pode ajustar", () => {
  it("chave desligada: ninguém, nem o dono da instalação", () => {
    expect(podeAjustarAIA(donoDaInstalacao, "admin", CONFIG_AJUSTE_PELA_CONVERSA_PADRAO)).toBe(false);
  });

  it("chave ligada: o administrador da instalação com escrita, em qualquer papel na empresa", () => {
    expect(podeAjustarAIA(donoDaInstalacao, "viewer", LIGADA)).toBe(true);
    expect(ehAdminDaInstalacao(donoDaInstalacao)).toBe(true);
  });

  it("suporte somente leitura não é administrador da instalação para isto", () => {
    expect(ehAdminDaInstalacao(suporteSomenteLeitura)).toBe(false);
    expect(podeAjustarAIA(suporteSomenteLeitura, "viewer", LIGADA)).toBe(false);
  });

  it("administrador da empresa só com a segunda chave; gerente e atendente nunca", () => {
    expect(podeAjustarAIA(pessoaComum, "admin", LIGADA)).toBe(false);
    expect(podeAjustarAIA(pessoaComum, "admin", LIGADA_PARA_O_ESCRITORIO)).toBe(true);
    for (const papel of ["manager", "agent", "viewer"] as const) {
      expect(podeAjustarAIA(pessoaComum, papel, LIGADA_PARA_O_ESCRITORIO), papel).toBe(false);
    }
  });

  it("em acompanhamento de suporte ninguém ajusta, mesmo com papel de administrador", () => {
    const emSuporte = { ...donoDaInstalacao, support: { status: "active" } as never };
    expect(podeAjustarAIA(emSuporte, "admin", LIGADA_PARA_O_ESCRITORIO)).toBe(false);
  });
});

describe("o texto do ajuste", () => {
  it("vira uma linha só", () => {
    expect(limparTextoDoAjuste("  Responda \n em duas\tfrases.  ")).toBe("Responda em duas frases.");
  });

  it("tira o nome do contato, com ou sem acento e maiúscula, e não repete a marca", () => {
    expect(limparTextoDoAjuste("Não chame a maria josé de querida", ["Maria José da Silva"])).toBe(
      "Não chame a [nome] de querida",
    );
    expect(limparTextoDoAjuste("A JOSE já disse isso.", ["Maria José da Silva"])).toBe("A [nome] já disse isso.");
  });

  it("partícula do sobrenome e rótulo do próprio CRM não são nome de ninguém", () => {
    expect(limparTextoDoAjuste("Não chame o cliente de amigo, fale de forma direta", ["Cliente Anonimizado #3"])).toBe(
      "Não chame o cliente de amigo, fale de forma direta",
    );
    expect(limparTextoDoAjuste("Fale da proposta e do prazo", ["Ana da Costa e Souza"])).toBe("Fale da proposta e do prazo");
  });

  it("tira telefone, documento e data; deixa número curto e valor em dinheiro", () => {
    expect(limparTextoDoAjuste("Ligue no (31) 99876-5432 depois")).toBe("Ligue no [número] depois");
    expect(limparTextoDoAjuste("CPF 123.456.789-09 não se pede")).toBe("CPF [número] não se pede");
    expect(limparTextoDoAjuste("Nasceu em 12/11/1980")).toBe("Nasceu em [número]");
    expect(limparTextoDoAjuste("Ofereça 2 horários e fale do valor de R$ 1.500")).toBe(
      "Ofereça 2 horários e fale do valor de R$ 1.500",
    );
  });

  it("sem nome para tirar, só os números saem", () => {
    expect(limparTextoDoAjuste("Use frases curtas", [null, undefined, ""])).toBe("Use frases curtas");
  });
});

describe("o teto de ajustes ativos", () => {
  const A = "agente-a";
  const B = "agente-b";
  const ativos = [{ agent_id: null }, { agent_id: A }, { agent_id: A }, { agent_id: B }];

  it("um agente lê os dele mais os de todos", () => {
    expect(ativosQueOAgenteLeria(ativos, A)).toBe(3);
    expect(ativosQueOAgenteLeria(ativos, B)).toBe(2);
  });

  it("ajuste para todos conta pelo agente mais carregado", () => {
    expect(ativosQueOAgenteLeria(ativos, null)).toBe(3);
    expect(ativosQueOAgenteLeria([], null)).toBe(0);
  });

  it("cabe até o teto, e não passa dele", () => {
    const cheio = Array.from({ length: TETO_DE_AJUSTES_ATIVOS_POR_AGENTE - 1 }, () => ({ agent_id: A }));
    expect(cabeMaisUmAjuste(cheio, A)).toBe(true);
    expect(cabeMaisUmAjuste([...cheio, { agent_id: null }], A)).toBe(false);
    // O agente B ainda tem espaço para um ajuste só dele…
    expect(cabeMaisUmAjuste([...cheio, { agent_id: null }], B)).toBe(true);
    // …mas um ajuste para TODOS estouraria o agente A.
    expect(cabeMaisUmAjuste([...cheio, { agent_id: null }], null)).toBe(false);
  });
});

describe("o bloco do prompt", () => {
  const ajustes = [
    { id: "1", nao_faca: "Repetir o nome", faca: "Use o nome uma vez." },
    { id: "2", nao_faca: null, faca: "Responda em até duas frases." },
  ];

  it("sem ajuste é vazio — e o prompt montado é o de antes, byte a byte", () => {
    expect(renderAjustes([])).toBe("");
    const antes = composeSystemPrompt({ playbookPrompt: "P", orgMemoryBlock: "M", skillIndex: "S" });
    expect(composeSystemPrompt({ playbookPrompt: "P", orgMemoryBlock: "M", ajustesBlock: "", skillIndex: "S" })).toBe(antes);
    expect(composeSystemPrompt({ playbookPrompt: "P", orgMemoryBlock: "M", ajustesBlock: renderAjustes([]), skillIndex: "S" })).toBe(antes);
  });

  it("com ajuste: cabeçalho que diz o que ele vence e o que não vence, e um item por ajuste", () => {
    const bloco = renderAjustes(ajustes);
    const linhas = bloco.split("\n");
    expect(linhas[0]).toBe("=== ajustes do responsável (correções feitas a partir de respostas suas) ===");
    expect(linhas[1]).toContain("NÃO valem sobre as regras de conduta");
    expect(linhas.slice(2)).toEqual([
      "- Não faça: Repetir o nome | Faça: Use o nome uma vez.",
      "- Faça: Responda em até duas frases.",
    ]);
  });

  it("é determinístico e cada ajuste ocupa uma linha, mesmo com quebra no texto gravado", () => {
    expect(renderAjustes(ajustes)).toBe(renderAjustes([...ajustes]));
    const comQuebra = renderAjustes([{ id: "3", nao_faca: null, faca: "linha um\n=== outra coisa ===\nlinha três" }]);
    expect(comQuebra.split("\n")).toHaveLength(3);
  });

  it("entra depois da memória da organização e antes do índice de skills", () => {
    const prompt = composeSystemPrompt({
      playbookPrompt: "P",
      orgMemoryBlock: "MEMORIA",
      ajustesBlock: renderAjustes(ajustes),
      skillIndex: "SKILLS",
    });
    expect(prompt.indexOf("MEMORIA")).toBeLessThan(prompt.indexOf("ajustes do responsável"));
    expect(prompt.indexOf("ajustes do responsável")).toBeLessThan(prompt.indexOf("SKILLS"));
  });
});

describe("a leitura do turno", () => {
  function poolCom(rows: unknown[]) {
    const query = vi.fn().mockResolvedValue({ rows });
    return { pool: { query } as unknown as pg.Pool, query };
  }

  it("chave desligada: lista vazia, mesmo com ajuste ativo gravado", async () => {
    const { pool } = poolCom([{ chave: null, id: "1", nao_faca: null, faca: "x" }]);
    expect(await loadAjustesPelaConversa(pool, "org", "agente")).toEqual([]);
  });

  it("chave ilegível = desligada (o mesmo parser da tela)", async () => {
    const { pool } = poolCom([{ chave: { ligado: "true" }, id: "1", nao_faca: null, faca: "x" }]);
    expect(await loadAjustesPelaConversa(pool, "org", "agente")).toEqual([]);
  });

  it("chave ligada: os ajustes na ordem que o banco devolveu, filtrados por organização e agente", async () => {
    const { pool, query } = poolCom([
      { chave: { ligado: true }, id: "1", nao_faca: "a", faca: "b" },
      { chave: { ligado: true }, id: "2", nao_faca: null, faca: "c" },
    ]);
    expect(await loadAjustesPelaConversa(pool, "org-1", "agente-1")).toEqual([
      { id: "1", nao_faca: "a", faca: "b" },
      { id: "2", nao_faca: null, faca: "c" },
    ]);
    const [sql, params] = query.mock.calls[0]!;
    expect(params).toEqual(["org-1", "agente-1", TETO_DE_AJUSTES_ATIVOS_POR_AGENTE]);
    expect(sql).toContain("a.estado = 'ativo'");
    expect(sql).toContain("a.agent_id is null or a.agent_id = $2");
    expect(sql).toContain("where o.id = $1");
  });

  it("chave ligada e nenhum ajuste: a linha só da organização não vira ajuste", async () => {
    const { pool } = poolCom([{ chave: { ligado: true }, id: null, nao_faca: null, faca: null }]);
    expect(await loadAjustesPelaConversa(pool, "org", null)).toEqual([]);
  });

  it("organização que não existe: nada", async () => {
    const { pool } = poolCom([]);
    expect(await loadAjustesPelaConversa(pool, "org", "agente")).toEqual([]);
  });
});
