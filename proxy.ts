import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { cookieSecure } from "@/lib/supabase/cookie-secure";
import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";
import { fetchDoServidor } from "@/lib/supabase/fetch-do-servidor";
import { urlDoSupabaseNoServidor } from "@/lib/supabase/url-do-servidor";
import { isPublicPath } from "@/lib/auth/public-paths";
import {
  avaliarUso,
  COOKIE_DE_USO,
  dadosDoToken,
  deveOSegundoFator,
  limiteSemUsoMs,
  MOTIVO_SEM_USO,
  navegou,
  ROTA_DE_USO,
} from "@/lib/auth/uso-da-sessao";
import {
  CABECALHO_DO_SELO,
  ehUsuarioDeServico,
  emailDoCookieDeSessao,
  seloConfere,
} from "@/lib/mcp/agencia/usuario-de-servico";
import { CABECALHO_SEM_CSS, PARAMETRO_SEM_CSS } from "@/lib/branding/sem-css-personalizado";
import {
  verifyImpersonateCookieEdge,
  IMPERSONATE_COOKIE_NAME_EDGE,
} from "@/lib/impersonate/cookie-edge";

const COOKIE_NAME = "sb-deskcomm-auth";
/** Longo de propósito: cookie de uso que some equivale a "começou agora". */
const UM_ANO_EM_SEGUNDOS = 365 * 24 * 3600;

/**
 * Recusa DEPOIS da sessão validada: JSON na API, desvio na tela. Leva os cookies
 * que o Supabase já pôs em `base` (token renovado ou sessão encerrada), que se
 * perderiam numa resposta nova.
 */
function recusar(
  request: NextRequest,
  base: NextResponse,
  recusa: { status: number; code: string; message: string; tela: string; params?: Record<string, string> },
): NextResponse {
  const { pathname, search } = request.nextUrl;
  let resposta: NextResponse;
  if (pathname.startsWith("/api/")) {
    resposta = NextResponse.json(
      { error: { code: recusa.code, message: recusa.message } },
      { status: recusa.status },
    );
  } else {
    const destino = new URL(recusa.tela, request.url);
    for (const [k, v] of Object.entries(recusa.params ?? {})) destino.searchParams.set(k, v);
    destino.searchParams.set("next", pathname + search);
    resposta = NextResponse.redirect(destino);
  }
  resposta.headers.set("x-request-id", base.headers.get("x-request-id") ?? "");
  base.cookies.getAll().forEach((c) => resposta.cookies.set(c));
  return resposta;
}

