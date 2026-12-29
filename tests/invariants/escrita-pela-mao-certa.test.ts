/**
 * Quem GRAVA no banco pela própria sessão (migration 9070): fila, registro de
 * envio, memória da IA e auditoria só pelo servidor; o resto com o cargo que a
 * rota cobra; e vínculo só entre linhas do mesmo escritório.
 */
import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";

const container = process.env.TEST_DB_CONTAINER;
if (!container) throw new Error("TEST_DB_CONTAINER ausente — rode via `pnpm test:db`");

function sql(script: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", container!, "psql", "-U", "postgres", "-d", "postgres", "-qtA", "-v", "ON_ERROR_STOP=1", "-f", "-"],
    { input: script, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  ).trim();
}

const A = "aaaaaaaa-0000-4000-8000-000000009070";
const B = "bbbbbbbb-0000-4000-8000-000000009070";
const id = (org: string, n: number) => org.replace("-0000-", `-000${n}-`);
const LEITOR = id(A, 1);
const ATENDENTE = id(A, 2);
const ADMIN = id(A, 3);
const GERENTE = id(A, 8);
const canal = (org: string) => id(org, 4);
const contato = (org: string) => id(org, 5);
const conversa = (org: string) => id(org, 6);
const mensagem = (org: string) => id(org, 7);

/** Roda como a pessoa logada e devolve quantas linhas mudaram, ou o erro do banco. */
function como(user: string, comando: string): string {
  try {
    const saida = sql(`
      begin;
      set local role authenticated;
      select set_config('request.jwt.claims', '{"sub":"${user}","role":"authenticated"}', true);
      with x as (${comando} returning 1) select 'linhas=' || count(*) from x;
      rollback;
    `);
    return saida.split("\n").pop()!;
  } catch (e) {
    const erro = String((e as { stderr?: string }).stderr ?? e);
    if (/permission denied/.test(erro)) return "sem permissão";
    if (/row-level security/.test(erro)) return "recusado";
    throw e;
  }
}

beforeAll(() => {
  sql(`
    insert into auth.users (id, email) values
      ('${LEITOR}','leitor@inv.test'), ('${ATENDENTE}','atendente@inv.test'),
      ('${ADMIN}','admin@inv.test'), ('${GERENTE}','gerente@inv.test');
    ${[A, B]
      .map(
        (o, i) => `
      insert into public.organizations (id, slug, legal_name, display_name, status)
        values ('${o}', 'inv-9070-${i}', 'Inv', 'Inv', 'active');
      insert into public.channel_sessions (id, organization_id, waha_session_name, webhook_secret_encrypted)
        values ('${canal(o)}', '${o}', 'inv-9070-${i}', '\\x00'::bytea);
      insert into public.contacts (id, organization_id, display_name) values ('${contato(o)}', '${o}', 'Contato');
      insert into public.conversations (id, organization_id, channel_session_id, contact_id, channel, status)
        values ('${conversa(o)}', '${o}', '${canal(o)}', '${contato(o)}', 'whatsapp', 'open');
      insert into public.messages (id, organization_id, conversation_id, channel_session_id, contact_id, direction, type, body, status)
        values ('${mensagem(o)}', '${o}', '${conversa(o)}', '${canal(o)}', '${contato(o)}', 'inbound', 'text', 'oi', 'received');`,
      )
      .join("\n")}
    insert into public.user_organizations (user_id, organization_id, role, accepted_at) values
      ('${LEITOR}','${A}','viewer',now()), ('${ATENDENTE}','${A}','agent',now()),
      ('${ADMIN}','${A}','admin',now()), ('${GERENTE}','${A}','manager',now());
    grant select on storage.objects to authenticated;
    alter table storage.objects enable row level security;
    insert into storage.objects (bucket_id, name) values ('lgpd-exports', '${A}/pedido/dados.pdf');
  `);
});

const novaMensagem = (org: string, conv: string, contact: string, session: string) =>
  `insert into public.messages (organization_id, conversation_id, channel_session_id, contact_id, direction, type, body, status)
   values ('${org}','${conv}','${session}','${contact}','outbound','text','x','sent')`;

