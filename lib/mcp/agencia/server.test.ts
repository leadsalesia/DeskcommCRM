import { describe, expect, it } from "vitest";

import { allTools } from "../tools";
import { FERRAMENTAS_EXCLUSIVAS_DA_PORTA_ADMIN } from "./ferramentas-do-agente";
import { FERRAMENTAS_DO_NUMERO_NA_PORTA_ADMIN } from "./ferramentas-do-numero";
import { ESCRITAS_DA_PORTA_ADMIN, LEITURAS_DA_PORTA_ADMIN, NUNCA_NA_PORTA_ADMIN } from "./porta-admin";
import { ROLE_RANK } from "@/lib/auth/types";
import { PAPEL_DA_PORTA } from "./auth";
import { ferramentasDaPorta, ferramentasDaPortaCompleta, portaAdminCompleta } from "./server";

/**
 * A FRONTEIRA DA PORTA LEITURA. A PM aprovada (30/10/2026) diz: "qualquer
 * ferramenta de escrita retorna erro nesta porta, mesmo se chamada. O bloqueio
 * fica no servidor". Aqui é mais forte: a ferramenta de escrita nem é
 * registrada — chamá-la responde "ferramenta desconhecida".
 */
describe("ferramentasDaPorta('leitura')", () => {
  const leitura = ferramentasDaPorta("leitura");
  const nomes = new Set(leitura.map((t) => t.name));

  it("só tem ferramentas de leitura", () => {
    expect(leitura.length).toBeGreaterThan(20);
    for (const t of leitura) {
      expect(t.category, t.name).toBe("read");
      expect(t.requiresScope, t.name).toBe("mcp:read");
    }
  });

  it("nenhuma ferramenta de escrita ou de passagem entra", () => {
    const deEscrita = allTools.filter((t) => t.category !== "read").map((t) => t.name);
    expect(deEscrita.length).toBeGreaterThan(0);
    for (const nome of deEscrita) expect(nomes.has(nome), nome).toBe(false);
  });

  it("as que o Gestor usa estão lá (conversas, histórico, leads, funil, follow-ups, casos)", () => {
    for (const nome of [
      "crm_list_conversations",
      "crm_get_conversation_history",
      "crm_list_leads",
      "crm_get_pipeline_forecast",
      "crm_list_at_risk_leads",
      "crm_list_followups",
      "crm_list_human_cases",
      "crm_list_automation_runs",
    ]) {
      expect(nomes.has(nome), nome).toBe(true);
    }
  });

  it("enviar mensagem e mover etapa ficam de fora", () => {
    for (const nome of ["crm_send_whatsapp_message", "crm_start_conversation_and_send", "crm_move_lead_stage"]) {
      expect(nomes.has(nome), nome).toBe(false);
    }
  });

  it("nenhuma ferramenta já tem um argumento organization_id (o servidor da agência o acrescenta)", () => {
    for (const t of leitura) expect(Object.keys(t.inputSchema), t.name).not.toContain("organization_id");
  });

  // O papel da porta é `agent` (PAPEL_DA_PORTA). Uma ferramenta registrada aqui
  // pedindo mais que isso fica inalcançável: 403 no ensureRole, com a ferramenta
  // aparecendo na lista. Foi o que aconteceu com crm_get_ai_cost_by_response, que
  // nasceu pedindo `manager` — a mesma cerca já existia para a porta Admin.
  it("o papel da porta alcança todas as ferramentas dela", () => {
    for (const t of leitura) {
      expect(ROLE_RANK[t.requiresRole] <= ROLE_RANK[PAPEL_DA_PORTA.leitura], t.name).toBe(true);
    }
  });
});

