/**
 * Sessão parada: quem fica `SESSAO_OCIOSA_HORAS` sem usar o sistema (4, de
 * fábrica; 0 desliga) entra de novo. Decisão do dono da instalação em 21/12/2026.
 *
 * Quem decide é o `proxy.ts`, com um carimbo de último uso num cookie httpOnly:
 * assim vale também para quem fechou o navegador ou o notebook, que um relógio
 * na tela não vê.
 *
 * "Uso" é a PESSOA, não a requisição: a tela aberta consulta o servidor sozinha
 * a cada poucos segundos. Só dois sinais renovam o carimbo: abrir uma página
 * (`navegou`) e `ROTA_DE_USO?ativo=1`, que `hooks/auth/SinalDeUso.tsx` chama
 * quando há clique, tecla, toque ou rolagem.
 *
 * O carimbo leva o `session_id` do JWT: outra sessão no mesmo navegador (novo
 * login) começa do zero, sem que cada porta de entrada precise lembrar dele.
 *
 * Só Web API aqui: o `proxy.ts` importa este arquivo.
 */
export const COOKIE_DE_USO = "ultimo-uso";
export const ROTA_DE_USO = "/api/v1/auth/uso";
export const MOTIVO_SEM_USO = "sem_uso";

const HORA_MS = 3_600_000;
const HORAS_PADRAO = 4;
/** Não regrava o cookie a cada página aberta em sequência. */
const RENOVA_DEPOIS_DE_MS = 60_000;

/** `null` = desligado. Valor vazio ou inválido cai no padrão. */
export function limiteSemUsoMs(horas: string | undefined): number | null {
  const n = horas?.trim() ? Number(horas) : HORAS_PADRAO;
  if (n === 0) return null;
  return (Number.isFinite(n) && n > 0 ? n : HORAS_PADRAO) * HORA_MS;
}

export interface DadosDaSessao {
  sessionId: string | null;
  aal: string | null;
}

/**
 * Lê do JWT o que o `getUser()` não devolve. NÃO valida: só chame com o token
 * que o `getUser()` da mesma requisição acabou de aceitar.
 */
export function dadosDoToken(token: string | null | undefined): DadosDaSessao {
  try {
    const parte = (token ?? "").split(".")[1] ?? "";
    const carga = JSON.parse(atob(parte.replace(/-/g, "+").replace(/_/g, "/"))) as {
      session_id?: unknown;
      aal?: unknown;
    };
    return {
      sessionId: typeof carga.session_id === "string" ? carga.session_id : null,
      aal: typeof carga.aal === "string" ? carga.aal : null,
    };
  } catch {
    return { sessionId: null, aal: null };
  }
}

export type EstadoDoUso =
  | { estado: "expirou" }
  /** `carimbo` presente = gravar o cookie com este valor. */
  | { estado: "em_uso"; carimbo?: string };

export function avaliarUso(p: {
  cookie: string | undefined;
  sessionId: string;
  agora: number;
  limiteMs: number;
  /** A requisição veio de um gesto da pessoa? */
  usou: boolean;
}): EstadoDoUso {
  const novo = `${p.sessionId}.${p.agora}`;
  const corte = (p.cookie ?? "").lastIndexOf(".");
  const dono = p.cookie?.slice(0, corte);
  const ultimo = Number(p.cookie?.slice(corte + 1));
  // Sem carimbo desta sessão, a contagem só começa num gesto da pessoa: a tela que
  // já estava aberta quando esta regra chegou não sabe avisar que está em uso.
  if (corte < 1 || dono !== p.sessionId || !(ultimo > 0) || ultimo > p.agora) {
    return p.usou ? { estado: "em_uso", carimbo: novo } : { estado: "em_uso" };
  }
  if (p.agora - ultimo >= p.limiteMs) return { estado: "expirou" };
  return p.usou && p.agora - ultimo >= RENOVA_DEPOIS_DE_MS
    ? { estado: "em_uso", carimbo: novo }
    : { estado: "em_uso" };
}

/**
 * Abriu uma página de verdade (endereço, link em aba nova, recarregar)? A
 * navegação por dentro do app e o `router.refresh()` pedem qualquer tipo, não HTML.
 */
export function navegou(metodo: string, pathname: string, accept: string | null): boolean {
  return metodo === "GET" && !pathname.startsWith("/api/") && !!accept?.includes("text/html");
}

/** Tem aplicativo autenticador ativo e ainda não digitou o código nesta sessão? */
export function deveOSegundoFator(
  fatores: ReadonlyArray<{ factor_type?: string; status?: string }> | null | undefined,
  aal: string | null,
): boolean {
  // Só TOTP: é o que `/login/mfa` sabe conferir. Outro tipo de fator sozinho
  // mandaria a pessoa para uma tela que a devolve, em laço.
  return aal !== "aal2" && !!fatores?.some((f) => f.factor_type === "totp" && f.status === "verified");
}