describe("só o servidor grava", () => {
  const TABELAS = [
    "agent_inbox_items", "ai_agent_runs", "ai_invocations", "ai_router_decisions", "api_audit_log",
    "before_send_traces", "channel_knobs", "channel_session_health", "channel_session_warmup",
    "crm_lead_risk_states", "crm_lead_scores", "cron_jobs", "demanda_conversas", "demandas",
    "disclosure_template_pointers", "disclosure_template_versions", "flywheel_distiller_proposals",
    "flywheel_judge_verdicts", "job_queue", "judge_alignment_pool", "lead_notes",
    "lead_state_transitions", "llm_calls", "meta_templates", "metrics", "nuvemshop_products",
    "org_memory_entries", "org_memory_pointers", "org_memory_versions", "outbound_copies",
    "pacing_ledger", "playbook_pointers", "playbook_versions", "promise_table_pointers",
    "promise_table_versions", "reentry_knob_pointers", "reentry_knob_versions",
    "reentry_template_pointers", "reentry_template_versions", "send_ledger", "skill_activations",
    "skill_pointers", "skill_versions", "storage_redaction_queue",
  ];

  it("a sessão de quem está logado não grava; a service role grava", () => {
    const linhas = sql(`
      select t || '=' || (has_table_privilege('authenticated','public.'||t,'insert')
          or has_table_privilege('authenticated','public.'||t,'update')
          or has_table_privilege('authenticated','public.'||t,'delete')
          or has_table_privilege('anon','public.'||t,'insert'))::text
        || ',' || has_table_privilege('service_role','public.'||t,'insert')::text
      from unnest(array[${TABELAS.map((t) => `'${t}'`).join(",")}]) t`).split("\n");
    expect(linhas).toEqual(TABELAS.map((t) => `${t}=false,true`));
  });

  it("nem o admin do escritório cria linha na auditoria ou na fila", () => {
    expect(como(ADMIN, `insert into public.api_audit_log (organization_id, action) values ('${A}','x')`)).toBe("sem permissão");
    expect(como(ADMIN, `delete from public.job_queue where organization_id = '${A}'`)).toBe("sem permissão");
  });
});

describe("a sessão grava com o cargo da rota", () => {
  it("quem só lê não altera nem apaga mensagem e contato; o atendente altera", () => {
    const mudar = [
      `update public.messages set body = 'y' where id = '${mensagem(A)}'`,
      `delete from public.messages where id = '${mensagem(A)}'`,
      `update public.contacts set display_name = 'y' where id = '${contato(A)}'`,
    ];
    for (const c of mudar) {
      expect(como(LEITOR, c), c).toBe("linhas=0");
      expect(como(ATENDENTE, c), c).toBe("linhas=1");
    }
    expect(como(LEITOR, `insert into public.contacts (organization_id, display_name) values ('${A}','z')`)).toBe("recusado");
    expect(como(ATENDENTE, `insert into public.contacts (organization_id, display_name) values ('${A}','z')`)).toBe("linhas=1");
  });

  it("quem só lê continua lendo", () => {
    expect(
      sql(`set role authenticated; select set_config('request.jwt.claims','{"sub":"${LEITOR}"}',false);
           select count(*) from public.messages;`).split("\n").pop(),
    ).toBe("1");
  });

  it("a linha do tempo só cresce: ninguém reescreve o que já foi registrado", () => {
    expect(como(ADMIN, `delete from public.crm_lead_activities where organization_id = '${A}'`)).toBe("sem permissão");
  });

  it("o número de telefone exige gerente", () => {
    const novo = `insert into public.phone_numbers (organization_id, number, trunk_endpoint) values ('${A}','+5532999990000','sip.inv')`;
    expect(como(ATENDENTE, novo)).toBe("recusado");
    expect(como(GERENTE, novo)).toBe("linhas=1");
  });
});

describe("vínculo só dentro do mesmo escritório", () => {
  it("mensagem não entra na conversa, no contato nem no canal de outro", () => {
    expect(como(ATENDENTE, novaMensagem(A, conversa(A), contato(A), canal(A)))).toBe("linhas=1");
    expect(como(ATENDENTE, novaMensagem(A, conversa(B), contato(A), canal(A)))).toBe("recusado");
    expect(como(ATENDENTE, novaMensagem(A, conversa(A), contato(B), canal(A)))).toBe("recusado");
    expect(como(ATENDENTE, novaMensagem(A, conversa(A), contato(A), canal(B)))).toBe("recusado");
    expect(como(ATENDENTE, `update public.messages set conversation_id = '${conversa(B)}' where id = '${mensagem(A)}'`)).toBe("recusado");
  });

  it("conversa não aponta para o contato de outro", () => {
    expect(como(ATENDENTE, `update public.conversations set contact_id = '${contato(B)}' where id = '${conversa(A)}'`)).toBe("recusado");
    expect(como(ATENDENTE, `update public.conversations set status = 'pending' where id = '${conversa(A)}'`)).toBe("linhas=1");
  });
});

describe("exportação de dados do titular", () => {
  it("só o admin do escritório abre o arquivo", () => {
    const ler = (u: string) =>
      sql(`set role authenticated; select set_config('request.jwt.claims','{"sub":"${u}"}',false);
           select count(*) from storage.objects where bucket_id = 'lgpd-exports';`).split("\n").pop();
    expect([LEITOR, ATENDENTE, GERENTE, ADMIN].map(ler)).toEqual(["0", "0", "0", "1"]);
  });
});
