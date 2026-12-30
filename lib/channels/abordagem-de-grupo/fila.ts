/**
 * A PORTA DA FILA DA ABORDAGEM DE GRUPO: põe uma pessoa (pelo hash do
 * telefone) na fila de quem a IA vai chamar. Uma porta só para todos os
 * gatilhos — o voto na enquete (PC-086) e a resposta ou a reação a uma
 * postagem da agenda dos grupos (PC-092) —, para que as regras de quem entra
 * e de quem volta sejam as mesmas em todos.
 *
 * - Nova: entra pendente, com o 1º toque daqui a `ATRASO_DO_PRIMEIRO_TOQUE_S`.
 * - Já existia e parou ANTES de qualquer toque, por "não" na enquete ou por ter
 *   saído do grupo: volta à fila. Quem já recebeu toque, ou parou por ser
 *   contato, ignorado ou bloqueado, não volta.
 * - VOTO NOVO (PC-124), só com `rechama_apos_dias` escolhido pela empresa: quem
 *   terminou a sequência, respondeu ou foi deixado de fora por já ser contato
 *   volta à fila do zero, se o voto veio pelo menos esses dias depois da última
 *   mensagem. Recebe a sequência PRÓPRIA de quem é chamado de novo
 *   (`rechamada`), nunca a primeira outra vez; quem saiu da fila sem receber
 *   nada recebe a primeira. As travas do 1º toque valem de novo no envio (cliente, bloqueado,
 *   ignorado e quem conversou nas últimas 24 h não recebem). Bloqueado,
 *   ignorado e envio que falhou nunca voltam.
 *
 * Devolve quantas entraram (ou voltaram), ou `null` se a escrita falhou.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

import { ATRASO_DO_PRIMEIRO_TOQUE_S } from "./entrada";

export interface PedidoDeFila {
  org: string;
  sessaoId: string;
  grupo: string;
  telefone: string;
  hash: string;
  agora: Date;
  /** Só para voto: chama de novo quem já passou pela sequência (`null` = nunca). */
  rechamar?: { aposDias: number | null; votoEm: Date };
  /** A enquete sem cadastro que trouxe a pessoa (PC-124), para a tela contar. */
  enqueteVistaId?: string | null;
}

/** De onde uma linha parada pode voltar com um voto novo. */
function podeSerRechamada(estado: string, motivo: string | null): boolean {
  if (estado === "concluida" || estado === "respondeu") return true;
  return estado === "descartada" && (motivo === "ja_e_contato" || motivo === "saiu_do_grupo" || motivo === "expirou");
}

export async function enfileirarNaAbordagem(admin: SupabaseClient, p: PedidoDeFila): Promise<number | null> {
  const quando = new Date(p.agora.getTime() + ATRASO_DO_PRIMEIRO_TOQUE_S * 1000).toISOString();
  const { data: inseridas, error } = await admin
    .from("abordagens_de_grupo")
    .upsert(
      {
        organization_id: p.org,
        telefone_hash: p.hash,
        telefone: p.telefone,
        group_chat_id: p.grupo,
        observado_por: p.sessaoId,
        estado: "pendente",
        proximo_toque_em: quando,
        ...(p.enqueteVistaId ? { enquete_vista_id: p.enqueteVistaId } : {}),
      },
      { onConflict: "organization_id,telefone_hash", ignoreDuplicates: true },
    )
    .select("id");
  if (error) {
    logger.warn("abordagem-de-grupo: não gravei na fila", { organization_id: p.org, error: error.message });
    return null;
  }
  let novas = inseridas?.length ?? 0;

  if (novas === 0) {
    const { data: paradas } = await admin
      .from("abordagens_de_grupo")
      .select("id, motivo")
      .eq("organization_id", p.org)
      .eq("telefone_hash", p.hash)
      .eq("estado", "descartada")
      .eq("toques", 0);
    for (const parada of (paradas ?? []) as Array<{ id: string; motivo: string | null }>) {
      if (parada.motivo !== null && parada.motivo !== "saiu_do_grupo") continue;
      const { error: erroVolta } = await admin
        .from("abordagens_de_grupo")
        .update({
          estado: "pendente",
          motivo: null,
          telefone: p.telefone,
          group_chat_id: p.grupo,
          observado_por: p.sessaoId,
          proximo_toque_em: quando,
          ...(p.enqueteVistaId ? { enquete_vista_id: p.enqueteVistaId } : {}),
        })
        .eq("organization_id", p.org)
        .eq("id", parada.id)
        .eq("estado", "descartada");
      if (!erroVolta) novas += 1;
    }
  }

  if (novas === 0 && p.rechamar?.aposDias) novas += await rechamar(admin, p, p.rechamar.aposDias, p.rechamar.votoEm, quando);
  return novas;
}

async function rechamar(admin: SupabaseClient, p: PedidoDeFila, aposDias: number, votoEm: Date, quando: string): Promise<number> {
  const { data } = await admin
    .from("abordagens_de_grupo")
    .select("id, estado, motivo, ultimo_toque_em")
    .eq("organization_id", p.org)
    .eq("telefone_hash", p.hash)
    .maybeSingle();
  const linha = data as { id: string; estado: string; motivo: string | null; ultimo_toque_em: string | null } | null;
  if (!linha || !podeSerRechamada(linha.estado, linha.motivo)) return 0;
  const limite = votoEm.getTime() - aposDias * 86_400_000;
  if (linha.ultimo_toque_em && new Date(linha.ultimo_toque_em).getTime() > limite) return 0;
  const { data: volta, error } = await admin
    .from("abordagens_de_grupo")
    .update({
      estado: "pendente",
      motivo: null,
      toques: 0,
      primeiro_toque_em: null,
      // Já recebeu mensagem nossa, ou já é contato: a chamada é a segunda.
      rechamada: linha.ultimo_toque_em !== null || linha.motivo === "ja_e_contato",
      telefone: p.telefone,
      group_chat_id: p.grupo,
      observado_por: p.sessaoId,
      proximo_toque_em: quando,
      ...(p.enqueteVistaId ? { enquete_vista_id: p.enqueteVistaId } : {}),
    })
    .eq("organization_id", p.org)
    .eq("id", linha.id)
    .eq("estado", linha.estado)
    .select("id");
  if (error) {
    logger.warn("abordagem-de-grupo: não devolvi à fila quem votou de novo", { organization_id: p.org, error: error.message });
    return 0;
  }
  return volta?.length ?? 0;
}
