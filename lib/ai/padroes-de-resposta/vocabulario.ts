/**
 * PC-073 — padrões de resposta no modelo menor: vocabulário e limites.
 *
 * Um padrão é uma situação de atendimento que se repete ("o cliente só mandou
 * oi", "respondeu sim à pergunta do roteiro", "se despediu") com o jeito de
 * responder já aprovado. Com a chave da empresa ligada, a mensagem que cai num
 * padrão LIBERADO é respondida pelo modelo menor (ponto `agent_turn_padrao`),
 * com as mesmas instruções do agente e os exemplos do padrão. Tudo o que não é
 * padrão continua no modelo do agente, como sempre.
 *
 * Arquivo puro: a migration 9050, as rotas, a tela e o turno leem daqui.
 */

/**
 * Espelha `ai_padroes_de_resposta_estado_check` (9050). Par cobrado por
 * `tests/invariants/vocabulario-banco-x-typescript.test.ts`.
 *
 *   rascunho     escrito, ainda não vale para nada
 *   observacao   em análise; NUNCA responde ao cliente (o modo sombra é a parte 3)
 *   liberado     o modelo menor responde esta situação
 *   suspenso     parado por um clique; vale na resposta seguinte
 */
export const ESTADOS_DO_PADRAO = ["rascunho", "observacao", "liberado", "suspenso"] as const;
export type EstadoDoPadrao = (typeof ESTADOS_DO_PADRAO)[number];

/** Código curto que o leitor da situação devolve (P1, H3, ABERTURA_2). Espelha o CHECK. */
export const CODIGO_DO_PADRAO_RX = /^[A-Z][A-Z0-9_]{0,23}$/;
export const MAX_NOME = 80;
export const MAX_QUANDO_VALE = 600;
export const MAX_QUANDO_NAO_VALE = 600;
/** Exemplos: pelo menos 1, no máximo 3 — "2 a 3 exemplos sem dado de lead". */
export const MIN_EXEMPLOS = 1;
export const MAX_EXEMPLOS = 3;
export const MAX_TEXTO_DO_EXEMPLO = 500;
/**
 * Teto de padrões LIBERADOS por empresa. Cada liberado entra na leitura da
 * situação de toda mensagem elegível; mais que isso deixa a leitura cara e
 * confusa. Espelha o índice/regra da rota (não há CHECK: é contagem).
 */
export const TETO_DE_LIBERADOS = 15;

/**
 * Ferramentas que um padrão pode permitir ao modelo menor, além de responder.
 * Lista FECHADA de propósito: proposta, contrato, passagem para a equipe,
 * mover etapa e agenda nunca são de padrão — se a situação pede isso, ela não é
 * padrão e o modelo do agente responde.
 */
export const FERRAMENTAS_PERMITIDAS_EM_PADRAO = ["get_lead_note", "save_lead_note"] as const;
export type FerramentaDePadrao = (typeof FERRAMENTAS_PERMITIDAS_EM_PADRAO)[number];

/** A única ferramenta de resposta do modelo menor. `send_template` nunca. */
export const FERRAMENTA_DE_RESPOSTA = "send_message";

/** A ferramenta com que o modelo menor devolve a vez ao modelo do agente. */
export const FERRAMENTA_DE_SUBIDA = "passar_ao_modelo_principal";

/**
 * Regras de elegibilidade ANTES de qualquer IA: o que nunca cai em padrão.
 * Mensagem mais longa que isto é conversa de verdade, não situação repetida.
 */
export const MAX_PALAVRAS_DA_MENSAGEM = 30;
export const MAX_CARACTERES_DA_MENSAGEM = 240;

/** 1 a cada N conversas fica inteira no modelo do agente (decisão de 08/12/2026). */
export const AMOSTRA_DO_MODELO_PRINCIPAL_A_CADA = 15;

/** Teto do laço do modelo menor: responder, no máximo uma nota, encerrar. */
export const MAX_PASSADAS_DO_PADRAO = 3;

/** Os pontos de IA desta frente (o id casa com `purpose` em `llm_calls`). */
export const PONTO_RESPOSTA_POR_PADRAO = "agent_turn_padrao";
export const PONTO_LEITURA_DA_SITUACAO = "leitura_do_padrao";

/**
 * O que vai em `llm_calls.situacao_do_padrao`, para medir cada caminho:
 *
 *   padrao:<código>             o modelo menor respondeu
 *   tentativa_subiu:<código>    a chamada do modelo menor que devolveu a vez
 *   subiu:<código>              a resposta do modelo do agente depois da subida
 *                               (ferramenta fora da lista, envio vetado, falha)
 *   tentativa_parou:<código>    a chamada do modelo menor que não respondeu, num
 *                               turno que não podia mais subir (canal tocado)
 *   amostra:<código>            caiu em padrão, mas a conversa é da amostra: o do
 *                               agente respondeu sem os exemplos
 *   fora_do_padrao              a leitura disse que não é padrão nenhum
 *   inelegivel:<motivo>         chave ligada, mas a mensagem nem foi à leitura
 *                               (mídia, longa, equipe, sem modelo no painel…)
 *
 * Nulo = chave desligada.
 */
export type SituacaoDoPadrao =
  | `padrao:${string}`
  | `tentativa_subiu:${string}`
  | `subiu:${string}`
  | `tentativa_parou:${string}`
  | `amostra:${string}`
  | "fora_do_padrao"
  | `inelegivel:${string}`;
