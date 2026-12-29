import { randomUUID } from "node:crypto";

import { fail, ok } from "@/lib/api/wrappers";
import { loadAuthUser } from "@/lib/auth/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/auth/uso — a tela avisa que a pessoa está usando (`?ativo=1`) ou
 * só confere se a sessão ainda vale. Quem carimba e quem encerra é o `proxy.ts`
 * (`lib/auth/uso-da-sessao.ts`); aqui só chega sessão viva.
 */
export async function GET() {
  const requestId = randomUUID();
  const headers = { "cache-control": "no-store" };
  if (!(await loadAuthUser())) {
    return fail("unauthenticated", "Auth required.", 401, { requestId, headers });
  }
  return ok({ viva: true }, { requestId, headers });
}
