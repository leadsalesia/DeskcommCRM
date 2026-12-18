/**
 * PC-087 · CRM_ADMIN COMPLETO — `crm_executar_acao`: qualquer botão do CRM pelo
 * conector da agência.
 *
 * Toda tela do CRM chama uma rota `/api/v1/*`. Esta ferramenta chama a MESMA
 * rota, com o MESMO corpo, como "Agência · Claude": um usuário de serviço que
 * o dono da instalação cadastrou como platform admin (scope `full`). Por
 * chamada, e só por ela:
 *
 *   1. emite uma sessão nova desse usuário (link mágico gerado e verificado no
 *      servidor — nada sai daqui);
 *   2. abre o acompanhamento (`fn_start_support`) na organização pedida, modo
 *      `full`, por no máximo 5 min — o mesmo mecanismo do "Acompanhar" da tela
 *      de Clientes, que dá o papel `admin` naquela organização e só nela;
 *   3. chama a rota no próprio servidor, com o cookie dessa sessão e o header
 *      `X-Org-Da-Aba` da organização;
 *   4. fecha o acompanhamento e encerra a sessão, aconteça o que acontecer.
 *
 * Por isso valem as regras de sempre da rota: papel, RLS, organização parada,
 * auditoria (o autor aparece como "Agência · Claude").
 *
 * O que NUNCA passa (`motivoDaRecusa`): caminho fora de `/api/v1/`, caminho
 * com `..`, e as superfícies de plataforma e sistema — `/api/v1/admin/*`
 * (mexe em todas as organizações), `/auth`, `/cron`, `/system`, `/mcp` e as
 * chaves de API (criar credencial nova pelo conector fica de fora).
 *
 * Quem cria o usuário e o põe em `platform_admins` é o dono, uma vez
 * (`platform_admins` só muda por DBA com dupla confirmação — T-04). O id dele
 * mora em `platform_config` (`CHAVE_DO_USUARIO_DA_AGENCIA`). Sem a linha, ou
 * com o usuário fora de `platform_admins` ativo e `full`, a ferramenta recusa.
 */
import { createServerClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";

import { env } from "@/lib/env";
import { HEADER_ORG_DA_ABA } from "@/lib/auth/org-da-aba";

import { METODOS, motivoDaRecusa, type Metodo } from "./caminho-da-acao";

export { METODOS, motivoDaRecusa, type Metodo };

/** A linha de `platform_config` com o id do usuário "Agência · Claude". */
export const CHAVE_DO_USUARIO_DA_AGENCIA = "AGENCIA_CLAUDE_USER_ID";

/** Vida máxima do acompanhamento aberto por chamada. */
export const TTL_DO_ACOMPANHAMENTO_S = 300;

/** Teto da resposta devolvida ao modelo (o resto é cortado com aviso). */
export const TETO_DA_RESPOSTA = 60_000;

/** Base interna: o próprio processo do Next, sem sair para a internet. */
export function baseInterna(): string {
  const porta = process.env.PORT && /^\d+$/.test(process.env.PORT) ? process.env.PORT : "3000";
  return `http://127.0.0.1:${porta}`;
}

export interface PedidoDeAcao {
  organizationId: string;
  metodo: Metodo;
  caminho: string;
  corpo?: unknown;
}

export interface ResultadoDaAcao {
  status: number;
  resposta: unknown;
  cortada: boolean;
}

/** As peças trocáveis — o teste injeta falsos; a produção usa `dependenciasReais`. */
export interface DependenciasDaAcao {
  admin: SupabaseClient;
  /** Abre a sessão do usuário: devolve o cabeçalho `Cookie` e o `session_id` do JWT. */
  abrirSessao(email: string): Promise<{ cookie: string; sessionId: string; accessToken: string }>;
  fetch: typeof fetch;
  base: string;
}

function erro(mensagem: string): Error {
  return new Error(mensagem);
}

/** O usuário de serviço, conferido A CADA chamada (tirar o grant desliga na hora). */
async function usuarioDaAgencia(admin: SupabaseClient): Promise<{ id: string; email: string }> {
  const { data: linha } = await admin
    .from("platform_config")
    .select("valor")
    .eq("chave", CHAVE_DO_USUARIO_DA_AGENCIA)
    .maybeSingle();
  const id = (linha as { valor?: string | null } | null)?.valor ?? null;
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
    throw erro("Usuário Agência · Claude não configurado nesta instalação (PC-087, passo de instalação).");
  }
  const { data: pa } = await admin
    .from("platform_admins")
    .select("scope, revoked_at")
    .eq("user_id", id)
    .is("revoked_at", null)
    .maybeSingle();
  if (!pa || (pa as { scope: string }).scope !== "full") {
    throw erro("O usuário Agência · Claude não é administrador ativo da plataforma (scope full).");
  }
  const { data: u, error } = await admin.auth.admin.getUserById(id);
  if (error || !u?.user?.email) throw erro("Usuário Agência · Claude não encontrado.");
  return { id, email: u.user.email };
}

