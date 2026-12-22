import type { Lead } from "@/lib/types/leads";

export interface PipelineVocabulary {
  lead?: string;
  deal?: string;
  won?: string;
  lost?: string;
  /**
   * v3 §1.4: como o funil chama o INTERESSE do lead (`custom_fields.servico`) —
   * Benefício no escritório, Procedimento na clínica, Serviço no resto. Ausente
   * = "Interesse" (`rotuloDoInteresse`).
   */
  interesse?: string;
}

export interface Pipeline {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
  description: string | null;
  is_default: boolean;
  is_archived: boolean;
  position: number;
  vocabulary: PipelineVocabulary;
  settings: Record<string, unknown>;
}

export interface Stage {
  id: string;
  organization_id: string;
  pipeline_id: string;
  name: string;
  slug: string;
  position: number;
  color: string | null;
  is_won: boolean;
  is_lost: boolean;
  is_archived: boolean;
  expected_duration_hours: number | null;
  /**
   * Probabilidade de GANHO da etapa, 0–100 (migration 0426). `null` = sem
   * calibração — a coluna do quadro só mostra a linha "ponderado" quando a
   * etapa tem número, para não exibir um zero que ninguém calibrou.
   *
   * `is_won`/`is_lost` valem 100 e 0 na regra (`lib/leads/previsao.ts`).
   */
  win_probability?: number | null;
}

/** PC-096: o que o cabeçalho da etapa mostra, contado na etapa INTEIRA pelo banco. */
export interface ResumoDaEtapa {
  total: number;
  /** A maior `position_in_stage` da etapa: quem chega entra depois dela. */
  ultima_posicao: number | null;
  /** Só moedas com algum valor. `ponderado` nulo = etapa sem chance calibrada. */
  moedas: Array<{ moeda: string; soma: number; com_valor: number; ponderado: number | null }>;
}

/** PC-096: presente só com a chave "poucos cards por etapa" ligada. */
export interface RecorteDoQuadro {
  /** `true` = `leads` traz o funil inteiro; `false` = só os mais recentes de cada etapa. */
  completo: boolean;
  etapas: Record<string, ResumoDaEtapa>;
  /** As opções dos filtros, do funil inteiro (e não dos cards à vista). */
  tags_do_negocio: string[];
  marcadores: string[];
  interesses: string[];
}

export interface BoardData {
  pipeline: Pipeline;
  stages: Stage[];
  leads: Lead[];
  recorte?: RecorteDoQuadro;
}
