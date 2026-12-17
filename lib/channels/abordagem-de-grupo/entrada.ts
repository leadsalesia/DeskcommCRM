/**
 * A ENTRADA DA ABORDAGEM (PC-076): o aviso `group.v2.participants` de um número
 * de QR da organização vira (ou encerra) uma linha em `abordagens_de_grupo`.
 *
 * - A organização é a da SESSÃO que recebeu o aviso (resolvida pelo token do
 *   caminho do webhook, fonte confiável). Aviso de número de outra organização
 *   nunca alcança esta configuração.
 * - Sem a chave, ou com o grupo fora da lista: NADA é escrito. O aviso segue só
 *   no arquivo de webhooks, como antes.
 * - Entrou: uma linha `pendente` por pessoa (a mesma pessoa de novo, em qualquer
 *   grupo, não cria outra — o hash do telefone é único por organização). Quem
 *   tinha saído antes de receber o 1º toque volta para a fila.
 * - Saiu: a sequência dela, nascida neste grupo, para (`saiu_do_grupo`).
 *
 * Nada é enviado daqui: quem envia é o cron, na janela da organização.
 * Nenhum telefone vai para o log.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

import { hashDoTelefone, lerConfig, lerMovimento } from "./regras";
import { segredoDoServidor } from "./segredo";

/** Quanto tempo depois da entrada no grupo sai o 1º toque. */
export const ATRASO_DO_PRIMEIRO_TOQUE_S = 180;

export interface DesfechoDaEntrada {
  tipo: "entrou" | "saiu";
  /** Linhas novas (ou devolvidas à fila). */
  novas: number;
  /** Sequências encerradas por saída do grupo. */
  encerradas: number;
  semTelefone: number;
}

/**
 * Registra a entrada/saída. Devolve `null` quando nada foi escrito (aviso que
 * não é de entrada/saída, chave desligada, grupo fora da lista). Não lança:
 * falha de banco vira log, e o aviso já está no arquivo de webhooks.
 */
export async function registrarMovimentoNoGrupo(
  admin: SupabaseClient,
  sessao: { id: string; organization_id: string },
  payload: unknown,
  agora: Date = new Date(),
  segredo?: string,
): Promise<DesfechoDaEntrada | null> {
  const movimento = lerMovimento(payload);
  if (!movimento) return null;
  const org = sessao.organization_id;

  try {
    const { data: linhaConfig, error: erroConfig } = await admin
      .from("abordagem_grupo_config")
      .select("*")
      .eq("organization_id", org)
      .maybeSingle();
    if (erroConfig) {
      logger.warn("abordagem-de-grupo: não li a configuração", { organization_id: org, error: erroConfig.message });
      return null;
    }
    const config = lerConfig(linhaConfig);
    if (!config.ligada || !config.grupos.includes(movimento.grupo)) return null;

    const segredoDoHmac = segredo ?? segredoDoServidor();
    const porHash = new Map(movimento.telefones.map((t) => [hashDoTelefone(t, segredoDoHmac), t]));
    const hashes = [...porHash.keys()];
    if (hashes.length === 0) {
      logger.info("abordagem-de-grupo: aviso sem telefone legível", {
        organization_id: org,
        tipo: movimento.tipo,
        sem_telefone: movimento.semTelefone,
      });
      return { tipo: movimento.tipo, novas: 0, encerradas: 0, semTelefone: movimento.semTelefone };
    }

    if (movimento.tipo === "entrou") {
      // O 1º toque sai ATRASO_DO_PRIMEIRO_TOQUE_S depois da entrada (decisão do
      // dono, 15/12: 3 minutos), não no minuto em que a pessoa entra.
      const quando = new Date(agora.getTime() + ATRASO_DO_PRIMEIRO_TOQUE_S * 1000).toISOString();
      const { data: inseridas, error } = await admin
        .from("abordagens_de_grupo")
        .upsert(
          hashes.map((h) => ({
            organization_id: org,
            telefone_hash: h,
            telefone: porHash.get(h)!,
            group_chat_id: movimento.grupo,
            observado_por: sessao.id,
            estado: "pendente",
            proximo_toque_em: quando,
          })),
          { onConflict: "organization_id,telefone_hash", ignoreDuplicates: true },
        )
        .select("id");
      if (error) {
        logger.warn("abordagem-de-grupo: não gravei a entrada", { organization_id: org, error: error.message });
        return null;
      }
      let novas = inseridas?.length ?? 0;

      // Quem saiu antes de receber qualquer toque e voltou: de volta à fila,
      // um a um (o número de volta precisa ser o desta pessoa).
      const { data: paradas } = await admin
        .from("abordagens_de_grupo")
        .select("id, telefone_hash")
        .eq("organization_id", org)
        .in("telefone_hash", hashes)
        .eq("estado", "descartada")
        .eq("motivo", "saiu_do_grupo")
        .eq("toques", 0);
      for (const p of (paradas ?? []) as Array<{ id: string; telefone_hash: string }>) {
        const { error: erroVolta } = await admin
          .from("abordagens_de_grupo")
          .update({
            estado: "pendente",
            motivo: null,
            telefone: porHash.get(p.telefone_hash)!,
            group_chat_id: movimento.grupo,
            observado_por: sessao.id,
            proximo_toque_em: quando,
          })
          .eq("organization_id", org)
          .eq("id", p.id)
          .eq("estado", "descartada");
        if (!erroVolta) novas += 1;
      }

      logger.info("abordagem-de-grupo: entrada registrada", {
        organization_id: org,
        novas,
        sem_telefone: movimento.semTelefone,
      });
      return { tipo: "entrou", novas, encerradas: 0, semTelefone: movimento.semTelefone };
    }

    // Saiu: só a sequência que nasceu NESTE grupo, e só enquanto anda.
    const { data: encerradas, error } = await admin
      .from("abordagens_de_grupo")
      .update({ estado: "descartada", motivo: "saiu_do_grupo", telefone: null, proximo_toque_em: null })
      .eq("organization_id", org)
      .in("telefone_hash", hashes)
      .eq("group_chat_id", movimento.grupo)
      .in("estado", ["pendente", "em_sequencia"])
      .select("id");
    if (error) {
      logger.warn("abordagem-de-grupo: não encerrei a saída", { organization_id: org, error: error.message });
      return null;
    }
    return { tipo: "saiu", novas: 0, encerradas: encerradas?.length ?? 0, semTelefone: movimento.semTelefone };
  } catch (err) {
    logger.warn("abordagem-de-grupo: falha ao registrar o movimento", {
      organization_id: org,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
