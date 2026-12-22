import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

/**
 * Migration 9063 (PC-097) — a conversa parada fecha sozinha, contra o Postgres do
 * baseline.
 *
 * Fechar a conversa errada é pior do que não fechar nenhuma. Por isso o peso aqui
 * está no que NÃO pode fechar, um caso por motivo:
 *  - ⭐ o cliente falou por último (está sem resposta), inclusive quando só a
 *    saudação automática do celular "respondeu";
 *  - ⭐ a conversa passou para a equipe e quem falou por último foi a IA;
 *  - ⭐ follow-up vivo, inclusive pausado — fechar cancelaria a régua;
 *  - caso humano, tarefa, compromisso, mensagem, retorno e lembrete por vencer,
 *    aviso do Jev sem tratar; grupo;
 *  - ⭐ mensagem que entrou agora e o resumo da conversa ainda não viu.
 * E que, fechada, ela reabre quando o cliente escreve — também com a mensagem que
 * ele escreveu antes e o canal só entregou depois.
 */
const container = process.env.TEST_DB_CONTAINER;
if (!container) {
  throw new Error("TEST_DB_CONTAINER not set — rode via `pnpm test:db` (scripts/test-db.sh)");
}
const PORT = Number(process.env.TEST_DB_PORT ?? 54329);
const pool = new pg.Pool({ connectionString: `postgresql://postgres:postgres@127.0.0.1:${PORT}/postgres`, max: 4 });

const ORG = "90630000-0000-4000-8000-00000000000a";
const OUTRA = "90630000-0000-4000-8000-00000000000b";
const PESSOA = "90630000-1111-4000-8000-000000000001";
const sessao: Record<string, string> = {};
let seq = 0;

interface Conversa { id: string; contato: string; org: string }

/** O texto da ausência automática, como `lerTextosAutomaticos` o devolve (normalizado). */
const AUSENCIA = "Olá!  Estamos fora do horário.";
const AUTOMATICOS = ["[unsupported message]", "olá! estamos fora do horário."];

async function mensagem(c: Conversa, direcao: "inbound" | "outbound", diasAtras: number, o: { via?: string; status?: string; tipo?: string; texto?: string } = {}) {
  const quando = `now() - interval '${diasAtras} days'`;
  await pool.query(
    `insert into messages (organization_id, conversation_id, channel_session_id, contact_id, type, direction, body, sent_via, status, sent_at, created_at)
     values ($1,$2,$3,$4,$5,$6,$9,$7,$8,${quando},${quando})`,
    [c.org, c.id, sessao[c.org], c.contato, o.tipo ?? "text", direcao, o.via ?? (direcao === "outbound" ? "ai" : "external_device"), o.status ?? (direcao === "outbound" ? "sent" : "received"), o.texto ?? "oi"],
  );
}

/** Conversa parada há `dias`: o cliente falou, e a última palavra foi nossa. */
async function parada(dias: number, o: { via?: string; org?: string; grupo?: boolean } = {}): Promise<Conversa> {
  seq += 1;
  const org = o.org ?? ORG;
  const contato = (await pool.query<{ id: string }>(
    `insert into contacts (organization_id, display_name, phone_number) values ($1,$2,$3) returning id`,
    [org, `Cliente 9063-${seq}`, `+55119063${String(seq).padStart(5, "0")}`])).rows[0]!.id;
  const id = (await pool.query<{ id: string }>(
    `insert into conversations (organization_id, contact_id, channel_session_id, status, is_group, group_chat_id, created_at)
     values ($1,$2,$3,'open',$4,$5, now() - interval '${dias + 2} days') returning id`,
    [org, contato, sessao[org], o.grupo ?? false, o.grupo ? `g-9063-${seq}@g.us` : null])).rows[0]!.id;
  const c = { id, contato, org };
  await mensagem(c, "inbound", dias + 1);
  await mensagem(c, "outbound", dias, { via: o.via });
  await resumo(c, dias);
  return c;
}

