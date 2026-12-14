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

import { configSchema, ESTADOS, lerConfig } from "@/lib/abordagem-de-grupo/regras";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO } from "@/lib/channels/capabilities";
import { criarDepsDeGrupos, listarGruposDoNumero } from "@/lib/grupos/servico";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RECURSO = "abordagem_grupo_config";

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
    const numerosDeQr = todas.filter((s) => s.provider === "waha");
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
        conexoes_oficiais: todas
          .filter((s) => s.provider === CHANNEL_PROVIDER_ATENDIMENTO_EXTERNO)
          .map((s) => ({ id: s.id, nome: s.display_name })),
        numeros_de_qr: numerosDeQr.map((s) => ({ id: s.id, nome: s.display_name, status: s.status })),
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

  const corpo = configSchema.safeParse(await req.json().catch(() => null));
  if (!corpo.success) {
    return fail("validation_failed", "Configuração inválida.", 400, { requestId, details: corpo.error.flatten() });
  }
  const c = corpo.data;
  if (c.janela_fim <= c.janela_inicio) {
    return fail("validation_failed", "O fim do horário precisa ser depois do início.", 400, { requestId });
  }
  if (c.ligada && (!c.conexao_oficial_id || c.dialogos.length === 0 || c.grupos.length === 0)) {
    return fail(
      "validation_failed",
      "Para ligar, escolha a conexão oficial, ao menos um diálogo e ao menos um grupo.",
      400,
      { requestId },
    );
  }

  const org = authz.org.orgId;
  const admin = createAdminClient();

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
      grupos: unicos(c.grupos),
      janela_inicio: c.janela_inicio,
      janela_fim: c.janela_fim,
      dias: unicos(c.dias).sort((a, b) => a - b),
      intervalo_envios_s: c.intervalo_envios_s,
      intervalo_toques_h: c.intervalo_toques_h,
      numeros_ignorados: unicos(c.numeros_ignorados),
    },
    { onConflict: "organization_id" },
  );
  if (error) return fail("internal_error", "Não foi possível salvar a abordagem de grupo.", 500, { requestId });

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
      grupos: unicos(c.grupos).length,
      janela: `${c.janela_inicio}-${c.janela_fim}`,
      dias: unicos(c.dias).sort((a, b) => a - b).join(","),
      intervalo_envios_s: c.intervalo_envios_s,
      intervalo_toques_h: c.intervalo_toques_h,
      numeros_ignorados: unicos(c.numeros_ignorados).length,
    },
  });
  return ok({ salvo: true }, { requestId });
}