describe("ferramentasDaPorta('admin') — a fronteira da porta Admin", () => {
  const admin = ferramentasDaPorta("admin");
  const nomes = new Set(admin.map((t) => t.name));

  it("é exatamente a lista fechada de porta-admin.ts (nada entra por omissão)", () => {
    const declaradas = [...Object.keys(LEITURAS_DA_PORTA_ADMIN), ...Object.keys(ESCRITAS_DA_PORTA_ADMIN)].sort();
    expect([...nomes].sort()).toEqual(declaradas);
  });

  it("toda ferramenta citada na lista existe no CRM, com a categoria certa", () => {
    const porNome = new Map(
      [...allTools, ...FERRAMENTAS_EXCLUSIVAS_DA_PORTA_ADMIN, ...FERRAMENTAS_DO_NUMERO_NA_PORTA_ADMIN].map((t) => [t.name, t]),
    );
    for (const nome of Object.keys(LEITURAS_DA_PORTA_ADMIN)) expect(porNome.get(nome)?.category, nome).toBe("read");
    for (const nome of Object.keys(ESCRITAS_DA_PORTA_ADMIN)) expect(porNome.get(nome)?.category, nome).toBe("write");
  });

  it("nunca: enviar, iniciar conversa, rascunho, histórico, conversa, contato, caso", () => {
    for (const nome of NUNCA_NA_PORTA_ADMIN) expect(nomes.has(nome), nome).toBe(false);
    for (const nome of [
      "crm_request_human_handoff",
      "crm_resume_ai_attendance",
      "crm_schedule_followup",
      "crm_enroll_followup_flow",
      "crm_propose_reactivation",
      "crm_book_appointment",
      "crm_list_followups",
      "crm_list_automation_runs",
      "crm_list_webhook_source_events",
      "crm_list_improvement_proposals",
      "crm_render_message_template",
    ]) {
      expect(nomes.has(nome), nome).toBe(false);
    }
  });

  it("o papel da porta alcança todas as ferramentas dela", () => {
    const rank = { viewer: 1, agent: 2, ai_operator: 3, manager: 4, admin: 5 } as const;
    for (const t of admin) expect(rank[t.requiresRole] <= rank.manager, t.name).toBe(true);
  });
});

describe("ferramentas do prompt do agente — só na porta Admin", () => {
  const exclusivas = FERRAMENTAS_EXCLUSIVAS_DA_PORTA_ADMIN.map((t) => t.name);

  it("não estão em allTools (nem no /api/mcp comum, nem na lista dos agentes de atendimento)", () => {
    const deTodos = new Set(allTools.map((t) => t.name));
    for (const nome of exclusivas) expect(deTodos.has(nome), nome).toBe(false);
  });

  it("estão na porta Admin e não na Leitura", () => {
    const admin = new Set(ferramentasDaPorta("admin").map((t) => t.name));
    const leitura = new Set(ferramentasDaPorta("leitura").map((t) => t.name));
    for (const nome of exclusivas) {
      expect(admin.has(nome), nome).toBe(true);
      expect(leitura.has(nome), nome).toBe(false);
    }
  });

  it("nenhuma delas publica rascunho: a única que publica é a de voltar a uma versão que já esteve no ar", () => {
    expect(exclusivas.sort()).toEqual(
      [
        "crm_get_ai_agent_prompt",
        "crm_list_ai_agents",
        "crm_request_ai_agent_publish",
        "crm_revert_ai_agent_version",
        "crm_save_ai_agent_draft",
      ].sort(),
    );
  });
});

describe("ferramentas do funil de cada número — só na porta Admin", () => {
  const doNumero = FERRAMENTAS_DO_NUMERO_NA_PORTA_ADMIN.map((t) => t.name);

  it("são exatamente listar, gravar, criar grupo e pôr pessoas no grupo", () => {
    expect([...doNumero].sort()).toEqual([
      "crm_add_group_participants",
      "crm_create_group",
      "crm_list_channel_numbers",
      "crm_set_channel_entry_funnel",
    ]);
  });

  it("não estão em allTools (nem no /api/mcp comum, nem na lista dos agentes de atendimento)", () => {
    const deTodos = new Set(allTools.map((t) => t.name));
    for (const nome of doNumero) expect(deTodos.has(nome), nome).toBe(false);
  });

  it("estão na porta Admin e não na Leitura", () => {
    const admin = new Set(ferramentasDaPorta("admin").map((t) => t.name));
    const leitura = new Set(ferramentasDaPorta("leitura").map((t) => t.name));
    for (const nome of doNumero) {
      expect(admin.has(nome), nome).toBe(true);
      expect(leitura.has(nome), nome).toBe(false);
    }
  });

  it("a gravação tira foto do antes e depois na auditoria", () => {
    expect(ESCRITAS_DA_PORTA_ADMIN.crm_set_channel_entry_funnel?.foto).toBeTypeOf("function");
  });
});

/**
 * A PORTA FICHA (PC-036): o Leitor da conversa pelo Claude. Só as quatro
 * ferramentas dele — nenhuma do CRM entra —, e nenhuma delas move, marca ou
 * fala com ninguém. A leitura das fichas para o Gestor fica na porta Leitura.
 */
