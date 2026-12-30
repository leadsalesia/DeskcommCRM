/**
 * GET /api/v1/channels/atendimento-externo/abordagem-de-grupo — a configuração da
 *     abordagem de quem entra nos grupos, as conexões oficiais da organização,
 *     os grupos que os números de QR dela enxergam agora e quantas pessoas estão
 *     em cada estado.
 * PUT /api/v1/channels/atendimento-externo/abordagem-de-grupo — grava a configuração.
 *
 * PC-076. A tela vive no canal de atendimento externo (Conexões), ao lado das
 * enquetes; só admin, como o resto da conexão. Desligada por padrão: sem a chave,
 * o aviso de entrada no grupo só fica no arquivo de webhooks. Nada de telefone
 * aqui: só a configuração e contagens.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { pedirRecuperacao } from "@/lib/channels/abordagem-de-grupo/pedido-de-releitura";
import { configSchema, ESTADOS, lerConfig } from "@/lib/channels/abordagem-de-grupo/regras";
import { numeroPostaNaAgenda } from "@/lib/channels/agenda-dos-grupos/regras";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { capabilitiesOf, CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO } from "@/lib/channels/capabilities";
import { normalizePhoneBR } from "@/lib/channels/phone-variants";
import type { ChannelProvider } from "@/lib/channels/types";
import { criarDepsDeGrupos, listarGruposDoNumero } from "@/lib/grupos/servico";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RECURSO = "abordagem_grupo_config";

/**
 * `reler_votos` é a pergunta de quem LIGA a leitura das enquetes sem cadastro:
 * chamar também quem votou nos últimos dias? `false` = só votos daqui para a
 * frente, e a hora fica gravada (`votos_valem_desde`). Campo ausente mantém o corte
 * que já existe: desligar e religar não pode chamar quem a equipe já chamou.
 */
const corpoSchema = configSchema.extend({ reler_votos: z.boolean().optional() });

interface GrupoVisto {
  chat_id: string;
  nome: string | null;
  numero: string | null;
}

export async function GET(): Promise<NextResponse> {
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;
  const org = authz.org.orgId;
  const admin = createAdminClient();
  try {
    const [{ data: linha, error: erroConfig }, { data: sessoes, error: erroSessoes }] = await Promise.all([
      admin.from("abordagem_grupo_config").select("*").eq("organization_id", org).maybeSingle(),
      admin
        .from("channel_sessions")
        .select("id, provider, display_name, status")
        .eq("organization_id", org)
        .is("archived_at", null),
    ]);
    if (erroConfig || erroSessoes) throw new Error("leitura");
    const todas = (sessoes ?? []) as Array<{ id: string; provider: string; display_name: string | null; status: string | null }>;

    // Os grupos que cada número de QR conectado enxerga AGORA. Número fora do ar
    // não derruba a tela: só não traz os grupos dele.
    const deps = criarDepsDeGrupos(admin);
    const grupos = new Map<string, GrupoVisto>();
    // Os números que enxergam grupos (pergunta de CAPACIDADE, não de provider).
    const numerosDeQr = todas.filter((s) => {
      try {
        return capabilitiesOf(s.provider as ChannelProvider).groups !== "none";
      } catch {
        return false;
      }
    });
    await Promise.all(
      numerosDeQr
        .filter((s) => s.status === "WORKING")
        .map(async (s) => {
          try {
            const lista = await listarGruposDoNumero(deps, { organizationId: org, channelSessionId: s.id });
            for (const g of lista) {
              if (!g.presente || grupos.has(g.chatId)) continue;
              grupos.set(g.chatId, { chat_id: g.chatId, nome: g.subject, numero: s.display_name });
            }
          } catch {
            /* número fora do ar: segue sem os grupos dele */
          }
        }),
    );

    const contagens: Record<string, number> = {};
    await Promise.all(
      ESTADOS.map(async (estado) => {
        const { count } = await admin
          .from("abordagens_de_grupo")
          .select("id", { count: "exact", head: true })
          .eq("organization_id", org)
          .eq("estado", estado);
        contagens[estado] = count ?? 0;
      }),
    );

    return ok(
      {
        config: lerConfig(linha),
        // A empresa já escolheu, um dia, valer só dali para a frente (a tela lembra ao religar).
        so_votos_novos: !!(linha as { votos_valem_desde?: string | null } | null)?.votos_valem_desde,
        conexoes_oficiais: todas
          .filter((s) => s.provider === CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO)
          .map((s) => ({ id: s.id, nome: s.display_name })),
        numeros_de_qr: numerosDeQr.map((s) => ({ id: s.id, nome: s.display_name, status: s.status })),
        // Para o modo "número próprio": todo número da organização fora do atendimento externo.
        numeros_proprios: todas
          .filter((s) => s.provider !== CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO)
          .map((s) => ({ id: s.id, nome: s.display_name, status: s.status, por_qr: numeroPostaNaAgenda(s.provider) })),
        grupos_vistos: [...grupos.values()],
        contagens,
      },
      { requestId },
    );
  } catch {
    return fail("internal_error", "Não foi possível ler a abordagem de grupo.", 500, { requestId });
  }
}

