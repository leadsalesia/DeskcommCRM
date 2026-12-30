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
 *   (`rechamada`), nunca a primeira outra vez, e no máximo uma vez a cada
 *   `DIAS_ENTRE_SEGUNDAS_CHAMADAS`; quem saiu da fila sem receber nada recebe a
 *   primeira. As travas do 1º toque valem de novo no envio. Bloqueado, ignorado
 *   e envio que falhou nunca voltam.
 * - Saiu da fila porque a empresa DESLIGOU a chave: com a leitura de enquete sem
 *   cadastro ou a segunda chamada ligadas, um voto traz de volta.
 * - VOTO RELIDO do arquivo não passa por cima do que veio depois dele: linha que
 *   mudou depois do voto (disse "não", saiu do grupo, já foi tratada) fica como está.
 *
 * Devolve quantas entraram (ou voltaram), ou `null` se a escrita falhou.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

import { ATRASO_DO_PRIMEIRO_TOQUE_S } from "./entrada";
import { DIAS_ENTRE_SEGUNDAS_CHAMADAS } from "./regras";

export interface PedidoDeFila {
  org: string;
  sessaoId: string;
  grupo: string;
  telefone: string;
  hash: string;
  agora: Date;
  /**
   * Só para voto: quando ele foi dado, depois de quantos dias chama de novo quem já
   * passou pela sequência (`null` = nunca), se é um voto antigo relido do arquivo, e
   * se quem saiu da fila porque a empresa desligou a chave volta com ele.
   */
  voto?: { em: Date; aposDias: number | null; relido: boolean; voltaDoDesligado: boolean };
  /** A enquete sem cadastro que trouxe a pessoa (PC-124), para a tela contar. */
  enqueteVistaId?: string | null;
}

/** De onde uma linha parada pode voltar com um voto novo. */
function podeSerRechamada(estado: string, motivo: string | null): boolean {
  if (estado === "concluida" || estado === "respondeu") return true;
  return estado === "descartada" && (motivo === "ja_e_contato" || motivo === "saiu_do_grupo" || motivo === "expirou" || motivo === "sem_configuracao");
}

/**
 * A linha mudou depois do voto que está sendo relido? Então o voto já foi superado.
 * Menos quando quem mexeu foi a empresa, ao desligar a chave: a pessoa não fez nada.
 */
function superado(p: PedidoDeFila, motivo: string | null, mudouEm: string | null | undefined): boolean {
  if (motivo === "sem_configuracao") return false;
  return p.voto?.relido === true && !!mudouEm && new Date(mudouEm).getTime() > p.voto.em.getTime();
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
      .select("id, motivo, updated_at")
      .eq("organization_id", p.org)
      .eq("telefone_hash", p.hash)
      .eq("estado", "descartada")
      .eq("toques", 0);
    for (const parada of (paradas ?? []) as Array<{ id: string; motivo: string | null; updated_at?: string | null }>) {
      if (superado(p, parada.motivo, parada.updated_at)) continue;
      const volta =
        parada.motivo === null ||
        parada.motivo === "saiu_do_grupo" ||
        (parada.motivo === "sem_configuracao" && p.voto?.voltaDoDesligado === true);
      if (!volta) continue;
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

  if (novas === 0 && p.voto?.aposDias) novas += await rechamar(admin, p, p.voto.aposDias, p.voto.em, quando);
  return novas;
}

async function rechamar(admin: SupabaseClient, p: PedidoDeFila, aposDias: number, votoEm: Date, quando: string): Promise<number> {
  const { data } = await admin
    .from("abordagens_de_grupo")
    .select("id, estado, motivo, toques, rechamada, ultimo_toque_em, updated_at")
    .eq("organization_id", p.org)
    .eq("telefone_hash", p.hash)
    .maybeSingle();
  const linha = data as {
    id: string;
    estado: string;
    motivo: string | null;
    toques: number;
    rechamada: boolean | null;
    ultimo_toque_em: string | null;
    updated_at?: string | null;
  } | null;
  if (!linha || !podeSerRechamada(linha.estado, linha.motivo) || superado(p, linha.motivo, linha.updated_at)) return 0;
  const jaRecebeuASegunda = linha.rechamada === true && linha.toques > 0;
  const dias = jaRecebeuASegunda ? Math.max(aposDias, DIAS_ENTRE_SEGUNDAS_CHAMADAS) : aposDias;
  const limite = votoEm.getTime() - dias * 86_400_000;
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