/** O resumo que `fn_mark_conversation_message` mantém, posto na data do cenário. */
async function resumo(c: Conversa, dias: number) {
  await pool.query(
    `update conversations set last_message_at = now() - make_interval(days => $2),
            last_outbound_at = now() - make_interval(days => $2), last_inbound_at = now() - make_interval(days => $2 + 1)
      where id = $1`, [c.id, dias]);
}
const status = async (c: Conversa) =>
  (await pool.query<{ status: string }>(`select status from conversations where id = $1`, [c.id])).rows[0]!.status;
const podeFechar = async (c: Conversa, dias = 20) =>
  (await pool.query(`select 1 from fn_conversas_paradas($1, $2, $4, $3)`, [c.org, dias, c.id, AUTOMATICOS])).rowCount === 1;
const fechar = async (org = ORG, dias = 20, limite = 100) =>
  (await pool.query<{ conversation_id: string }>(`select conversation_id from fn_fechar_conversas_paradas($1,$2,$4,$3,'rodada-9063')`, [org, dias, limite, AUTOMATICOS]))
    .rows.map((r) => r.conversation_id);

beforeAll(async () => {
  for (const [id, slug] of [[ORG, "org-9063-a"], [OUTRA, "org-9063-b"]] as const) {
    await pool.query(`insert into organizations (id, slug, legal_name, display_name) values ($1,$2::text,$2::text,$2::text)`, [id, slug]);
    sessao[id] = (await pool.query<{ id: string }>(
      `insert into channel_sessions (organization_id, provider, waha_session_name, status, webhook_secret_encrypted)
       values ($1,'waha',$2,'WORKING','\\x00'::bytea) returning id`, [id, `sessao-${slug}`])).rows[0]!.id;
  }
  await pool.query(`insert into auth.users (id, email) values ($1, 'p9063@invariant.test') on conflict do nothing`, [PESSOA]);
  await pool.query(`insert into user_organizations (user_id, organization_id, role, accepted_at) values ($1,$2,'agent',now())`, [PESSOA, ORG]);
});

afterAll(async () => {
  await pool.end();
});

