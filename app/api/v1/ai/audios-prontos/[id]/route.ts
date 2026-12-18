/**
 * PC-084 — uma fala gravada.
 *
 * GET   /api/v1/ai/audios-prontos/:id — link curto (60 s) para ouvir na tela.
 * PATCH /api/v1/ai/audios-prontos/:id — `{ ativo }`: desativar tira a fala do
 *       turno na hora (a bolha sai só em texto); não apaga o arquivo.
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
import { BUCKET_DOS_AUDIOS, COLUNAS_DO_AUDIO, TABELA_DOS_AUDIOS, type AudioProntoDaTela } from "@/lib/voz/servidor";

export const dynamic = "force-dynamic";

const RECURSO = "ai_audios_prontos";
const idSchema = z.string().uuid();
const patchSchema = z.strictObject({ ativo: z.boolean() });

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("viewer", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);
  const id = idSchema.safeParse((await ctx.params).id);
  if (!id.success) return fail("validation_failed", t("Dados inválidos."), 422, { requestId });

  const admin = createAdminClient();
  const { data, error } = await admin
    .from(TABELA_DOS_AUDIOS)
    .select("storage_path")
    .eq("organization_id", authz.org.orgId)
    .eq("id", id.data)
    .maybeSingle();
  if (error) return fail("internal_error", error.message, 500, { requestId });
  if (!data) return fail("not_found", t("Fala não encontrada."), 404, { requestId });

  const { data: assinado, error: errAss } = await admin.storage
    .from(BUCKET_DOS_AUDIOS)
    .createSignedUrl((data as { storage_path: string }).storage_path, 60);
  if (errAss || !assinado?.signedUrl) return fail("internal_error", errAss?.message ?? "sem_url", 500, { requestId });
  return ok({ url: assinado.signedUrl }, { requestId });
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;

  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);
  if (!ehAdminDaInstalacao(authz.user)) {
    return fail("forbidden", t("Só o administrador da instalação grava as falas do áudio pronto."), 403, { requestId });
  }
  const id = idSchema.safeParse((await ctx.params).id);
  const corpo = patchSchema.safeParse(await req.json().catch(() => null));
  if (!id.success || !corpo.success) return fail("validation_failed", t("Dados inválidos."), 422, { requestId });

  const { data, error } = await createAdminClient()
    .from(TABELA_DOS_AUDIOS)
    .update({ ativo: corpo.data.ativo })
    .eq("organization_id", authz.org.orgId)
    .eq("id", id.data)
    .select(COLUNAS_DO_AUDIO)
    .maybeSingle();
  if (error) return fail("internal_error", error.message, 500, { requestId });
  if (!data) return fail("not_found", t("Fala não encontrada."), 404, { requestId });

  void audit({
    action: "ai.audio_pronto_alterado",
    actorUserId: authz.user.id,
    organizationId: authz.org.orgId,
    resourceType: RECURSO,
    resourceId: (data as unknown as AudioProntoDaTela).id,
    requestId,
    metadata: { ativo: corpo.data.ativo },
  });
  return ok(data as unknown as AudioProntoDaTela, { requestId });
}
