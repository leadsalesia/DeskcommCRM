"use client";

import { useEffect } from "react";

import { MOTIVO_SEM_USO, ROTA_DE_USO } from "@/lib/auth/uso-da-sessao";

const AVISA_A_CADA_MS = 5 * 60_000;
const CONFERE_A_CADA_MS = 60_000;
/** Abaixo disto a pessoa acabou de mexer: não há o que conferir. */
const PARADA_MS = 30 * 60_000;
const GESTOS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

/**
 * Diz ao servidor que há uma PESSOA na tela, e leva ao login quando a sessão
 * acabou por falta de uso (regra em `lib/auth/uso-da-sessao.ts`). Sem isto a
 * tela parada seguiria mostrando os dados de quem já saiu.
 *
 * Quem decide é sempre o servidor: outra aba em uso mantém esta viva.
 */
export function SinalDeUso() {
  useEffect(() => {
    let ultimoGesto = Date.now();
    let ultimoAviso = Date.now();
    let emVoo = false;

    const perguntar = async (ativo: boolean, parada: number) => {
      if (emVoo) return;
      emVoo = true;
      try {
        const r = await fetch(ativo ? `${ROTA_DE_USO}?ativo=1` : ROTA_DE_USO, { cache: "no-store" });
        if (r.status !== 401) return;
        const params = new URLSearchParams({ next: location.pathname + location.search });
        if (parada >= PARADA_MS) params.set("motivo", MOTIVO_SEM_USO);
        location.assign(`/login?${params.toString()}`);
      } catch {
        /* Sem rede: a próxima volta pergunta de novo. */
      } finally {
        emVoo = false;
      }
    };

    const gesto = () => {
      const agora = Date.now();
      const parada = agora - ultimoGesto;
      ultimoGesto = agora;
      if (agora - ultimoAviso < AVISA_A_CADA_MS) return;
      ultimoAviso = agora;
      void perguntar(true, parada);
    };
    const conferir = () => {
      const parada = Date.now() - ultimoGesto;
      if (document.visibilityState === "visible" && parada >= PARADA_MS) void perguntar(false, parada);
    };

    for (const g of GESTOS) window.addEventListener(g, gesto, { capture: true, passive: true });
    document.addEventListener("visibilitychange", conferir);
    const relogio = setInterval(conferir, CONFERE_A_CADA_MS);
    return () => {
      for (const g of GESTOS) window.removeEventListener(g, gesto, { capture: true });
      document.removeEventListener("visibilitychange", conferir);
      clearInterval(relogio);
    };
  }, []);
  return null;
}
