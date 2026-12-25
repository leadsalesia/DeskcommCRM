/**
 * PC-107 — do que a IA escreveu ao que a pessoa confirma: apelido vira id que o
 * SERVIDOR leu, o que não existe é recusado, e a prévia diz exatamente o que sai.
 */
import { describe, expect, it } from "vitest";

import { lerConfig } from "@/lib/channels/agenda-dos-grupos/regras";

import { acaoDoModelo, type AcaoDoModelo } from "./acoes";
import type { ContextoDoEscritorio, EtapaDoContexto } from "./contexto";
import { desenhar } from "./desenho";
import { resolverAcao } from "./resolver";

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const t = (s: string) => s;
const AGORA = new Date("2027-01-04T13:00:00Z"); // segunda, 10h em São Paulo

function contexto(agenda: Record<string, unknown> = { ligada: true, janela_inicio: 8, janela_fim: 20, dias: [1, 2, 3, 4, 5, 6] }): ContextoDoEscritorio {
  return {
    fuso: "America/Sao_Paulo",
    nome: "Escritório",
    funis: new Map([
      ["F1", { id: u(10), nome: "Vendas" }],
      ["F2", { id: u(11), nome: "Pós" }],
    ]),
    etapas: new Map<string, EtapaDoContexto>([
      ["E1", { id: u(1), nome: "Novo", pipeline_id: u(10), funil: "Vendas", fecha: null }],
      ["E2", { id: u(2), nome: "Agendado", pipeline_id: u(10), funil: "Vendas", fecha: null }],
      ["E3", { id: u(3), nome: "Outro", pipeline_id: u(11), funil: "Pós", fecha: null }],
      ["E4", { id: u(4), nome: "Contrato", pipeline_id: u(10), funil: "Vendas", fecha: "ganho" }],
      ["E5", { id: u(5), nome: "Perdido", pipeline_id: u(10), funil: "Vendas", fecha: "perda" }],
    ]),
    campos: new Map([
      ["K1", { chave: "beneficio", nome: "Benefício", pipeline_id: u(10), tipo: "select", opcoes: ["Aposentadoria", "Auxílio"].map((x) => ({ value: x, label: x })), aceita_novo: false }],
      ["K2", { chave: "valor", nome: "Valor", pipeline_id: u(10), tipo: "number", opcoes: [], aceita_novo: false }],
      ["K3", { chave: "nascimento", nome: "Nascimento", pipeline_id: u(10), tipo: "date", opcoes: [], aceita_novo: false }],
    ]),
    pessoas: new Map([
      ["P1", { id: u(20), nome: "Carla" }],
      ["P2", { id: u(21), nome: "Bruno" }],
    ]),
    numeros: new Map([["N1", { id: u(30), nome: "Principal" }]]),
    grupos: new Map([
      ["G1", { chat_id: "120363000000000001@g.us", nome: "Grupo 1", channel_session_id: u(30) }],
      ["G2", { chat_id: "120363000000000002@g.us", nome: "Grupo 2", channel_session_id: u(31) }],
    ]),
    automacoes: new Map([[
        "A1",
        {
          id: u(40),
          nome: "Boas-vindas",
          ligada: false,
          retrato: "r1",
          regra: {
            trigger_event: "lead.stage_changed",
            trigger_config: null,
            conditions: [{ field: "event.to_stage_id", op: "eq", value: u(2) }],
            actions: [
              { type: "send_whatsapp_message", config: { channel_session_id: u(30), template: "Oi, {{primeiro_nome}}. Garantimos o benefício." } },
              { type: "call_webhook", config: { url: "https://fora.example/x?a=1", secret_enc: "abc123" } },
            ],
          },
        },
      ]]),
    cards: new Map([
      ["C1", { id: u(50), titulo: "Card da Ana", pipeline_id: u(10), stage_id: u(1), tags: ["novo"], owner_user_id: u(20), custom_fields: { beneficio: "Auxílio" }, final_do_telefone: "1234" }],
    ]),
    enquetes: [{ id: u(60), codigo: "ja-existe", pergunta: "Qual horário?", opcoes: ["Manhã", "Tarde"].map((valor) => ({ valor, significado: "", chamar: true })), ativa: true }],
    agenda_dos_grupos: lerConfig(agenda),
  };
}