export async function PUT(req: NextRequest): Promise<NextResponse> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;

  const corpo = corpoSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_failed", "Configuração inválida.", 400, { requestId, details: corpo.error.flatten() });
  }
  const c = corpo.data;
  // Número da equipe sem o DDI (31…) viraria outro país no hash e a pessoa
  // receberia o modelo: normaliza como o resto do CRM (BR com o nono dígito).
  const ignorados: string[] = [];
  for (const n of c.numeros_ignorados) {
    const normal = normalizePhoneBR(n.length <= 11 ? n : `+${n}`);
    if (!normal) return fail("validation_failed", "Há um número ignorado que não é um telefone válido.", 400, { requestId });
    ignorados.push(normal.replace(/\D/g, ""));
  }
  if (c.janela_fim <= c.janela_inicio) {
    return fail("validation_failed", "O fim do horário precisa ser depois do início.", 400, { requestId });
  }
  const org = authz.org.orgId;
  const admin = createAdminClient();

  // O modo de chamar (PC-092). Campo ausente = o que já está gravado (a tela
  // antiga não manda estes campos, e salvar por ela não pode apagar o modo).
  const { data: gravada } = await admin.from("abordagem_grupo_config").select("*").eq("organization_id", org).maybeSingle();
  const atual = lerConfig(gravada);
  const modo = c.modo ?? atual.modo;
  const canalProprioId = c.canal_proprio_id !== undefined ? c.canal_proprio_id : atual.canal_proprio_id;
  const mensagens = c.mensagens_canal_proprio ?? atual.mensagens_canal_proprio;
  const limiteDiario = c.limite_diario ?? atual.limite_diario;
  const chamaSemCadastro = c.chama_sem_cadastro ?? atual.chama_sem_cadastro;
  const rechamaAposDias = c.rechama_apos_dias !== undefined ? c.rechama_apos_dias : atual.rechama_apos_dias;
  const dialogosRechamada = c.dialogos_rechamada ?? atual.dialogos_rechamada;
  const mensagensRechamada = c.mensagens_rechamada ?? atual.mensagens_rechamada;
  const intervaloRechamada = c.intervalo_rechamada_h !== undefined ? c.intervalo_rechamada_h : atual.intervalo_rechamada_h;

  // PC-124: ligou a leitura das enquetes sem cadastro (ou a abordagem inteira com
  // ela já marcada). Quem votou nos últimos dias entra, a não ser que a empresa
  // tenha dito que só valem os votos daqui para a frente.
  const passouAValer = c.ligada && chamaSemCadastro && !(atual.ligada && atual.chama_sem_cadastro);
  const soDaquiParaAFrente = passouAValer && c.reler_votos === false;

  if (c.ligada && c.grupos.length === 0) {
    return fail("validation_failed", "Para ligar, escolha ao menos um grupo.", 400, { requestId });
  }
  if (c.ligada && modo === "conexao_externa" && (!c.conexao_oficial_id || c.dialogos.length === 0)) {
    return fail("validation_failed", "Para ligar, escolha a conexão oficial e ao menos um diálogo.", 400, { requestId });
  }
  if (c.ligada && modo === "canal_proprio" && (!canalProprioId || mensagens.length === 0)) {
    return fail("validation_failed", "Para ligar, escolha o número próprio e ao menos uma mensagem.", 400, { requestId });
  }

  // Chamar de novo sem a sequência própria repetiria a primeira: não existe.
  const passosDeNovo = modo === "canal_proprio" ? mensagensRechamada.length : dialogosRechamada.length;
  if (rechamaAposDias !== null && passosDeNovo === 0) {
    return fail("validation_failed", "Para chamar de novo quem votar outra vez, escolha ao menos uma mensagem da segunda chamada.", 400, { requestId });
  }

  // O número próprio: desta organização, não arquivado, e fora do atendimento
  // externo. Número de QR manda texto; número oficial, só modelo aprovado.
  if (canalProprioId && modo === "canal_proprio") {
    const { data: canal } = await admin
      .from("channel_sessions")
      .select("id, provider, archived_at")
      .eq("organization_id", org)
      .eq("id", canalProprioId)
      .maybeSingle();
    if (!canal || canal.archived_at || canal.provider === CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO) {
      return fail("validation_failed", "Número próprio não encontrado nesta empresa.", 400, { requestId });
    }
    const porQr = numeroPostaNaAgenda(canal.provider as string);
    if ([...mensagens, ...mensagensRechamada].some((m) => ("texto" in m) !== porQr)) {
      return fail(
        "validation_failed",
        porQr ? "Pelo número de QR, as mensagens são texto." : "Pelo número oficial, as mensagens são modelos aprovados.",
        400,
        { requestId },
      );
    }
  }

  // A conexão oficial precisa ser desta organização e do canal de atendimento externo.
  if (c.conexao_oficial_id) {
    const { data: conexao } = await admin
      .from("channel_sessions")
      .select("id")
      .eq("organization_id", org)
      .eq("id", c.conexao_oficial_id)
      .eq("provider", CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO)
      .maybeSingle();
    if (!conexao) return fail("validation_failed", "Conexão oficial não encontrada nesta empresa.", 400, { requestId });
  }

  const unicos = <T,>(xs: T[]) => [...new Set(xs)];
  const { error } = await admin.from("abordagem_grupo_config").upsert(
    {
      organization_id: org,
      ligada: c.ligada,
      conexao_oficial_id: c.conexao_oficial_id,
      dialogos: c.dialogos,
      // Só roteiro de grupo que está na lista; o resto é descartado.
      dialogo_por_grupo: Object.fromEntries(Object.entries(c.dialogo_por_grupo).filter(([g]) => c.grupos.includes(g))),
      grupos: unicos(c.grupos),
      janela_inicio: c.janela_inicio,
      janela_fim: c.janela_fim,
      dias: unicos(c.dias).sort((a, b) => a - b),
      intervalo_envios_s: c.intervalo_envios_s,
      intervalo_toques_h: c.intervalo_toques_h,
      numeros_ignorados: unicos(ignorados),
      modo,
      canal_proprio_id: canalProprioId,
      mensagens_canal_proprio: mensagens,
      limite_diario: limiteDiario,
      chama_sem_cadastro: chamaSemCadastro,
      rechama_apos_dias: rechamaAposDias,
      dialogos_rechamada: dialogosRechamada,
      mensagens_rechamada: mensagensRechamada,
      intervalo_rechamada_h: intervaloRechamada,
      ...(soDaquiParaAFrente
        ? {
            votos_valem_desde: new Date().toISOString(),
            // Um pedido de releitura que sobrou de antes de desligar não vale mais.
            recuperar_votos_desde: null,
            recuperar_votos_falha_desde: null,
            recuperar_votos_tentativas: 0,
          }
        : {}),
      ...(passouAValer && c.reler_votos === true ? { votos_valem_desde: null } : {}),
    },
    { onConflict: "organization_id" },
  );
  if (error) return fail("internal_error", "Não foi possível salvar a abordagem de grupo.", 500, { requestId });

  const relerVotos = passouAValer && !soDaquiParaAFrente ? await pedirRecuperacao(admin, org, new Date()) : false;

  // Desligou: ninguém da fila recebe mais nada, e o número de quem estava nela
  // não fica guardado esperando a chave voltar (o cron faria o mesmo na rodada
  // seguinte; aqui é na hora).
  let descartadas = 0;
  if (!c.ligada) {
    const { data, error: erroFila } = await admin
      .from("abordagens_de_grupo")
      .update({ estado: "descartada", motivo: "sem_configuracao", telefone: null, proximo_toque_em: null })
      .eq("organization_id", org)
      .in("estado", ["pendente", "em_sequencia"])
      .select("id");
    if (erroFila) return fail("internal_error", "Salvou, mas não consegui esvaziar a fila.", 500, { requestId });
    descartadas = data?.length ?? 0;
  }

  void audit({
    action: "channel.abordagem_de_grupo_salva",
    actorUserId: authz.user.id,
    organizationId: org,
    resourceType: "organization",
    resourceId: authz.org.orgId,
    requestId,
    // Só a forma: nenhum número ignorado vai para a trilha.
    metadata: {
      ligada: c.ligada,
      dialogos: c.dialogos.length,
      roteiros_por_grupo: Object.keys(c.dialogo_por_grupo).filter((g) => c.grupos.includes(g)).length,
      grupos: unicos(c.grupos).length,
      janela: `${c.janela_inicio}-${c.janela_fim}`,
      dias: unicos(c.dias).sort((a, b) => a - b).join(","),
      intervalo_envios_s: c.intervalo_envios_s,
      intervalo_toques_h: c.intervalo_toques_h,
      numeros_ignorados: unicos(ignorados).length,
      modo,
      mensagens_canal_proprio: mensagens.length,
      limite_diario: limiteDiario,
      chama_sem_cadastro: chamaSemCadastro,
      rechama_apos_dias: rechamaAposDias,
      passos_da_segunda_chamada: passosDeNovo,
      intervalo_rechamada_h: intervaloRechamada,
      reler_votos: relerVotos,
      fila_descartada: descartadas,
    },
  });
  return ok({ salvo: true }, { requestId });
}
