/**
 * PC-084 — as falas gravadas do áudio pronto.
 *
 * GET  /api/v1/ai/audios-prontos — a lista, para a tela.
 * POST /api/v1/ai/audios-prontos — grava até 25 frases de uma vez na
 *      ElevenLabs (cada frase igual a uma já gravada volta sem gastar crédito,
 *      a menos que `substituir` peça outra gravação, ex.: trocou a voz).
 *
 * Só o administrador da instalação grava: o que for gravado vira a voz da IA
 * para o cliente. Tudo com a organização da sessão, nunca a do corpo.
 */
import { randomUUID } from "node:crypto";

import type { NextRequest } from "next/server";
import { z } from "zod";

import { ehAdminDaInstalacao } from "@/lib/ai/ajustes-pela-conversa/permissao";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { traduzir } from "@/lib/i18n/dicionario";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";
import { ErroDaElevenLabs } from "@/lib/voz/elevenlabs";
import { tokensDaGravacao } from "@/lib/voz/cobranca";
import { hashDaFrase, MAX_CARACTERES_DA_FALA } from "@/lib/voz/frase";
import { lerTokensDoCiclo } from "@/lib/cobranca/credito-ia";
import {
  COLUNAS_DO_AUDIO,
  TABELA_DOS_AUDIOS,
  frasesQueGastam,
  gravarFala,
  type AudioProntoDaTela,
} from "@/lib/voz/servidor";

export const dynamic = "force-dynamic";
// Até 25 gravações em sequência: dá tempo à ElevenLabs e ao ffmpeg.
export const maxDuration = 300;

const RECURSO = "ai_audios_prontos";
const MAX_POR_VEZ = 25;

const pedidoSchema = z.strictObject({
  textos: z.array(z.string().trim().min(1).max(MAX_CARACTERES_DA_FALA)).min(1).max(MAX_POR_VEZ),
  substituir: z.boolean().optional(),
  // Só a conta (quantas frases novas, caracteres e tokens), sem gravar nada.
  estimar: z.boolean().optional(),
});

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("viewer", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;

  const { data, error } = await createAdminClient()
    .from(TABELA_DOS_AUDIOS)
    .select(COLUNAS_DO_AUDIO)
    .eq("organization_id", authz.org.orgId)
    .order("created_at", { ascending: true });
  if (error) return fail("internal_error", error.message, 500, { requestId });
  return ok((data ?? []) as unknown as AudioProntoDaTela[], { requestId });
}

export async function POST(req: NextRequest): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;

  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;
  const t = (texto: string) => traduzir(texto, user.idioma);
  if (!ehAdminDaInstalacao(user)) {
    return fail("forbidden", t("Só o administrador da instalação grava as falas do áudio pronto."), 403, { requestId });
  }

  const parsed = pedidoSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, {
      requestId,
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
    });
  }

  const admin = createAdminClient();
  const substituir = parsed.data.substituir === true;

  // A gravação desconta da franquia de tokens (`lib/voz/cobranca.ts`). Plano em
  // tokens sem saldo para TODAS as frases novas: não grava nenhuma (nada no fiado).
  let conta: Awaited<ReturnType<typeof frasesQueGastam>>;
  let restantes: number | null;
  try {
    conta = await frasesQueGastam(admin, org.orgId, parsed.data.textos, substituir);
    const ciclo = await lerTokensDoCiclo(admin, org.orgId);
    // Plano que não para no limite (9067) grava sem saldo: o que passar é excedente.
    restantes = ciclo?.para_no_limite ? ciclo.restantes : null;
  } catch (e) {
    return fail("internal_error", e instanceof Error ? e.message : "erro", 500, { requestId });
  }
  if (parsed.data.estimar) {
    return ok(
      { frases_novas: conta.textos.length, caracteres: conta.caracteres, tokens: conta.tokens, tokens_restantes: restantes },
      { requestId },
    );
  }
  if (restantes !== null && conta.tokens > restantes) {
    return fail("validation_failed", t("A franquia de IA não tem tokens suficientes para gravar estas frases. Faça uma recarga."), 422, {
      requestId,
      details: { tokens_necessarios: conta.tokens, tokens_restantes: restantes },
    });
  }

  const gravados: AudioProntoDaTela[] = [];
  let novos = 0;
  let caracteres = 0;
  const falhas: Array<{ texto: string; motivo: string }> = [];

  // Frase repetida no mesmo pedido grava (e cobra) uma vez só.
  const porHash = new Map<string, string>();
  for (const texto of parsed.data.textos) if (!porHash.has(hashDaFrase(texto))) porHash.set(hashDaFrase(texto), texto);

  for (const texto of porHash.values()) {
    try {
      const r = await gravarFala(admin, org.orgId, user.id, texto, { substituir });
      if (!r.ok) {
        return fail(
          "validation_failed",
          r.motivo === "sem_chave"
            ? t("Cadastre a chave da ElevenLabs antes de gravar.")
            : t("Escolha a voz antes de gravar."),
          422,
          { requestId },
        );
      }
      gravados.push(r.audio);
      if (!r.jaExistia) {
        novos += 1;
        caracteres += r.audio.caracteres;
      }
    } catch (e) {
      const motivo =
        e instanceof ErroDaElevenLabs
          ? e.codigo === "sem_credito"
            ? t("A conta da ElevenLabs está sem crédito.")
            : e.codigo === "chave_recusada"
              ? t("A ElevenLabs recusou esta chave.")
              : t("A ElevenLabs não gravou esta frase.")
          : t("Não consegui guardar esta frase.");
      falhas.push({ texto, motivo });
      // Sem crédito ou chave recusada: as próximas falhariam igual.
      if (e instanceof ErroDaElevenLabs && (e.codigo === "sem_credito" || e.codigo === "chave_recusada")) break;
    }
  }

  if (novos > 0) {
    void audit({
      action: "ai.audio_pronto_gravado",
      actorUserId: user.id,
      organizationId: org.orgId,
      resourceType: RECURSO,
      resourceId: org.orgId,
      requestId,
      // Sem o texto das falas: quantas, quantos caracteres (o que a ElevenLabs cobra) e falhas.
      metadata: { novos, caracteres, tokens: tokensDaGravacao(caracteres), falhas: falhas.length, substituir },
    });
  }

  return ok(
    { gravados, novos, caracteres, tokens: tokensDaGravacao(caracteres), falhas },
    { requestId, status: novos > 0 ? 201 : 200 },
  );
}