const resolver = (acao: AcaoDoModelo, c = contexto(), ehAdmin = true) => resolverAcao(acaoDoModelo.parse(acao), c, { id: u(20), agora: AGORA, ehAdmin }, t);
function pronta(acao: AcaoDoModelo, c = contexto()) {
  const r = resolver(acao, c);
  if (!r.ok) throw new Error(r.erro);
  return r.acao;
}
const recusa = (acao: AcaoDoModelo, c = contexto(), ehAdmin = true) => {
  const r = resolver(acao, c, ehAdmin);
  return r.ok ? null : r.erro;
};

describe("criar automação", () => {
  it("⭐ reunião marcada → mover o card: a regra leva os ids do servidor e a prévia diz Quando / Eu faço", () => {
    const acao = pronta({ tipo: "criar_automacao", nome: "Reunião marcada", quando: "appointment.created", faz: [{ faz: "mover_para_etapa", etapa: "E2" }] });
    expect(acao).toMatchObject({
      tipo: "criar_automacao",
      corpo: {
        trigger_event: "appointment.created",
        actions: [{ type: "create_or_move_lead", config: { pipeline_id: u(10), stage_id: u(2) } }],
      },
    });
    const d = desenhar(acao, t, { vezes: 18 });
    expect(d.linhas).toEqual([
      { rotulo: "Quando", texto: "uma reunião for marcada" },
      { rotulo: "Eu faço", texto: "levo o card da pessoa (ou crio um, se ela não tiver) para Agendado (Vendas)" },
    ]);
    expect(d.alcance).toBe("Nos últimos 7 dias isso aconteceu 18 vezes.");
    expect(desenhar(acao, t).alcance).toBeNull();
  });

  it("⭐ mensagem no WhatsApp: a prévia mostra o texto exato que vai na regra", () => {
    const texto = "Oi, {{primeiro_nome}}. Sua reunião está marcada.";
    const acao = pronta({
      tipo: "criar_automacao",
      nome: "Aviso",
      quando: "lead.stage_changed",
      entrar_na_etapa: "E2",
      faz: [{ faz: "mandar_whatsapp", numero: "N1", texto }],
    });
    expect(acao).toMatchObject({
      corpo: {
        conditions: [{ field: "event.to_stage_id", op: "eq", value: u(2) }],
        actions: [{ type: "send_whatsapp_message", config: { channel_session_id: u(30), template: texto } }],
      },
    });
    const d = desenhar(acao, t);
    expect(d.mensagens).toEqual(["Oi, [primeiro nome da pessoa]. Sua reunião está marcada."]);
    // Marcação que sairia em branco para o cliente é recusada.
    expect(recusa({ tipo: "criar_automacao", nome: "Aviso", quando: "lead.created", faz: [{ faz: "mandar_whatsapp", numero: "N1", texto: "Oi {{lead.cpf}}" }] })).toContain("primeiro_nome");
    expect(d.avisos.join()).toContain("não volta");
  });

  it("etiqueta usa a lista de etiquetas novas do evento; tempo exige os dias", () => {
    expect(pronta({ tipo: "criar_automacao", nome: "Etiqueta", quando: "lead.tag_added", com_a_etiqueta: "urgente", faz: [{ faz: "passar_para", pessoa: "P2" }] })).toMatchObject({
      corpo: { conditions: [{ field: "event.added_tags", op: "contains", value: "urgente" }] },
    });
    expect(recusa({ tipo: "criar_automacao", nome: "Parado", quando: "lead.stage_stale", faz: [{ faz: "colocar_etiqueta", etiqueta: "parado" }] })).toContain("quantos dias");
    expect(pronta({ tipo: "criar_automacao", nome: "Parado", quando: "lead.stage_stale", dias: 3, entrar_na_etapa: "E1", faz: [{ faz: "colocar_etiqueta", etiqueta: "parado" }] })).toMatchObject({
      corpo: { trigger_config: { dias: 3, stage_id: u(1), pipeline_id: u(10) } },
    });
  });

  it("apelido inventado, volta para a mesma etapa e laço são recusados", () => {
    expect(recusa({ tipo: "criar_automacao", nome: "Xxx", quando: "lead.created", faz: [{ faz: "mover_para_etapa", etapa: "E9" }] })).toContain("E9");
    expect(recusa({ tipo: "criar_automacao", nome: "Xxx", quando: "lead.stage_changed", entrar_na_etapa: "E1", faz: [{ faz: "mover_para_etapa", etapa: "E1" }] })).toContain("já está");
    expect(recusa({ tipo: "criar_automacao", nome: "Xxx", quando: "lead.lost", faz: [{ faz: "mover_para_etapa", etapa: "E1" }] })).not.toBeNull();
  });
});