describe("9063 — o que fecha", () => {
  it("20 dias sem mensagem e a última palavra foi nossa: fecha; com 19 dias, não", async () => {
    const velha = await parada(21);
    const nova = await parada(19);
    expect(await podeFechar(velha)).toBe(true);
    expect(await podeFechar(nova)).toBe(false);
    const fechadas = await fechar();
    expect(fechadas).toContain(velha.id);
    expect(fechadas).not.toContain(nova.id);
    expect(await status(velha)).toBe("closed");
    expect(await status(nova)).toBe("open");
    // Na segunda rodada não há o que fazer: fechada não fecha de novo.
    expect(await fechar()).toEqual([]);
  });

  it("⭐ reabre sozinha quando o cliente escreve, e nada do histórico sumiu", async () => {
    const c = await parada(40);
    await fechar();
    expect(await status(c)).toBe("closed");
    await mensagem(c, "inbound", 0);
    expect(await status(c)).toBe("open");
    const { rows } = await pool.query(`select count(*)::int as n from messages where conversation_id = $1`, [c.id]);
    expect(rows[0]).toEqual({ n: 3 });
  });

  it("⭐ a mensagem que o cliente escreveu ANTES do fechamento e o canal só entregou depois também reabre", async () => {
    const c = await parada(40);
    await fechar();
    expect(await status(c)).toBe("closed");
    // Escrita há 2 horas (hora do WhatsApp), gravada agora: o canal estava fora do ar.
    await pool.query(
      `insert into messages (organization_id, conversation_id, channel_session_id, contact_id, type, direction, body, status, sent_at)
       values ($1,$2,$3,$4,'text','inbound','alguém aí?','received', now() - interval '2 hours')`, [ORG, c.id, sessao[ORG], c.contato]);
    await pool.query(`select fn_mark_conversation_message($1,'inbound','alguém aí?', now() - interval '2 hours')`, [c.id]);
    const { rows } = await pool.query(
      `select status, unread_count_for_assignee > 0 as nao_lida, last_inbound_at > now() - interval '3 hours' as andou from conversations where id = $1`, [c.id]);
    expect(rows[0]).toEqual({ status: "open", nao_lida: true, andou: true });
  });

  it("⭐ quem reabre pelo botão fica com ela aberta: a rodada seguinte não fecha de novo", async () => {
    const c = await parada(40);
    expect(await fechar()).toContain(c.id);
    await pool.query(`select fn_service_status($1,$2,'open')`, [ORG, c.id]);
    expect(await status(c)).toBe("open");
    expect(await podeFechar(c)).toBe(false);
    expect(await fechar()).not.toContain(c.id);
    expect(await status(c)).toBe("open");
    // E não para sempre: 20 dias depois, sem ninguém falar, ela volta a poder fechar.
    await pool.query(`update conversations set service_started_at = now() - interval '21 days' where id = $1`, [c.id]);
    expect(await podeFechar(c)).toBe(true);
  });

  it("⭐ deixa uma linha de auditoria com o estado e o responsável de antes, na mesma transação", async () => {
    const c = await parada(33, { via: "user" });
    await pool.query(`update conversations set assigned_to_user_id = $2, assigned_at = now() - interval '34 days', status = 'claimed' where id = $1`, [c.id, PESSOA]);
    await resumo(c, 33);
    await fechar();
    const { rows } = await pool.query(
      `select organization_id, action, request_id, metadata from api_audit_log where resource_id = $1`, [c.id]);
    expect(rows).toEqual([{
      organization_id: ORG, action: "conversation.closed_by_inactivity", request_id: "rodada-9063",
      metadata: { dias: 20, status_de_antes: "claimed", responsavel_de_antes: PESSOA },
    }]);
  });

  it("a conversa que uma PESSOA atendeu e o cliente não respondeu também fecha, e guarda quem atendeu", async () => {
    for (const via of ["user", "external_device"]) {
      const c = await parada(30, { via });
      await pool.query(`update conversations set assigned_to_user_id = $2, assigned_at = now() - interval '31 days', status = 'claimed', last_handoff_at = now() - interval '35 days' where id = $1`, [c.id, PESSOA]);
      await resumo(c, 30);
      expect(await podeFechar(c), via).toBe(true);
      expect(await fechar()).toContain(c.id);
      const { rows } = await pool.query(`select status, assigned_to_user_id from conversations where id = $1`, [c.id]);
      expect(rows[0]).toEqual({ status: "closed", assigned_to_user_id: PESSOA });
    }
  });

  it("o limite da rodada vale, das mais antigas para as mais novas", async () => {
    const [a, b, d] = [await parada(50), await parada(90), await parada(70)];
    expect(await fechar(ORG, 20, 2)).toEqual([b.id, d.id]);
    expect(await status(a)).toBe("open");
    expect(await fechar(ORG, 20, 2)).toEqual([a.id]);
  });
});