function cortar(texto: string): { texto: string; cortada: boolean } {
  if (texto.length <= TETO_DA_RESPOSTA) return { texto, cortada: false };
  return { texto: texto.slice(0, TETO_DA_RESPOSTA), cortada: true };
}

/**
 * Executa a ação. Lança com mensagem legível quando recusa ou não consegue
 * abrir o acompanhamento; status HTTP da rota (inclusive 4xx) volta como
 * resultado, como a tela veria.
 */
export async function executarAcao(pedido: PedidoDeAcao, deps: DependenciasDaAcao): Promise<ResultadoDaAcao> {
  const recusa = motivoDaRecusa(pedido.caminho);
  if (recusa) throw erro(recusa);
  if (!METODOS.includes(pedido.metodo)) throw erro("Método inválido.");

  const usuario = await usuarioDaAgencia(deps.admin);
  const sessao = await deps.abrirSessao(usuario.email);

  let acompanhamentoAberto = false;
  try {
    const { error: erroDoInicio } = await deps.admin.rpc("fn_start_support", {
      p_actor: usuario.id,
      p_session: sessao.sessionId,
      p_org: pedido.organizationId,
      p_previous: null,
      p_mode: "full",
      p_ttl: TTL_DO_ACOMPANHAMENTO_S,
    });
    if (erroDoInicio) {
      throw erro(
        "Não foi possível abrir o acompanhamento nessa organização (ela precisa estar ativa, e o usuário Agência · Claude sem verificação em duas etapas).",
      );
    }
    acompanhamentoAberto = true;

    const temCorpo = pedido.metodo !== "GET" && pedido.corpo !== undefined;
    const resposta = await deps.fetch(`${deps.base}${pedido.caminho}`, {
      method: pedido.metodo,
      redirect: "manual",
      headers: {
        cookie: sessao.cookie,
        [HEADER_ORG_DA_ABA]: pedido.organizationId,
        accept: "application/json",
        ...(temCorpo ? { "content-type": "application/json" } : {}),
      },
      ...(temCorpo ? { body: JSON.stringify(pedido.corpo) } : {}),
    });
    const bruto = await resposta.text();
    const { texto, cortada } = cortar(bruto);
    let corpo: unknown = texto;
    if (!cortada) {
      try {
        corpo = JSON.parse(texto);
      } catch {
        corpo = texto;
      }
    }
    return { status: resposta.status, resposta: corpo, cortada };
  } finally {
    if (acompanhamentoAberto) {
      await deps.admin.rpc("fn_end_support", { p_actor: usuario.id, p_session: sessao.sessionId }).then(
        () => undefined,
        () => undefined,
      );
    }
    await deps.admin.auth.admin.signOut(sessao.accessToken, "local").then(
      () => undefined,
      () => undefined,
    );
  }
}

/** Lê o `session_id` do JWT (sem validar: quem acabou de emiti-lo foi o próprio Supabase). */
export function sessionIdDoJwt(accessToken: string): string | null {
  const partes = accessToken.split(".");
  if (partes.length < 2) return null;
  try {
    const carga = JSON.parse(Buffer.from(partes[1]!, "base64url").toString("utf8")) as { session_id?: unknown };
    return typeof carga.session_id === "string" ? carga.session_id : null;
  } catch {
    return null;
  }
}

/**
 * Produção: link mágico gerado pelo service role e verificado num cliente SSR
 * com cookies em memória — o cookie sai no formato exato que o servidor lê
 * (`sb-deskcomm-auth`, mesmo nome de `lib/supabase/server.ts`).
 */
export function dependenciasReais(admin: SupabaseClient): DependenciasDaAcao {
  return {
    admin,
    fetch: (...a) => fetch(...a),
    base: baseInterna(),
    async abrirSessao(email) {
      const { data: link, error: erroDoLink } = await admin.auth.admin.generateLink({ type: "magiclink", email });
      const tokenHash = link?.properties?.hashed_token;
      if (erroDoLink || !tokenHash) throw erro("Não foi possível abrir a sessão do usuário Agência · Claude.");

      const jarra = new Map<string, string>();
      const ssr = createServerClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, {
        cookieOptions: { name: "sb-deskcomm-auth" },
        cookies: {
          getAll: () => [...jarra].map(([name, value]) => ({ name, value })),
          setAll: (lista) => {
            for (const c of lista) {
              if (c.value) jarra.set(c.name, c.value);
              else jarra.delete(c.name);
            }
          },
        },
      });
      const { data, error } = await ssr.auth.verifyOtp({ type: "magiclink", token_hash: tokenHash });
      const accessToken = data?.session?.access_token;
      const sessionId = accessToken ? sessionIdDoJwt(accessToken) : null;
      if (error || !accessToken || !sessionId || jarra.size === 0) {
        throw erro("Não foi possível abrir a sessão do usuário Agência · Claude.");
      }
      const cookie = [...jarra].map(([n, v]) => `${n}=${v}`).join("; ");
      return { cookie, sessionId, accessToken };
    },
  };
}