describe("ferramentasDaPorta('ficha') — o Leitor pelo Claude", () => {
  const ficha = ferramentasDaPorta("ficha");
  const nomes = ficha.map((t) => t.name).sort();

  it("são exatamente as quatro do Leitor", () => {
    expect(nomes).toEqual(
      ["crm_gravar_ficha_do_lead", "crm_leitor_concluir_rodada", "crm_leitor_conversa", "crm_leitor_pendentes"].sort(),
    );
  });

  it("nenhuma está em allTools, na porta Leitura ou na porta Admin", () => {
    const deTodos = new Set(allTools.map((t) => t.name));
    const leitura = new Set(ferramentasDaPorta("leitura").map((t) => t.name));
    const admin = new Set(ferramentasDaPorta("admin").map((t) => t.name));
    for (const nome of nomes) {
      expect(deTodos.has(nome), nome).toBe(false);
      expect(leitura.has(nome), nome).toBe(false);
      expect(admin.has(nome), nome).toBe(false);
    }
  });

  it("nenhuma ferramenta de envio, de etapa, de marcador ou de negócio do CRM entra", () => {
    const doCrm = new Set(allTools.map((t) => t.name));
    for (const t of ficha) expect(doCrm.has(t.name), t.name).toBe(false);
    expect(nomes.some((n) => /send|move|tag|update_lead|stage|retomar|close/.test(n))).toBe(false);
  });

  it("o papel da porta alcança todas (nenhuma registrada e inalcançável)", () => {
    for (const t of ficha) {
      expect(ROLE_RANK[PAPEL_DA_PORTA.ficha] >= ROLE_RANK[t.requiresRole], t.name).toBe(true);
    }
  });

  it("a auditoria da gravação guarda só os nomes dos campos da ficha, nunca o conteúdo", () => {
    const gravar = ficha.find((t) => t.name === "crm_gravar_ficha_do_lead")!;
    const redigido = gravar.redigirParaAuditoria!({
      lead_id: "l-1",
      ficha: { contato: "lead", provas: { interesse: "trecho da conversa" } },
      gatilho: "chat_novo",
    });
    expect(redigido).toEqual({ lead_id: "l-1", ficha: { campos: ["contato", "provas"] }, gatilho: "chat_novo" });
    expect(JSON.stringify(redigido)).not.toContain("trecho da conversa");
  });
});

describe("crm_ler_fichas — só na porta Leitura (PC-036)", () => {
  it("está na Leitura, é só leitura, e não está na Admin nem na Ficha nem em allTools", () => {
    const leitura = ferramentasDaPorta("leitura").find((t) => t.name === "crm_ler_fichas");
    expect(leitura).toBeDefined();
    expect(leitura!.category).toBe("read");
    expect(leitura!.requiresScope).toBe("mcp:read");
    expect(ferramentasDaPorta("admin").some((t) => t.name === "crm_ler_fichas")).toBe(false);
    expect(ferramentasDaPorta("ficha").some((t) => t.name === "crm_ler_fichas")).toBe(false);
    expect(allTools.some((t) => t.name === "crm_ler_fichas")).toBe(false);
  });
});

describe("PC-087 · porta Admin completa", () => {
  it("só liga na porta Admin e só com o módulo agencia_admin_completo", () => {
    expect(portaAdminCompleta("admin", ["agencia_admin_completo"])).toBe(true);
    expect(portaAdminCompleta("admin", [])).toBe(false);
    expect(portaAdminCompleta("leitura", ["agencia_admin_completo"])).toBe(false);
    expect(portaAdminCompleta("ficha", ["agencia_admin_completo"])).toBe(false);
  });

  it("a porta completa tem toda ferramenta de toda porta, sem repetir nome", () => {
    const completa = ferramentasDaPortaCompleta().map((t) => t.name);
    expect(new Set(completa).size).toBe(completa.length);
    for (const porta of ["admin", "leitura", "ficha"] as const) {
      for (const t of ferramentasDaPorta(porta)) expect(completa).toContain(t.name);
    }
    // O que a PM de 30/10 deixava de fora agora entra (decisão do João, 18/12).
    expect(completa).toContain("crm_send_whatsapp_message");
    expect(completa).toContain("crm_get_conversation_history");
  });

  it("desligada, a porta Admin segue a lista fechada de sempre (sem envio)", () => {
    const admin = ferramentasDaPorta("admin").map((t) => t.name);
    expect(admin).not.toContain("crm_send_whatsapp_message");
  });
});
