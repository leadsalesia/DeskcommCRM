import "server-only";

/**
 * PC-107 — faz o que a pessoa confirmou, e desfaz.
 *
 * Chama as MESMAS rotas da tela, no mesmo processo e com a sessão de quem
 * confirmou: papel, RLS, validação, auditoria e avisos são os de sempre. O
 * assistente não tem permissão própria — não há o que ele faça que a pessoa não
 * faria clicando.
 *
 * Entre a prévia e o "Confirmar" o CRM pode mudar. Mover e mudar card conferem se
 * o valor ainda é o que a prévia mostrou; diferente, param e pedem de novo.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextRequest } from "next/server";

import { DELETE as apagarBloqueio, POST as criarBloqueio } from "@/app/api/v1/agenda/excecoes/route";
import { DELETE as cancelarPostagem } from "@/app/api/v1/agenda-dos-grupos/postagens/[id]/route";
import { POST as programarPostagem } from "@/app/api/v1/agenda-dos-grupos/postagens/route";
import { PATCH as mudarRegra } from "@/app/api/v1/automation-rules/[id]/route";
import { POST as criarRegra } from "@/app/api/v1/automation-rules/route";
import { POST as moverCard } from "@/app/api/v1/leads/[id]/move/route";
import { PATCH as mudarCard } from "@/app/api/v1/leads/[id]/route";
import { DELETE as apagarTarefa } from "@/app/api/v1/tasks/[id]/route";
import { POST as criarTarefa } from "@/app/api/v1/tasks/route";
import type { AcaoPronta, CamposDoCard } from "@/lib/assistente/acoes";
import { COLUNAS_DA_REGRA, retratoDaRegra } from "@/lib/assistente/contexto";
import { audit } from "@/lib/audit";
import { avisarDonosDaInstalacao } from "@/lib/cobranca/emails";
import { midpoint } from "@/lib/kanban/fractional-indexing";

export type Desfazer =
  | { tipo: "ligar_automacao"; regra_id: string; ligar: boolean; retrato: string }
  | { tipo: "mover_card"; lead_id: string; de: string; para: string }
  | { tipo: "mudar_card"; lead_id: string; esperado: CamposDoCard; voltar: CamposDoCard }
  | { tipo: "apagar_tarefa"; id: string; esperado: Record<string, unknown> }
  | { tipo: "cancelar_postagem"; id: string; enquete?: string }
  | { tipo: "reabrir_agenda"; id: string };

export type Resultado = { ok: true; desfazer: Desfazer | null } | { ok: false; erro: string };

interface Quem {
  orgId: string;
  userId: string;
  ehAdmin: boolean;
  requestId: string;
  t: (s: string) => string;
}

type Dados = Record<string, unknown>;

async function chamar(resposta: Promise<Response>, t: Quem["t"]): Promise<{ ok: true; data: Dados } | { ok: false; erro: string }> {
  const r = await resposta;
  const corpo = (await r.json().catch(() => null)) as { data?: Dados; error?: { message?: string } } | null;
  if (r.ok) return { ok: true, data: corpo?.data ?? {} };
  return { ok: false, erro: corpo?.error?.message ?? t("Não consegui agora. Tente de novo em um minuto.") };
}

const pedido = (metodo: string, caminho: string, corpo?: unknown) =>
  new NextRequest(`http://localhost/api/v1/${caminho}`, {
    method: metodo,
    ...(corpo === undefined ? {} : { body: JSON.stringify(corpo), headers: { "Content-Type": "application/json" } }),
  });
const com = <P,>(params: P) => ({ params: Promise.resolve(params) });

interface CardAtual {
  stage_id: string;
  updated_at: string;
  tags: string[] | null;
  owner_user_id: string | null;
  custom_fields: Record<string, unknown> | null;
}

async function lerCard(admin: SupabaseClient, orgId: string, id: string): Promise<CardAtual | null> {
  const { data } = await admin
    .from("crm_leads")
    .select("stage_id, updated_at, tags, owner_user_id, custom_fields")
    .eq("organization_id", orgId)
    .eq("id", id)
    .maybeSingle();
  return data as CardAtual | null;
}

async function mover(admin: SupabaseClient, q: Quem, leadId: string, de: string, para: string) {
  const card = await lerCard(admin, q.orgId, leadId);
  if (!card || card.stage_id !== de) {
    return { ok: false as const, erro: q.t("O card mudou de etapa depois da prévia. Nada foi feito. Peça de novo.") };
  }
  const { data: ultimo } = await admin
    .from("crm_leads")
    .select("position_in_stage")
    .eq("organization_id", q.orgId)
    .eq("stage_id", para)
    .order("position_in_stage", { ascending: false })
    .limit(1)
    .maybeSingle();
  const fim = (ultimo as { position_in_stage: number | string } | null)?.position_in_stage;
  return chamar(
    moverCard(
      pedido("POST", `leads/${leadId}/move`, {
        stage_id: para,
        position_in_stage: midpoint(fim === undefined ? null : Number(fim), null),
        expected_updated_at: card.updated_at,
      }),
      com({ id: leadId }),
    ),
    q.t,
  );
}

/** O jsonb devolve as chaves em outra ordem: compara o conteúdo, não o texto. */
const emOrdem = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(emOrdem)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, emOrdem(x)]))
      : (v ?? null);