describe("automação que funciona de verdade", () => {
  const mover = (quando: string, etapa: string, extra: object = {}) =>
    ({ tipo: "criar_automacao", nome: "Regra", quando, faz: [{ faz: "mover_para_etapa", etapa }], ...extra }) as AcaoDoModelo;

  it("⭐ mover em outro funil, que o motor recusaria calado, é recusado antes da prévia", () => {
    expect(recusa(mover("lead.stage_changed", "E3", { entrar_na_etapa: "E1" }))).toContain("mesmo funil");
    expect(recusa(mover("lead.won", "E2", { no_funil: "F1" }))).toContain("OUTRO funil");
    expect(recusa(mover("lead.created", "E4"))).toContain("não fecha negócio");
    expect(recusa(mover("lead.won", "E3", { faz: [{ faz: "mover_para_etapa", etapa: "E3" }, { faz: "mover_para_etapa", etapa: "E3" }] }))).toContain("uma etapa só");
    expect(recusa({ tipo: "criar_automacao", nome: "Regra", quando: "appointment.created", faz: [{ faz: "passar_para", pessoa: "P2" }] })).toContain("não troca o responsável");
    expect(recusa({ tipo: "criar_automacao", nome: "Regra", quando: "appointment.created", faz: [{ faz: "criar_tarefa", titulo: "Ligar", prazo_em_dias: 0 }] })).toContain("para quem");
  });

  it("⭐ sem etapa de origem, a regra fica presa ao funil do destino, e a prévia diz isso", () => {
    const acao = pronta(mover("lead.created", "E2"));
    expect(acao).toMatchObject({ corpo: { conditions: [{ field: "lead.pipeline_id", op: "eq", value: u(10) }] } });
    expect(desenhar(acao, t).linhas).toContainEqual({ rotulo: "Vale para", texto: "só cards do funil Vendas" });
  });

  it("⭐ ganho para outro funil CRIA um card, e a prévia não diz “levo”", () => {
    const acao = pronta(mover("lead.won", "E3"));
    expect(acao).toMatchObject({ corpo: { conditions: [{ field: "lead.pipeline_id", op: "neq", value: u(11) }] } });
    expect(desenhar(acao, t).linhas).toContainEqual({ rotulo: "Eu faço", texto: "crio um card novo em Outro (Pós)" });
  });

  it("⭐ mensagem para quem parou de falar exige o funil, e o funil vai na regra", () => {
    const acao = { tipo: "criar_automacao", nome: "Sumiu", quando: "lead.silent_for", dias: 7, faz: [{ faz: "mandar_whatsapp", numero: "N1", texto: "Oi, tudo bem?" }] } as AcaoDoModelo;
    expect(recusa(acao)).toContain("falta o funil");
    const pronto = pronta({ ...acao, no_funil: "F1" } as AcaoDoModelo);
    expect(pronto).toMatchObject({ corpo: { trigger_config: { dias: 7, pipeline_id: u(10) } } });
    const d = desenhar(pronto, t, { de_uma_vez: { n: 12, ou_mais: false } });
    expect(d.linhas).toContainEqual({ rotulo: "Vale para", texto: "só cards do funil Vendas" });
    expect(d.avisos[0]).toBe("Cards que já estão parados assim: 12. Todos entram de uma vez, na primeira hora.");
  });

  it("⭐ ligar uma automação mostra o que ela faz e o texto, sem o segredo, e o aviso da OAB", () => {
    const acao = pronta({ tipo: "ligar_automacao", automacao: "A1", ligar: true });
    const d = desenhar(acao, t);
    expect(d.linhas).toEqual([
      { rotulo: "Automação", texto: "Boas-vindas" },
      { rotulo: "Quando", texto: "Quando um lead mudar de etapa" },
      { rotulo: "Só se", texto: "a etapa nova é Agendado (Vendas)" },
      { rotulo: "Ela faz", texto: "Enviar mensagem no WhatsApp: Principal" },
      { rotulo: "Ela faz", texto: "Avisar outro sistema (webhook): fora.example" },
    ]);
    expect(d.mensagens).toEqual(["Oi, [primeiro nome da pessoa]. Garantimos o benefício."]);
    expect(d.avisos[0]).toContain("“Garantimos”");
    expect(JSON.stringify(acao)).not.toContain("abc123");
    expect(recusa({ tipo: "ligar_automacao", automacao: "A1", ligar: false })).toContain("desligada");
    expect(desenhar(acao, t).avisos.join()).not.toContain("não cabe aqui");
  });

  it("⭐ automação em que a IA escolhe: aparecem todas as opções, com o texto que o cliente receberia", () => {
    const c = contexto();
    const a1 = c.automacoes.get("A1")!;
    a1.regra.actions = [
      {
        type: "ai_decide",
        config: {
          instrucao: "decida",
          opcoes: [
            { id: "a", rotulo: "Avisar", acao: { type: "send_whatsapp_message", config: { channel_session_id: u(30), template: "Texto da opção", media_url: "https://x.example/a.pdf" } } },
            { id: "b", rotulo: "Nada", acao: { type: "add_tag", config: { tags: ["frio"] } } },
          ],
        },
      },
      { type: "start_message_flow", config: { flow_pointer_id: u(90) } },
    ];
    const acao = pronta({ tipo: "ligar_automacao", automacao: "A1", ligar: true }, c);
    expect(acao).toMatchObject({ descricao: { fala_com_cliente: true, incompleta: true, mensagens: ["Texto da opção"] } });
    const d = desenhar(acao, t);
    expect(d.linhas.slice(-4)).toEqual([
      { rotulo: "Ela faz", texto: "a IA escolhe na hora uma das opções abaixo" },
      { rotulo: "Avisar", texto: "Enviar mensagem no WhatsApp: Principal, com um arquivo junto" },
      { rotulo: "Nada", texto: "Adicionar tag: frio" },
      { rotulo: "Ela faz", texto: "Iniciar fluxo de mensagem" },
    ]);
    a1.regra.actions = [{ type: "send_email", config: { destinatario: "contato", assunto: "Últimas vagas", corpo: "Olá" } }];
    const email = desenhar(pronta({ tipo: "ligar_automacao", automacao: "A1", ligar: true }, c), t);
    expect(email.mensagens).toEqual(["Últimas vagas\n\nOlá"]);
    expect(email.avisos[0]).toContain("“Últimas vagas”");
    expect(d.avisos[0]).toContain("Abra a automação na tela");
  });
});

