import { z } from "zod";

import { INTERVALOS } from "@/lib/cobranca/vocabulario";

/**
 * O plano de cobrança da instalação (`cobranca_planos`, spec da cobrança §2.2).
 * São os mesmos limites dos CHECKs da tabela, para a recusa sair com nome antes
 * do banco. A régua é a mesma na rota e no formulário de /admin/cobranca.
 * `moeda` não entra: é BRL, fixada pelo default e pelo CHECK.
 */
const INT4_MAX = 2_147_483_647;
const campos = {
  nome: z.string().trim().min(1).max(60),
  preco_cents: z.number().int().min(500, "O preço mínimo é R$ 5,00: abaixo disso o boleto não sai."),
  intervalo: z.enum(INTERVALOS),
  trial_dias: z.number().int().min(0).max(90),
  max_assentos: z.number().int().min(1).max(INT4_MAX).nullable(),
  max_canais: z.number().int().min(1).max(INT4_MAX).nullable(),
  teto_ia_usd_cents: z.number().int().min(100).max(INT4_MAX).nullable(),
  /**
   * Migration 9054: franquia de IA em TOKENS por ciclo de pagamento. Preenchida,
   * o teto do plano passa a ser em tokens (e o teto em dólar deixa de valer para
   * o bloqueio). Piso de 1 mil tokens: abaixo disso nenhuma resposta cabe.
   */
  franquia_tokens: z.number().int().min(1_000).max(Number.MAX_SAFE_INTEGER).nullable(),
  /** Migration 9067: falso, a IA segue atendendo quando a franquia em tokens acaba. */
  ia_para_no_limite: z.boolean(),
  /** Migration 9068: quanto da franquia em tokens fica reservado aos pedidos do assistente interno. */
  assistente_pct: z.number().int().min(0).max(50),
  padrao_no_cadastro: z.boolean(),
  oferecido_ao_cliente: z.boolean(),
  /** PC-051: a empresa neste plano pode comprar crédito de IA. */
  oferece_credito_ia: z.boolean(),
};

export const novoPlanoSchema = z.strictObject({
  nome: campos.nome,
  preco_cents: campos.preco_cents,
  intervalo: campos.intervalo,
  trial_dias: campos.trial_dias,
  max_assentos: campos.max_assentos.optional(),
  max_canais: campos.max_canais.optional(),
  teto_ia_usd_cents: campos.teto_ia_usd_cents.optional(),
  franquia_tokens: campos.franquia_tokens.optional(),
  ia_para_no_limite: campos.ia_para_no_limite.optional(),
  assistente_pct: campos.assistente_pct.optional(),
  padrao_no_cadastro: campos.padrao_no_cadastro.optional(),
  oferecido_ao_cliente: campos.oferecido_ao_cliente.optional(),
  oferece_credito_ia: campos.oferece_credito_ia.optional(),
});

export const edicaoDoPlanoSchema = z
  .strictObject({ ...campos, arquivado: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nada para mudar.");

export const COLUNAS_DO_PLANO =
  "id, nome, preco_cents, moeda, intervalo, trial_dias, max_assentos, max_canais, teto_ia_usd_cents, franquia_tokens, ia_para_no_limite, assistente_pct, padrao_no_cadastro, oferecido_ao_cliente, oferece_credito_ia, arquivado_em, created_at, updated_at";

/**
 * PC-051: pacote de crédito de IA da instalação (`cobranca_pacotes_credito_ia`).
 * Preço em centavos de REAL (piso de boleto, R$ 5,00) e quanto de IA libera em
 * centavos de DÓLAR (a régua de `llm_calls.cost_cents`; piso US$ 1,00).
 */
const camposDoPacote = {
  nome: z.string().trim().min(1).max(60),
  preco_cents: z.number().int().min(500, "O preço mínimo é R$ 5,00: abaixo disso o boleto não sai.").max(100_000_000),
  /** Nulo no pacote em tokens (migration 9054). */
  ia_usd_cents: z.number().int().min(100, "O pacote libera no mínimo US$ 1,00 de IA.").max(INT4_MAX).nullable(),
  /** Migration 9054: tokens do pacote, para planos com franquia em tokens. Nulo = pacote em dólar. */
  tokens: z.number().int().min(1_000, "O pacote libera no mínimo 1.000 tokens.").max(Number.MAX_SAFE_INTEGER).nullable(),
  /** Migration 9067: o plano dono do pacote. Nulo = todo plano sem pacote próprio. */
  plano_id: z.string().uuid().nullable(),
};

export const novoPacoteDeCreditoSchema = z
  .strictObject({
    nome: camposDoPacote.nome,
    preco_cents: camposDoPacote.preco_cents,
    ia_usd_cents: camposDoPacote.ia_usd_cents.optional(),
    tokens: camposDoPacote.tokens.optional(),
    plano_id: camposDoPacote.plano_id.optional(),
  })
  .refine(
    (v) => (v.ia_usd_cents ?? null) !== null || (v.tokens ?? null) !== null,
    "Informe quanto o pacote libera: em dólar (planos em dólar) ou em tokens (planos em tokens).",
  );

export const edicaoDoPacoteDeCreditoSchema = z
  .strictObject({ ...camposDoPacote, arquivado: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, "Nada para mudar.");

export const cortesiaDeCreditoSchema = z.strictObject({
  organization_id: z.string().uuid(),
  ia_usd_cents: z.number().int().min(100).max(INT4_MAX),
  motivo: z.string().trim().min(3).max(300),
});
