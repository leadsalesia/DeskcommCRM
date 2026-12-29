/**
 * PC-113 — o que a IA lê do contato com a chave ligada e desligada.
 *
 * O ponto que não pode regredir é o DESLIGADO: quem não ligou nada tem de ler o
 * contato byte a byte como antes. O campo nem existe.
 */
import { describe, expect, it } from "vitest";

import { projetarContexto } from "@/lib/agent-engine/agent/projecao";
import { getLeadContext, type LeadContext } from "@/lib/agent-engine/edge/crm/get-lead-context";
import { confirmarNomeDoContato, confirmarNomeSchema } from "@/lib/contacts/confirmar-nome-config";

const ORG = "11111111-1111-4111-8111-111111111111";
const CONTATO = "22222222-2222-4222-8222-222222222222";

async function contexto(contato: {
  display_name: string | null;
  name?: string | null;
  confirmar_nome?: boolean | null;
}) {
  const consultas: string[] = [];
  const db = {
    query: async (sql: string) => {
      consultas.push(sql);
      if (/from contacts\b/.test(sql)) {
        return {
          rows: [
            {
              name: null,
              email: null,
              phone_number: null,
              tags: [],
              is_blocked: false,
              is_personal: false,
              source: null,
              consent: null,
              is_anonymized: false,
              ...contato,
            },
          ],
        };
      }
      return { rows: [] };
    },
  };
  const r = await getLeadContext(
    db as never,
    {} as never,
    { tenantId: ORG, leadId: CONTATO, fuso: "America/Sao_Paulo" },
    { historyLimit: 10, maxTokens: 4000 },
  );
  if (!r.ok) throw new Error(r.error.message);
  return { context: r.context as LeadContext, consultas };
}

describe("o nome para confirmar no contexto da IA", () => {
  it("desligada (ausente ou false): o campo não existe, nem cru nem projetado", async () => {
    for (const confirmar_nome of [undefined, null, false]) {
      const { context } = await contexto({ display_name: "Aline Exemplo", confirmar_nome });
      expect("nome_para_confirmar" in context.contact).toBe(false);
      expect("nome_para_confirmar" in projetarContexto(context).contato).toBe(false);
      expect(context.contact.name).toBe("Aline Exemplo");
    }
  });

  it("ligada: entrega o primeiro nome quando é nome de gente", async () => {
    const { context } = await contexto({
      display_name: "Aline Exemplo 🌸",
      confirmar_nome: true,
    });
    expect(context.contact.nome_para_confirmar).toBe("Aline");
    expect(projetarContexto(context).contato.nome_para_confirmar).toBe("Aline");
  });

  it("ligada: entrega null, e não o apelido, quando não é nome", async () => {
    const { context } = await contexto({ display_name: "lindona", confirmar_nome: true });
    expect(context.contact.nome_para_confirmar).toBeNull();
    // Nem pelo outro campo: o modelo não pode ler "lindona" em lugar nenhum.
    expect(JSON.stringify(projetarContexto(context))).not.toContain("lindona");
    expect(context.contact.name).toBeNull();
    expect(projetarContexto(context).contato).toHaveProperty("nome_para_confirmar", null);
  });

  it("o nome que a equipe escreveu vale antes do nome do perfil", async () => {
    const { context } = await contexto({
      name: "Marta Exemplo",
      display_name: "lindona",
      confirmar_nome: true,
    });
    expect(context.contact.nome_para_confirmar).toBe("Marta");
  });

  it("o que a equipe escreveu continua em `name` mesmo sem passar na conferência", async () => {
    const { context } = await contexto({
      name: "Lili",
      display_name: "lindona",
      confirmar_nome: true,
    });
    expect(context.contact.nome_para_confirmar).toBeNull();
    expect(context.contact.name).toBe("Lili");
  });

  it("a chave é lida da organização do turno, junto do contato, sem consulta a mais", async () => {
    const { consultas } = await contexto({ display_name: "Aline", confirmar_nome: true });
    const doContato = consultas.filter((s) => /from contacts\b/.test(s));
    expect(doContato).toHaveLength(1);
    expect(doContato[0]).toMatch(/from organizations o where o\.id = \$1/);
    expect(consultas.filter((s) => /from organizations/.test(s))).toHaveLength(1);
  });
});

describe("a chave da organização", () => {
  it("só `ligado: true` liga", () => {
    expect(confirmarNomeDoContato(null)).toBe(false);
    expect(confirmarNomeDoContato({})).toBe(false);
    expect(confirmarNomeDoContato({ confirmar_nome_do_contato: true })).toBe(false);
    expect(confirmarNomeDoContato({ confirmar_nome_do_contato: { ligado: "true" } })).toBe(false);
    expect(confirmarNomeDoContato({ confirmar_nome_do_contato: { ligado: true } })).toBe(true);
    expect(confirmarNomeSchema.safeParse({ ligado: true, x: 1 }).success).toBe(false);
  });
});
