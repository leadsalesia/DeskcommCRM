/**
 * GET   /api/v1/settings/audio-pronto — a chave "Áudio pronto da IA" e a conta da ElevenLabs (PC-084).
 * PATCH /api/v1/settings/audio-pronto — grava (só o administrador da instalação).
 *
 * A chave mora em `organizations.settings.audio_pronto` e nasce DESLIGADA
 * (ausente = desligada = a IA manda só texto, como antes). A conta da
 * ElevenLabs mora em `ai_voz_da_organizacao`, com a chave cifrada; a tela nunca
 * recebe a chave de volta, só os 4 últimos caracteres.
 *
 * Quem grava é o administrador da INSTALAÇÃO: a chave decide o que sai na
 * conversa com o cliente, como os padrões de resposta (PC-073).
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
import { aberturaSchema, configAudioPronto } from "@/lib/voz/config";
import { conferirChave, ErroDaElevenLabs } from "@/lib/voz/elevenlabs";
import { gravarVoz, lerVozDaTela } from "@/lib/voz/servidor";

export const dynamic = "force-dynamic";

const RECURSO = "ai_audio_pronto_settings";

const pedidoSchema = z.strictObject({
  ligado: z.boolean().optional(),
  chave: z.string().trim().min(10).max(200).optional(),
  voice_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable().optional(),
  voice_nome: z.string().trim().max(120).nullable().optional(),
  model_id: z.string().regex(/^[a-z0-9_]{1,64}$/).optional(),
  // PC-089: os ajustes da voz (0 a 1; nulo volta ao padrão da voz), o efeito de
  // celular e o áudio sem nome quando o nome do lead não está gravado.
  estabilidade: z.number().min(0).max(1).nullable().optional(),
  similaridade: z.number().min(0).max(1).nullable().optional(),
  estilo: z.number().min(0).max(1).nullable().optional(),
  idioma: z.string().regex(/^[a-z]{2}$/).nullable().optional(),
  efeito_celular: z.boolean().optional(),
  sem_nome: z.boolean().optional(),
  // PC-090: a nota de voz no lugar do texto (o texto fica só no CRM).
  so_audio: z.boolean().optional(),
  // PC-091: a abertura garantida no primeiro contato (as 3 frases e a chave).
  abertura: aberturaSchema.optional(),
});

async function lerSettings(orgId: string): Promise<{ ok: true; settings: Record<string, unknown> } | { ok: false; mensagem: string }> {
  const { data, error } = await createAdminClient().from("organizations").select("settings").eq("id", orgId).maybeSingle();
  if (error) return { ok: false, mensagem: error.message };
  return { ok: true, settings: ((data as { settings?: Record<string, unknown> | null } | null)?.settings ?? {}) };
}

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("viewer", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;

  const lido = await lerSettings(authz.org.orgId);
  if (!lido.ok) return fail("internal_error", lido.mensagem, 500, { requestId });
  try {
    const voz = await lerVozDaTela(createAdminClient(), authz.org.orgId);
    return ok(
      { ...configAudioPronto(lido.settings), voz, pode_configurar: ehAdminDaInstalacao(authz.user) },
      { requestId },
    );
  } catch (e) {
    return fail("internal_error", e instanceof Error ? e.message : "erro", 500, { requestId });
  }
}

export async function PATCH(req: NextRequest): Promise<Response> {
  const negado = await requireSupportWrite();
  if (negado) return negado;

  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: RECURSO, allowPlatformAdmin: true });
  if (!authz.ok) return authz.response;
  const t = (texto: string) => traduzir(texto, authz.user.idioma);
  if (!ehAdminDaInstalacao(authz.user)) {
    return fail("forbidden", t("Só o administrador da instalação configura o áudio pronto."), 403, { requestId });
  }

  const parsed = pedidoSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return fail("validation_failed", t("Dados inválidos."), 422, {
      requestId,
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
    });
  }
  const p = parsed.data;
  const orgId = authz.org.orgId;
  const admin = createAdminClient();

  if (p.chave !== undefined) {
    try {
      await conferirChave(p.chave);
    } catch (e) {
      if (e instanceof ErroDaElevenLabs && e.codigo === "chave_recusada") {
        return fail("validation_failed", t("A ElevenLabs recusou esta chave."), 422, { requestId });
      }
      return fail("upstream_unavailable", t("Não consegui falar com a ElevenLabs agora. Tente de novo em instantes."), 502, {
        requestId,
      });
    }
  }

  try {
    const mudanca = {
      chave: p.chave,
      voice_id: p.voice_id,
      voice_nome: p.voice_nome,
      model_id: p.model_id,
      estabilidade: p.estabilidade,
      similaridade: p.similaridade,
      estilo: p.estilo,
      idioma: p.idioma,
      efeito_celular: p.efeito_celular,
    };
    if (Object.values(mudanca).some((v) => v !== undefined)) {
      await gravarVoz(admin, orgId, authz.user.id, mudanca);
    }
  } catch (e) {
    return fail("internal_error", e instanceof Error ? e.message : "erro", 500, { requestId });
  }

  const lido = await lerSettings(orgId);
  if (!lido.ok) return fail("internal_error", lido.mensagem, 500, { requestId });
  const antes = configAudioPronto(lido.settings);
  // Parte do que já estava gravado: gravar um campo nunca apaga o outro.
  const depois = {
    ...antes,
    ligado: p.ligado ?? antes.ligado,
    sem_nome: p.sem_nome ?? antes.sem_nome === true,
    so_audio: p.so_audio ?? antes.so_audio === true,
    ...(p.abertura !== undefined ? { abertura: p.abertura } : {}),
  };
  if (
    depois.ligado !== antes.ligado ||
    depois.sem_nome !== (antes.sem_nome === true) ||
    depois.so_audio !== (antes.so_audio === true) ||
    JSON.stringify(depois.abertura ?? null) !== JSON.stringify(antes.abertura ?? null)
  ) {
    // Cliente admin: a RLS de `organizations` só deixa platform admin escrever.
    const { error } = await admin
      .from("organizations")
      .update({ settings: { ...lido.settings, audio_pronto: depois } })
      .eq("id", orgId);
    if (error) return fail("internal_error", error.message, 500, { requestId });
  }

  void audit({
    action: "settings.audio_pronto_atualizado",
    actorUserId: authz.user.id,
    organizationId: orgId,
    resourceType: "organization",
    resourceId: orgId,
    requestId,
    // Nunca a chave: só o que mudou.
    metadata: {
      ligado_de: antes.ligado,
      ligado_para: depois.ligado,
      sem_nome_para: depois.sem_nome,
      so_audio_para: depois.so_audio,
      // Só a chave da abertura; as frases ficam no settings, não no log.
      abertura_ligada_para: depois.abertura?.ligada ?? false,
      trocou_chave: p.chave !== undefined,
      voice_id: p.voice_id ?? null,
      model_id: p.model_id ?? null,
      estabilidade: p.estabilidade,
      similaridade: p.similaridade,
      estilo: p.estilo,
      idioma: p.idioma,
      efeito_celular: p.efeito_celular,
    },
  });

  const voz = await lerVozDaTela(admin, orgId);
  return ok({ ...depois, voz, pode_configurar: true }, { requestId });
}
