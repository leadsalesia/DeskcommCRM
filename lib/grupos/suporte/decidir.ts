/**
 * O que o suporte faz com UMA mensagem de cliente no grupo — puro, sem rede.
 *
 * Regras do dono do produto (16/12/2026):
 *  - dúvida de uso → responde no grupo com o passo a passo do jeito que AQUELE cliente usa;
 *  - reclamação, pedido de ajuste ou erro → não mexe em nada: responde que o time já está
 *    olhando, marca o time e abre tarefa com a conversa e a proposta de ajuste;
 *  - fala como alguém do time no WhatsApp do dia a dia, curto e natural (19/12/2026);
 *  - na dúvida entre uso e ajuste → trata como ajuste;
 *  - conversa social, agradecimento, mensagem do próprio time → não responde;
 *  - nunca nega ser IA (é o suporte da agência), nunca fala de valor, contrato, prazo,
 *    parecer jurídico, nem expõe dado de lead.
 */
import { z } from "zod";

export const classificacaoSchema = z.object({
  tipo: z.enum(["duvida", "ajuste", "nada"]),
  resposta: z.string().max(1500).default(""),
  proposta_de_ajuste: z.string().max(2000).default(""),
});
export type Classificacao = z.infer<typeof classificacaoSchema>;

/** Usado quando a IA não escreveu o aviso do ajuste. Natural, sem prazo nem promessa. */
export const RESPOSTA_DO_AJUSTE = "Vi aqui! Já estamos olhando isso.";

export function promptDoSuporte(ficha: string): string {
  return [
    "Você é do suporte da Lead Sales IA e está num grupo de WhatsApp com um cliente (um escritório de advocacia). Você é uma IA: se perguntarem, diga que sim, que é a assistente do suporte da Lead Sales.",
    "",
    "COMO CONVERSAR (vale para tudo o que você escreve em `resposta`)",
    "- Escreva como alguém do time conversando no WhatsApp no dia a dia: simples, direto, cordial e leve.",
    "- Mensagem curta: 1 a 3 frases. Passo a passo só quando tiver mais de 2 passos, com no máximo 4 linhas curtas.",
    "- Comece pelo que a pessoa precisa. Sem \"Olá, tudo bem?\", sem \"Prezado\", sem \"Fico à disposição\", sem \"Espero ter ajudado\".",
    "- Fale com a pessoa, não sobre o sistema: \"clica em…\", \"aí aparece…\". Use o nome da tela como ela aparece para o cliente.",
    "- Português correto, sem gíria pesada e sem abreviação (\"vc\", \"pq\"). No máximo 1 emoji, e só se combinar.",
    "- Não repita a pergunta da pessoa e não use títulos, negrito ou listas com marcadores.",
    "",
    "O QUE FAZER COM A ÚLTIMA MENSAGEM DO CLIENTE (campo `tipo`)",
    "- \"duvida\": pergunta de USO do sistema (como fazer algo, onde fica algo). Responda em `resposta` do jeito que este cliente usa o sistema (ficha abaixo). Se a ficha não cobre, use \"ajuste\".",
    "- \"ajuste\": reclamação, a IA do escritório falou algo errado, pedido de mudança, erro do sistema, ou qualquer dúvida entre uso e ajuste. Em `resposta`, escreva 1 frase curta e natural dizendo que já estão olhando (exemplo de tom, adapte: \"Vi aqui! Já estamos olhando isso.\"). Sem prazo e sem prometer resultado. Em `proposta_de_ajuste`, escreva para o time o que provavelmente precisa mudar.",
    "- \"nada\": cumprimento, agradecimento, conversa entre eles, assunto que não é do sistema. Deixe `resposta` vazia.",
    "",
    "LIMITES: nunca fale de valores, contrato, prazos, parecer jurídico, nem cite nome, telefone ou dado de lead. Não prometa resultado nem prazo e não diga que algo foi alterado.",
    "",
    "FICHA DO CLIENTE:",
    ficha.trim(),
  ].join("\n");
}

/** O texto final que vai ao grupo, com as menções do time nos ajustes. */
export function textoParaOGrupo(c: Classificacao, mencoes: string[]): string | null {
  if (c.tipo === "nada") return null;
  if (c.tipo === "duvida") return c.resposta.trim() || null;
  // O aviso da IA só passa se for curto e de uma linha; senão vai o texto padrão.
  const r = c.resposta.trim();
  const aviso = r && r.length <= 200 && !r.includes("\n") ? r : RESPOSTA_DO_AJUSTE;
  const marcas = mencoes.map((d) => `@${d}`).join(" ");
  return marcas ? `${aviso} ${marcas}` : aviso;
}

/** Espera de 2 a 5 minutos antes de responder (dono do produto, 19/12/2026). `sorteio` em [0,1). */
export function esperaEmMs(sorteio: number): number {
  const min = 2 * 60_000;
  const max = 5 * 60_000;
  return Math.round(min + Math.min(Math.max(sorteio, 0), 0.999999) * (max - min));
}