export async function proxy(request: NextRequest) {
  // Saída de emergência do CSS personalizado. ANTES do `NextResponse.next`: ele
  // copia os cabeçalhos da requisição no momento em que é criado, e o que for
  // posto depois não chega aos Server Components. Sempre gravado, para um
  // cabeçalho forjado pelo cliente não valer.
  request.headers.set(
    CABECALHO_SEM_CSS,
    request.nextUrl.searchParams.has(PARAMETRO_SEM_CSS) ? "1" : "0",
  );
  const response = NextResponse.next({ request: { headers: request.headers } });

  // Inject X-Request-Id for downstream correlation (audit log, error wrappers).
  const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
  response.headers.set("x-request-id", requestId);

  const { pathname, search } = request.nextUrl;
  // Recupera retornos de OAuth social já emitidos antes da landing pública existir.
  // Apenas a navegação é tratada: o vínculo de conta segue protegido pelos guards canônicos.
  // Passa adiante só o SINAL `connected=1` — nunca o `connect_token` nem o valor recebido.
  if (
    request.method === "GET" &&
    pathname === "/app/connections" &&
    request.nextUrl.searchParams.has("connected") &&
    request.nextUrl.searchParams.has("connect_token")
  ) {
    const landing = NextResponse.redirect(new URL("/auth/social-return?connected=1", request.url));
    landing.headers.set("Cache-Control", "no-store");
    landing.headers.set("Referrer-Policy", "no-referrer");
    return landing;
  }
  // Expose pathname to Server Components via header (used by onboarding layout).
  response.headers.set("x-pathname", pathname);
  request.headers.set("x-pathname", pathname);

  // EPIC-11: the admin surface is reached by PATH (`/admin/*`) — the self-host kit
  // points `NEXT_PUBLIC_ADMIN_URL` at the same host as the app and maps no `admin.`
  // sub-domain. The host-based branch below stays a NOOP today and only exists as
  // documentation of the intended deploy topology.
  const host = request.headers.get("host") ?? "";
  const isAdminSurface = host.startsWith("admin.") || pathname.startsWith("/admin");

  // PC-087 (2ª volta da revisão): o usuário de serviço "Agência · Claude" sem o
  // selo interno para AQUI, antes das rotas públicas — várias delas aceitam a
  // sessão por cookie. Leitura local do cookie, sem rede; a conferência com o
  // usuário validado se repete abaixo e em `loadAuthUser`.
  if (
    ehUsuarioDeServico(emailDoCookieDeSessao(request.cookies.getAll())) &&
    !(await seloConfere(request.headers.get(CABECALHO_DO_SELO), env.IMPERSONATE_COOKIE_SECRET ?? ""))
  ) {
    return new NextResponse(
      JSON.stringify({ error: { code: "forbidden", message: "Service account." } }),
      { status: 401, headers: { "content-type": "application/json", "x-request-id": requestId } },
    );
  }

  if (isPublicPath(pathname)) {
    return response;
  }

  const supabase = createServerClient(
    // #1082: base na URL pública, endereço interno só no transporte (ver
    // `lib/supabase/fetch-do-servidor.ts`). O middleware não gera link, mas
    // segue a mesma regra dos outros dois clients — um desenho só.
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      global: {
        fetch: fetchDoServidor(
          urlDoSupabaseNoServidor(env.SUPABASE_SERVER_URL, env.NEXT_PUBLIC_SUPABASE_URL),
          env.NEXT_PUBLIC_SUPABASE_URL,
        ),
      },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
          cookiesToSet.forEach(({ name, value, options }) => {
            request.cookies.set(name, value);
            response.cookies.set(name, value, options);
          });
        },
      },
      cookieOptions: {
        name: COOKIE_NAME,
        sameSite: "strict",
        httpOnly: true,
        secure: cookieSecure(),
        path: "/",
      },
    },
  );

  // Validate JWT server-side (NEVER use getSession on backend per CLAUDE.md).
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // PC-087 (ajuste C): o usuário de serviço "Agência · Claude" só anda com o
  // selo interno que `crm_executar_acao` põe no fetch para 127.0.0.1. Sessão
  // dele sem o selo (tela, link de e-mail, cookie roubado) = 401, sempre.
  if (
    user &&
    ehUsuarioDeServico(user.email) &&
    !(await seloConfere(request.headers.get(CABECALHO_DO_SELO), env.IMPERSONATE_COOKIE_SECRET ?? ""))
  ) {
    return new NextResponse(
      JSON.stringify({ error: { code: "forbidden", message: "Service account." } }),
      { status: 401, headers: { "content-type": "application/json", "x-request-id": requestId } },
    );
  }

  if (!user) {
    // API routes must respond with JSON envelope (contract: {error:{code,message}})
    // — never redirect HTML to JSON consumers. UI routes redirect to /login as before.
    if (pathname.startsWith("/api/")) {
      return new NextResponse(
        JSON.stringify({
          error: {
            code: "unauthenticated",
            message: "Authentication required",
          },
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "x-request-id": requestId,
          },
        },
      );
    }
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", pathname + search);
    return NextResponse.redirect(loginUrl);
  }

  if (!ehUsuarioDeServico(user.email)) {
    // `getSession` aqui não autentica (o `getUser` acima já validou este token):
    // só entrega o JWT de onde saem a sessão e o nível de verificação.
    const { data } = await supabase.auth.getSession();
    const { sessionId, aal } = dadosDoToken(data.session?.access_token);

    const limiteMs = limiteSemUsoMs(env.SESSAO_OCIOSA_HORAS);
    if (limiteMs !== null && sessionId) {
      const uso = avaliarUso({
        cookie: request.cookies.get(COOKIE_DE_USO)?.value,
        sessionId,
        agora: Date.now(),
        limiteMs,
        usou:
          (pathname === ROTA_DE_USO && request.nextUrl.searchParams.has("ativo")) ||
          navegou(request.method, pathname, request.headers.get("accept")),
      });
      if (uso.estado === "expirou") {
        await supabase.auth.signOut({ scope: "local" });
        // O `signOut` não limpa os cookies quando o servidor de login falha.
        for (const { name } of request.cookies.getAll()) {
          if (name === COOKIE_NAME || name.startsWith(`${COOKIE_NAME}.`)) response.cookies.delete(name);
        }
        response.cookies.delete(COOKIE_DE_USO);
        return recusar(request, response, {
          status: 401,
          code: "unauthenticated",
          message: "Session closed after inactivity.",
          tela: "/login",
          params: { motivo: MOTIVO_SEM_USO },
        });
      }
      if (uso.carimbo) {
        response.cookies.set(COOKIE_DE_USO, uso.carimbo, {
          httpOnly: true,
          sameSite: "strict",
          secure: cookieSecure(),
          path: "/",
          maxAge: UM_ANO_EM_SEGUNDOS,
        });
      }
    }

    // Quem ativou a verificação em duas etapas digita o código ANTES de ver
    // qualquer tela ou dado. As rotas com `requireRole` já cobravam; páginas e
    // rotas que só pedem "estar logado", não.
    if (deveOSegundoFator(user.factors, aal)) {
      return recusar(request, response, {
        status: 403,
        code: "mfa_required",
        message: "Two-step verification required.",
        tela: "/login/mfa",
      });
    }
  }

  // EPIC-11 S-11.07: validate impersonate cookie on /app/* paths. Middleware
  // runs in Edge — no DB access, only HMAC + expiry. On any failure we delete
  // the presentation cookie. The database support session remains authoritative:
  // expired/revoked support still blocks the app until explicit exit.
  if (pathname.startsWith("/app")) {
    const impCookie = request.cookies.get(IMPERSONATE_COOKIE_NAME_EDGE)?.value;
    if (impCookie) {
      const result = await verifyImpersonateCookieEdge(
        impCookie,
        env.IMPERSONATE_COOKIE_SECRET ?? "",
      );
      if (!result.valid) {
        console.warn(
          `[middleware] impersonate cookie invalid (${result.reason ?? "unknown"}) — clearing`,
        );
        response.cookies.delete(IMPERSONATE_COOKIE_NAME_EDGE);
      }
    }
  }

  // /admin/* additionally requires platform_admin (early gate — authoritative
  // check is server-side in `requirePlatformAdmin`). Skip the RPC for
  // `/admin/forbidden` (rendered to non-admins, would otherwise loop).
  if (isAdminSurface && pathname.startsWith("/admin") && pathname !== "/admin/forbidden") {
    const { data: isAdmin, error } = await supabase.rpc("fn_is_platform_admin");
    if (error || !isAdmin) {
      return NextResponse.redirect(new URL("/admin/forbidden", request.url));
    }
  }

  return response;
}

export const config = {
  matcher: [
    // Run on all paths except static assets / Next internals.
    "/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js)$).*)",
  ],
};