const igual = (a: unknown, b: unknown) => JSON.stringify(emOrdem(a)) === JSON.stringify(emOrdem(b));

async function mudar(admin: SupabaseClient, q: Quem, leadId: string, esperado: CamposDoCard, novo: CamposDoCard) {
  const card = await lerCard(admin, q.orgId, leadId);
  const mudou =
    !card ||
    (esperado.tags !== undefined && !igual([...(card.tags ?? [])].sort(), [...esperado.tags].sort())) ||
    (esperado.owner_user_id !== undefined && !igual(card.owner_user_id, esperado.owner_user_id)) ||
    Object.entries(esperado.custom_fields ?? {}).some(([k, v]) => !igual(card.custom_fields?.[k], v));
  if (mudou) return { ok: false as const, erro: q.t("O card mudou depois da prévia. Nada foi feito. Peça de novo.") };
  return chamar(mudarCard(pedido("PATCH", `leads/${leadId}`, novo), com({ id: leadId })), q.t);
}

const ligarRegra = (q: Quem, id: string, ligar: boolean) =>
  chamar(mudarRegra(pedido("PATCH", `automation-rules/${id}`, { is_active: ligar }), com({ id })), q.t);

/** Liga ou desliga só se a regra ainda FAZ o que a prévia mostrou e ainda está no estado contrário. */
async function ligarSeForAMesma(admin: SupabaseClient, q: Quem, id: string, ligar: boolean, retrato: string) {
  const { data } = await admin.from("automation_rules").select(COLUNAS_DA_REGRA).eq("organization_id", q.orgId).eq("id", id).maybeSingle();
  const regra = data as unknown as (Record<string, unknown> & { is_active: boolean }) | null;
  if (!regra) return { ok: false as const, erro: q.t("Essa automação não existe mais.") };
  if (retratoDaRegra(regra) !== retrato) return { ok: false as const, erro: q.t("A automação foi mudada depois da prévia. Nada foi feito. Peça de novo.") };
  if (regra.is_active === ligar) return { ok: false as const, erro: ligar ? q.t("Ela já está ligada.") : q.t("Ela já está desligada.") };
  return ligarRegra(q, id, ligar);
}

const CAMPOS_DA_TAREFA = ["title", "description", "due_date", "assigned_to", "status"] as const;
async function lerTarefa(admin: SupabaseClient, orgId: string, id: string): Promise<Record<string, unknown> | null> {
  const { data } = await admin.from("crm_tasks").select(CAMPOS_DA_TAREFA.join(", ")).eq("organization_id", orgId).eq("id", id).maybeSingle();
  return data as unknown as Record<string, unknown> | null;
}

/** A enquete que o assistente criou e não vai mais ser usada. Só a dele: a da campanha nunca é tocada. */
async function aposentarEnquete(admin: SupabaseClient, orgId: string, codigo: string): Promise<void> {
  // Outro pedido pode ter reaproveitado a mesma enquete: desativada, a postagem dele falharia.
  const { data: outras, error } = await admin
    .from("agenda_grupos_postagens")
    .select("id")
    .eq("organization_id", orgId)
    .eq("enquete_codigo", codigo)
    .in("status", ["agendada", "enviando"])
    .limit(1);
  if (error || (outras ?? []).length > 0) return;
  await admin.from("enquetes_do_grupo").update({ ativa: false }).eq("organization_id", orgId).eq("codigo", codigo).eq("so_postagem", true);
}