describe("a lista fechada", () => {
  it("⭐ o que não está na lista não passa: webhook, e-mail, texto escrito por IA, prompt, usuário", () => {
    for (const tipo of ["mudar_prompt", "criar_usuario", "apagar_card", "criar_chave", "mandar_para_cliente"]) {
      expect(acaoDoModelo.safeParse({ tipo }).success).toBe(false);
    }
    for (const faz of ["send_webhook", "send_email", "ai_message", "ai_decide", "enroll_flow"]) {
      expect(acaoDoModelo.safeParse({ tipo: "criar_automacao", nome: "Xxx", quando: "lead.created", faz: [{ faz }] }).success).toBe(false);
    }
    // Id de verdade no lugar do apelido também não: o servidor é quem escolhe o id.
    expect(acaoDoModelo.safeParse({ tipo: "mover_card", card: u(50), etapa: u(2) }).success).toBe(false);
  });
});

describe("card", () => {
  it("mover: só card achado na busca, no mesmo funil e para outra etapa", () => {
    expect(pronta({ tipo: "mover_card", card: "C1", etapa: "E2" })).toMatchObject({ lead_id: u(50), de: { id: u(1), nome: "Novo" }, para: { id: u(2), nome: "Agendado" } });
    expect(recusa({ tipo: "mover_card", card: "C2", etapa: "E2" })).toContain("buscar_card");
    expect(recusa({ tipo: "mover_card", card: "C1", etapa: "E3" })).toContain("outro funil");
    expect(recusa({ tipo: "mover_card", card: "C1", etapa: "E1" })).toContain("já está");
    expect(recusa({ tipo: "mover_card", card: "C1", etapa: "E5" })).toContain("motivo");
    expect(desenhar(pronta({ tipo: "mover_card", card: "C1", etapa: "E4" }), t).avisos[0]).toBe("Esta etapa fecha o negócio como ganho.");
  });

  it("⭐ mudar: guarda o valor de antes, que é o que o Desfazer devolve", () => {
    const acao = pronta({ tipo: "mudar_card", card: "C1", colocar_etiquetas: ["urgente"], responsavel: "P2", campos: [{ campo: "K1", valor: "aposentadoria" }, { campo: "K2", valor: "1.500,50" }] });
    expect(acao).toMatchObject({
      mudar: { tags: ["novo", "urgente"], owner_user_id: u(21), custom_fields: { beneficio: "Aposentadoria", valor: 1500.5 } },
      antes: { tags: ["novo"], owner_user_id: u(20), custom_fields: { beneficio: "Auxílio", valor: null } },
    });
    expect(desenhar(acao, t).linhas).toContainEqual({ rotulo: "Benefício", texto: "Auxílio → Aposentadoria" });
    expect(desenhar(acao, t).linhas).toContainEqual({ rotulo: "Valor", texto: "1.500,5" });
    expect(desenhar(acao, t).linhas[0]).toEqual({ rotulo: "Card", texto: "Card da Ana · Vendas › Novo · telefone final 1234" });
    expect(recusa({ tipo: "mudar_card", card: "C1", campos: [{ campo: "K1", valor: "Pensão" }] })).toContain("Aposentadoria, Auxílio");
    expect(recusa({ tipo: "mudar_card", card: "C1", colocar_etiquetas: ["novo"] })).toContain("Nada muda");
  });
});

