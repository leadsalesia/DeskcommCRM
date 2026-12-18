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
import { MAX_CARACTERES_DA_FALA } from "@/lib/voz/frase";
import { COLUNAS_DO_AUDIO, TABELA_DOS_AUDIOS, gravarFala, type AudioProntoDaTela } from "@/lib/voz/servidor";

export const dynamic = "force-dynamic";
// Até 25 gravações em sequência: dá tempo à ElevenLabs e ao ffmpeg.
export const maxDuration = 300;

const RECURSO = "ai_audios_prontos";
const MAX_POR_VEZ = 25;

const pedidoSchema = z.strictObject({
  textos: z.array(z.string().trim().min(1).max(MAX_CARACTERES_DA_FALA)).min(1).max(MAX_POR_VEZ),
  substituir: z.boolean().optional(),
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
  const gravados: AudioProntoDaTela[] = [];
  let novos = 0;
  let caracteres = 0;
  const falhas: Array<{ texto: string; motivo: string }> = [];

  for (const texto of parsed.data.textos) {
    try {
      const r = await gravarFala(admin, org.orgId, user.id, texto, { substituir: parsed.data.substituir });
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
      metadata: { novos, caracteres, falhas: falhas.length, substituir: parsed.data.substituir === true },
    });
  }

  return ok({ gravados, novos, caracteres, falhas }, { requestId, status: novos > 0 ? 201 : 200 });
}