describe("9063 — o que NÃO fecha", () => {
  /** Monta, exige que o cenário fecharia sem o motivo, aplica o motivo e exige que não feche. */
  async function naoFecha(motivo: (c: Conversa) => Promise<unknown>, o: Parameters<typeof parada>[1] = {}) {
    const c = await parada(30, o);
    expect(await podeFechar(c), "controle: sem o motivo, fecharia").toBe(true);
    await motivo(c);
    await resumo(c, 30);
    expect(await podeFechar(c)).toBe(false);
    expect(await fechar()).not.toContain(c.id);
    expect(await status(c)).not.toBe("closed");
  }

  it("⭐ o cliente falou por último", () => naoFecha((c) => mensagem(c, "inbound", 29)));
  it("⭐ nossa resposta depois dele FALHOU: ele continua sem resposta", () =>
    naoFecha(async (c) => {
      await mensagem(c, "inbound", 29);
      await mensagem(c, "outbound", 28, { status: "failed" });
    }));
  it("⭐ só a ausência automática do celular 'respondeu' o cliente", () =>
    naoFecha(async (c) => {
      await mensagem(c, "inbound", 29);
      await mensagem(c, "outbound", 29, { via: "external_device", texto: AUSENCIA });
    }));
  it("⭐ a mesma ausência com espaço especial no meio (o que o WhatsApp manda)", () =>
    naoFecha(async (c) => {
      await mensagem(c, "inbound", 29);
      await mensagem(c, "outbound", 29, { via: "external_device", texto: "Olá!\u00a0Estamos fora do\u202fhorário." });
    }));
  it("⭐ alguém da equipe acabou de assumir", () =>
    naoFecha((c) => pool.query(`update conversations set assigned_to_user_id = $2, assigned_at = now(), status = 'claimed' where id = $1`, [c.id, PESSOA]), { via: "user" }));
  it("fala do celular com mais de 90 dias: não dá para saber se foi uma pessoa", async () => {
    expect(await podeFechar(await parada(95, { via: "external_device" }))).toBe(false);
    expect(await podeFechar(await parada(95, { via: "user" }))).toBe(true);
    expect(await podeFechar(await parada(80, { via: "external_device" }))).toBe(true);
  });
  it("⭐ passou para a equipe e quem falou por último foi a IA", () =>
    naoFecha((c) => pool.query(`update conversations set last_handoff_at = now() - interval '30 days', bot_silenced_until = 'infinity' where id = $1`, [c.id])));

  it.each(["active", "waiting_reply", "paused_handoff", "paused_manual"])("⭐ follow-up %s", (estado) =>
    naoFecha(async (c) => {
      const versao = (await pool.query<{ id: string }>(`insert into followup_flow_versions (organization_id, graph) values ($1,'{"nodes":[],"edges":[]}') returning id`, [ORG])).rows[0]!.id;
      const fluxo = (await pool.query<{ id: string }>(`insert into followup_flow_pointers (organization_id, name, status, active_version_id) values ($1,$2,'active',$3) returning id`, [ORG, `regua-9063-${estado}`, versao])).rows[0]!.id;
      await pool.query(
        `insert into followup_enrollments (organization_id, pointer_id, version_id, contact_id, conversation_id, current_node_id, status, next_eval_at)
         values ($1,$2,$3,$4,$5,'inicio',$6, now() + interval '15 days')`, [ORG, fluxo, versao, c.contato, c.id, estado]);
    }));

  it("caso humano aberto", () =>
    naoFecha((c) => pool.query(`insert into agent_cases (organization_id, conversation_id, status, title, summary, blocker) values ($1,$2,'awaiting_human','Caso','Resumo','Humano')`, [ORG, c.id])));
  it("caso humano esperando o cliente", () =>
    naoFecha((c) => pool.query(`insert into agent_cases (organization_id, conversation_id, status, title, summary, blocker) values ($1,$2,'awaiting_lead','Caso','Resumo','Humano')`, [ORG, c.id])));
  it("tarefa em aberto do contato, ou do negócio dele", async () => {
    await naoFecha((c) => pool.query(`insert into crm_tasks (organization_id, contact_id, title, status) values ($1,$2,'Ligar de volta','pending')`, [ORG, c.contato]));
    await naoFecha(async (c) => {
      const lead = (await pool.query<{ id: string }>(
        `insert into crm_leads (organization_id, pipeline_id, stage_id, contact_id, title, source)
         select $1, p.id, s.id, $2, 'Negócio 9063', 'manual' from crm_pipelines p join crm_stages s on s.pipeline_id = p.id
          where p.organization_id = $1 and not s.is_won and not s.is_lost order by p.is_default desc, s.position limit 1 returning id`, [ORG, c.contato])).rows[0]!.id;
      await pool.query(`insert into crm_tasks (organization_id, lead_id, title, status) values ($1,$2,'Mandar proposta','in_progress')`, [ORG, lead]);
    });
  });
  it.each(["jev_pedido_de_humano", "jev_parar_de_receber"])("aviso %s que ninguém tratou", (kind) =>
    naoFecha((c) => pool.query(`insert into agent_inbox_items (organization_id, kind, severity, title, body, ref_kind, ref_id, status) values ($1,$3,'warn','Aviso','Aviso','conversation',$2,'open')`, [ORG, c.id, kind])));
  it("reunião de poucos dias atrás, ainda sem desfecho", () =>
    naoFecha((c) => pool.query(`insert into calendar_appointments (organization_id, contact_id, title, starts_at, ends_at, status) values ($1,$2,'Consulta', now() - interval '1 day', now() - interval '23 hours','confirmed')`, [ORG, c.contato])));
  it("compromisso futuro", () =>
    naoFecha((c) => pool.query(`insert into calendar_appointments (organization_id, contact_id, title, starts_at, ends_at, status) values ($1,$2,'Consulta', now() + interval '3 days', now() + interval '3 days 1 hour','confirmed')`, [ORG, c.contato])));
  it("mensagem agendada", () =>
    naoFecha((c) => pool.query(`insert into scheduled_messages (organization_id, conversation_id, body, send_at, status) values ($1,$2,'oi', now() + interval '2 days','scheduled')`, [ORG, c.id])));
  it("retorno marcado", () =>
    naoFecha((c) => pool.query(`insert into cron_jobs (organization_id, contact_id, kind, next_run_at, enabled) values ($1,$2,'at', now() + interval '2 days', true)`, [ORG, c.contato])));
  it("lembrete por vencer", () =>
    naoFecha((c) => pool.query(`update conversations set snooze_until = now() + interval '2 days' where id = $1`, [c.id])));

  it("grupo", async () => {
    const c = await parada(30, { grupo: true });
    expect(await podeFechar(c)).toBe(false);
  });

  it("⭐ mensagem recém-gravada que o resumo da conversa ainda não viu", () =>
    naoFecha(async (c) => {
      // Só a linha da mensagem: `last_message_at` continua dizendo "30 dias".
      await mensagem(c, "outbound", 0, { via: "user" });
    }));

  it("reação do cliente é sinal de vida: conta como mensagem no prazo", () =>
    naoFecha((c) => mensagem(c, "inbound", 1, { tipo: "reaction" })));
});

