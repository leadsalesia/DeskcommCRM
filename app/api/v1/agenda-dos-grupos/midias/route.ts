/**
 * POST /api/v1/agenda-dos-grupos/midias — sobe o arquivo de uma postagem da
 * agenda dos grupos (PC-092): áudio, imagem, vídeo, PDF ou outro documento.
 *
 * Aceita multipart (`file`, a tela) ou JSON (`{ base64, mime, nome }` ou
 * `{ url, nome? }`, o conector da agência). Guarda na pasta da organização do
 * bucket privado e devolve o CAMINHO (`midia_path`), o mime e o tipo de
 * postagem que ele vira; o link é assinado só na hora do envio.
 *
 * Gerente ou administrador; a organização vem da sessão. Ver
 * `lib/channels/agenda-dos-grupos/midia.ts` (teto de 64 MB, guarda de SSRF na URL).
 */
import { randomUUID } from "node:crypto";

import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { baixarUrl, ErroDaMidia, guardarMidia } from "@/lib/channels/agenda-dos-grupos/midia";
import { TAMANHO_MAX_MIDIA } from "@/lib/channels/agenda-dos-grupos/regras";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RECURSO = "agenda_grupos_postagens";

const jsonSchema = z.union([
  z.strictObject({
    base64: z.string().min(4).max(Math.ceil((TAMANHO_MAX_MIDIA * 4) / 3) + 16),
    mime: z.string().trim().min(3).max(100),
    nome: z.string().trim().min(1).max(200).optional(),
  }),
  z.strictObject({
    url: z.string().url().max(2000),
    nome: z.string().trim().min(1).max(200).optional(),
  }),
]);

export async function POST(req: NextRequest): Promise<NextResponse> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: RECURSO });
  if (!authz.ok) return authz.response;
  const org = authz.org.orgId;

  try {
    let arquivo: { bytes: Uint8Array; mime: string; nome?: string | null };
    let origem: "arquivo" | "base64" | "url";
    if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
      const form = await req.formData().catch(() => null);
      const file = form?.get("file");
      if (!(file instanceof File)) return fail("validation_failed", "Campo 'file' (multipart) obrigatório.", 422, { requestId });
      if (file.size > TAMANHO_MAX_MIDIA) return fail("payload_too_large", "O arquivo passa de 64 MB.", 413, { requestId });
      arquivo = { bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type, nome: file.name };
      origem = "arquivo";
    } else {
      const corpo = jsonSchema.safeParse(await req.json().catch(() => null));
      if (!corpo.success) return fail("validation_failed", "Mande `file`, ou `{ base64, mime }`, ou `{ url }`.", 400, { requestId });
      if ("base64" in corpo.data) {
        arquivo = { bytes: new Uint8Array(Buffer.from(corpo.data.base64, "base64")), mime: corpo.data.mime, nome: corpo.data.nome };
        origem = "base64";
      } else {
        const baixado = await baixarUrl(corpo.data.url);
        const nomeDaUrl = decodeURIComponent(new URL(corpo.data.url).pathname.split("/").pop() ?? "").slice(0, 200);
        arquivo = { ...baixado, nome: corpo.data.nome ?? (nomeDaUrl || null) };
        origem = "url";
      }
    }

    const guardada = await guardarMidia(createAdminClient(), org, arquivo);
    void audit({
      action: "grupo.agenda_midia_guardada",
      actorUserId: authz.user.id,
      organizationId: org,
      resourceType: RECURSO,
      resourceId: null,
      requestId,
      // Só a forma: caminho, tipo e tamanho; nunca o conteúdo nem a URL de origem.
      metadata: { path: guardada.midia_path, tipo: guardada.tipo, bytes: guardada.bytes, origem },
    });
    return ok(guardada, { requestId, status: 201 });
  } catch (err) {
    if (err instanceof ErroDaMidia) return fail("validation_failed", err.message, err.status, { requestId });
    return fail("internal_error", "Não foi possível guardar o arquivo.", 500, { requestId });
  }
}