export async function executar(admin: SupabaseClient, acao: AcaoPronta, q: Quem): Promise<Resultado> {
  switch (acao.tipo) {
    case "criar_automacao": {
      const criada = await chamar(criarRegra(pedido("POST", "automation-rules", acao.corpo)), q.t);
      if (!criada.ok) return criada;
      const id = String(criada.data.id);
      const ligada = await ligarRegra(q, id, true);
      if (!ligada.ok) return { ok: false, erro: `${q.t("Criei a automação, mas ela ficou desligada:")} ${ligada.erro}` };
      return { ok: true, desfazer: { tipo: "ligar_automacao", regra_id: id, ligar: false, retrato: retratoDaRegra(ligada.data) } };
    }
    case "ligar_automacao": {
      const r = await ligarSeForAMesma(admin, q, acao.regra_id, acao.ligar, acao.retrato);
      return r.ok ? { ok: true, desfazer: { tipo: "ligar_automacao", regra_id: acao.regra_id, ligar: !acao.ligar, retrato: acao.retrato } } : r;
    }
    case "mover_card": {
      const r = await mover(admin, q, acao.lead_id, acao.de.id, acao.para.id);
      return r.ok ? { ok: true, desfazer: { tipo: "mover_card", lead_id: acao.lead_id, de: acao.para.id, para: acao.de.id } } : r;
    }
    case "mudar_card": {
      const r = await mudar(admin, q, acao.lead_id, acao.antes, acao.mudar);
      return r.ok ? { ok: true, desfazer: { tipo: "mudar_card", lead_id: acao.lead_id, esperado: acao.mudar, voltar: acao.antes } } : r;
    }
    case "criar_tarefa": {
      const r = await chamar(criarTarefa(pedido("POST", "tasks", acao.corpo)), q.t);
      if (!r.ok) return r;
      const id = String((r.data.task as { id: string }).id);
      return { ok: true, desfazer: { tipo: "apagar_tarefa", id, esperado: (await lerTarefa(admin, q.orgId, id)) ?? {} } };
    }
    case "postar_no_grupo": {
      if (acao.enquete_nova) {
        if (!q.ehAdmin) return { ok: false, erro: q.t("Só o administrador do escritório cria enquete nova.") };
        // `so_postagem`: voto nesta enquete não chama nem tira ninguém da campanha.
        const { error } = await admin.from("enquetes_do_grupo").insert({
          organization_id: q.orgId,
          codigo: acao.enquete_nova.codigo,
          pergunta: acao.enquete_nova.pergunta,
          opcoes: acao.enquete_nova.opcoes.map((valor) => ({ valor, significado: "", chamar: false })),
          ativa: true,
          so_postagem: true,
        });
        // 23505: um "Confirmar" anterior já a criou e a postagem é que falhou.
        if (error && error.code !== "23505") return { ok: false, erro: q.t("Não consegui guardar a enquete. Nada foi programado.") };
        if (!error) {
          void audit({
            action: "channel.enquetes_salvas",
            actorUserId: q.userId,
            organizationId: q.orgId,
            resourceType: "organization",
            resourceId: q.orgId,
            requestId: q.requestId,
            metadata: { pelo_assistente: true, enquetes: 1 },
          });
        }
      }
      const r = await chamar(programarPostagem(pedido("POST", "agenda-dos-grupos/postagens", acao.corpo)), q.t);
      if (!r.ok) {
        if (acao.enquete_nova) await aposentarEnquete(admin, q.orgId, acao.enquete_nova.codigo);
        return r;
      }
      const primeira = (r.data.postagens as Array<{ id: string }> | undefined)?.[0];
      return { ok: true, desfazer: primeira ? { tipo: "cancelar_postagem", id: primeira.id, ...(acao.enquete_nova ? { enquete: acao.enquete_nova.codigo } : {}) } : null };
    }
    case "fechar_agenda": {
      const r = await chamar(criarBloqueio(pedido("POST", "agenda/excecoes", { ...acao.corpo, is_unavailable: true })), q.t);
      return r.ok ? { ok: true, desfazer: { tipo: "reabrir_agenda", id: String(r.data.id) } } : r;
    }
    case "chamar_o_time":
      // O pedido inteiro fica em Administração › Pedidos; o e-mail só avisa.
      await avisarDonosDaInstalacao(admin, {
        titulo: `Pedido novo de ${acao.escritorio}`,
        corpo: "O escritório pediu algo sob medida pelo assistente do CRM. Abra para ler e responder.",
        botao: { rotulo: "Ver o pedido", caminho: "/admin/pedidos" },
      });
      return { ok: true, desfazer: null };
  }
}

export async function desfazer(admin: SupabaseClient, d: Desfazer, q: Quem): Promise<{ ok: true } | { ok: false; erro: string }> {
  switch (d.tipo) {
    case "ligar_automacao":
      return ligarSeForAMesma(admin, q, d.regra_id, d.ligar, d.retrato);
    case "mover_card":
      return mover(admin, q, d.lead_id, d.de, d.para);
    case "mudar_card":
      return mudar(admin, q, d.lead_id, d.esperado, d.voltar);
    case "apagar_tarefa":
      if (!igual(await lerTarefa(admin, q.orgId, d.id), d.esperado)) {
        return { ok: false, erro: q.t("A tarefa já foi mudada depois de criada. Se quiser mesmo apagar, faça na tela de tarefas.") };
      }
      return chamar(apagarTarefa(pedido("DELETE", `tasks/${d.id}`), com({ id: d.id })), q.t);
    case "cancelar_postagem": {
      const r = await chamar(cancelarPostagem(pedido("DELETE", `agenda-dos-grupos/postagens/${d.id}?serie=1`), com({ id: d.id })), q.t);
      if (r.ok && Number(r.data.canceladas ?? 0) === 0) return { ok: false, erro: q.t("Já foi enviada. O que saiu não volta.") };
      if (r.ok && d.enquete) await aposentarEnquete(admin, q.orgId, d.enquete);
      return r;
    }
    case "reabrir_agenda":
      return chamar(apagarBloqueio(pedido("DELETE", "agenda/excecoes", { id: d.id })), q.t);
  }
}