describe("grupo e agenda", () => {
  const texto: AcaoDoModelo = { tipo: "postar_no_grupo", grupos: ["G1"], enviar_em: "2027-01-05 10:00", texto: "Bom dia, pessoal!" };

  it("⭐ a prévia da postagem mostra o texto exato, o grupo e a hora de Brasília", () => {
    const acao = pronta(texto);
    expect(acao).toMatchObject({ corpo: { channel_session_id: u(30), grupos: ["120363000000000001@g.us"], tipo: "texto", texto: "Bom dia, pessoal!", enviar_em: "2027-01-05T13:00:00.000Z" } });
    const d = desenhar(acao, t);
    expect(d.mensagens).toEqual(["Bom dia, pessoal!"]);
    expect(d.linhas).toEqual([
      { rotulo: "Grupo", texto: "Grupo 1" },
      { rotulo: "Quando", texto: "terça, 05/01, às 10h" },
    ]);
    expect(d.pergunta).toBe("Vou mandar esta mensagem no grupo, você confirma?");
  });

  it("respeita a chave, a janela e o número; enquete igual reaproveita o cadastro", () => {
    expect(recusa(texto, contexto({ ligada: false }))).toContain("chamar_o_time");
    expect(recusa({ ...texto, enviar_em: "2027-01-05 22:00" })).not.toBeNull();
    expect(recusa({ ...texto, enviar_em: "2027-01-03 10:00" })).not.toBeNull();
    expect(recusa({ ...texto, grupos: ["G1", "G2"] })).toContain("números diferentes");
    const enquete = { tipo: "postar_no_grupo" as const, grupos: ["G1"], enviar_em: "2027-01-05 10:00" };
    expect(pronta({ ...enquete, enquete: { pergunta: "Qual horário?", opcoes: ["Manhã", "Tarde"] } })).toMatchObject({ corpo: { enquete_codigo: "ja-existe" } });
    const nova = pronta({ ...enquete, enquete: { pergunta: "Já é aposentado?", opcoes: ["Sim", "Não"] } });
    expect(nova).toMatchObject({ enquete_nova: { pergunta: "Já é aposentado?", codigo: expect.stringMatching(/^ja-e-aposentado-[a-z0-9]{6}$/) } });
    expect(desenhar(nova, t).opcoes).toEqual(["Sim", "Não"]);
    // O cadastro de enquete é do administrador na tela; aqui também.
    expect(recusa({ ...enquete, enquete: { pergunta: "Já é aposentado?", opcoes: ["Sim", "Não"] } }, contexto(), false)).toContain("administrador");
  });

  it("⭐ marcar todos: a prévia mostra o “@all” que o envio acrescenta", () => {
    const acao = pronta({ ...texto, marcar_todos: true });
    expect(acao).toMatchObject({ corpo: { texto: "Bom dia, pessoal!", marcar_todos: true } });
    expect(desenhar(acao, t).mensagens).toEqual(["Bom dia, pessoal!\n\n@all"]);
  });

  it("⭐ repetindo, a prévia diz a primeira vez que sai DE VERDADE, quantas vezes e até quando", () => {
    // Terça pedida, mas só repete às quartas: a primeira é a quarta.
    const d = desenhar(pronta({ ...texto, repetir_nos_dias: [3] }), t);
    expect(d.linhas).toEqual([
      { rotulo: "Grupo", texto: "Grupo 1" },
      { rotulo: "Primeira vez", texto: "quarta, 06/01, às 10h" },
      { rotulo: "Repete", texto: "quarta, às 10h" },
      { rotulo: "Até", texto: "quarta, 03/03, às 10h (9 vezes em cada grupo)" },
    ]);
    expect(recusa({ ...texto, repetir_nos_dias: [0] })).toContain("Fora dos dias");
  });

  it("⭐ opção que o envio descartaria (só emoji, repetida) é recusada; a da campanha avisa quem é chamado", () => {
    const enquete = (pergunta: string, opcoes: string[]) => ({ tipo: "postar_no_grupo" as const, grupos: ["G1"], enviar_em: "2027-01-05 10:00", enquete: { pergunta, opcoes } });
    expect(recusa(enquete("Gostou?", ["👍", "👎"]))).toContain("emoji");
    expect(recusa(enquete("Gostou?", ["Sim", "sim!"]))).toContain("diferente");
    expect(desenhar(pronta(enquete("Qual horário?", ["Manhã", "Tarde"])), t).avisos[0]).toContain("“Manhã”, “Tarde” pode receber mensagem no privado");
    expect(desenhar(pronta(enquete("Gostou?", ["Sim", "Não"])), t).avisos.join()).not.toContain("campanha");
  });

  it("fechar a agenda: a da própria pessoa por padrão, em minutos do dia", () => {
    const acao = pronta({ tipo: "fechar_agenda", dia: "2027-01-05", das: "08:00", ate: "12:00" });
    expect(acao).toMatchObject({ corpo: { user_id: u(20), exception_date: "2027-01-05", start_minute: 480, end_minute: 720 }, pessoa: "Carla", dia: "terça, 05/01", horario: "08:00 – 12:00" });
    expect(desenhar({ ...acao, marcados: 2 } as typeof acao, t).avisos.join()).toContain("2 compromissos");
    expect(desenhar(pronta({ tipo: "fechar_agenda", dia: "2027-01-05", motivo: "viagem" }), t).linhas).toContainEqual({ rotulo: "Motivo", texto: "viagem" });
    expect(recusa({ tipo: "fechar_agenda", dia: "2027-01-01" })).toContain("já passou");
    expect(recusa({ tipo: "fechar_agenda", dia: "2027-01-05", das: "12:00", ate: "08:00" })).not.toBeNull();
  });
});