describe("9063 — uma organização por vez, e só o servidor", () => {
  it("fechar numa não encosta na outra", async () => {
    const daOutra = await parada(60, { org: OUTRA });
    await fechar(ORG);
    expect(await status(daOutra)).toBe("open");
    expect(await fechar(OUTRA)).toEqual([daOutra.id]);
  });

  it("prazo zero ou negativo não fecha nada", async () => {
    const c = await parada(30);
    expect(await fechar(ORG, 0)).toEqual([]);
    expect(await fechar(ORG, -5)).toEqual([]);
    expect(await status(c)).toBe("open");
  });

  it("sem a lista das automáticas não fecha ninguém", async () => {
    const c = await parada(30);
    const { rowCount } = await pool.query(`select * from fn_fechar_conversas_paradas($1, 20, null)`, [ORG]);
    expect(rowCount).toBe(0);
    expect(await status(c)).toBe("open");
  });

  it.each(["anon", "authenticated"])("%s não executa nenhuma das duas", async (papel) => {
    const c = await pool.connect();
    try {
      for (const sql of [`select * from fn_conversas_paradas('${ORG}', 20, '{}')`, `select * from fn_fechar_conversas_paradas('${ORG}', 20, '{}', 1)`]) {
        await c.query("begin");
        await c.query(`set local role ${papel}`);
        await expect(c.query(sql)).rejects.toThrow(/permission denied/);
        await c.query("rollback");
      }
    } finally {
      c.release();
    }
  });

  it("⭐ a mensagem que chega durante o fechamento não fica numa conversa fechada", async () => {
    const c = await parada(30);
    const cliente = await pool.connect();
    try {
      // O cliente escreve: a transação dele já tem a trava do atendimento e ainda não terminou.
      await cliente.query("begin");
      await cliente.query(`select fn_service_lock($1,$2)`, [ORG, c.contato]);
      const rodada = fechar();
      await new Promise((r) => setTimeout(r, 300));
      await cliente.query(
        `insert into messages (organization_id, conversation_id, channel_session_id, contact_id, type, direction, body, status, sent_at)
         values ($1,$2,$3,$4,'text','inbound','voltei','received',now())`, [ORG, c.id, sessao[ORG], c.contato]);
      await cliente.query("commit");
      expect(await rodada).not.toContain(c.id);
    } finally {
      cliente.release();
    }
    expect(await status(c)).toBe("open");
  });
});
