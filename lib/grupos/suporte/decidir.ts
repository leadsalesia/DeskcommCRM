/**
 * O que o suporte faz com UMA mensagem de cliente no grupo — puro, sem rede.
 *
 * Regras do dono do produto (16/12/2026):
 *  - dúvida de uso → responde no grupo com o passo a passo do jeito que AQUELE cliente usa;
 *  - reclamação, pedido de ajuste ou erro → não mexe em nada: responde que o time já está
 *    atuando, marca o time e abre tarefa com a conversa e a proposta de ajuste;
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

export const RESPOSTA_DO_AJUSTE = "Recebemos! Nosso time já está atuando nisso e vai resolver.";

export function promptDoSuporte(ficha: string): string {
  return [
    "Você é o suporte da Lead Sales IA num grupo de WhatsApp com um cliente (escritório de advocacia).",
    "Leia a última mensagem do cliente e classifique em `tipo`:",
    "- \"duvida\": pergunta de USO do sistema (como fazer algo, onde fica algo). Escreva em `resposta` o passo a passo curto, em português simples, do jeito que este cliente usa o sistema (ficha abaixo). Se a ficha não cobre, diga que o time vai orientar e use \"ajuste\".",
    "- \"ajuste\": reclamação, a IA do escritório falou algo errado, pedido de mudança, erro do sistema, ou qualquer dúvida entre uso e ajuste. Deixe `resposta` vazia e escreva em `proposta_de_ajuste` o que provavelmente precisa mudar (para o time).",
    "- \"nada\": cumprimento, agradecimento, conversa entre eles, assunto que não é do sistema.",
    "Regras: se perguntarem se você é IA, não negue — você é o suporte da Lead Sales. Nunca fale de valores, contrato, prazos, parecer jurídico, nem cite nome, telefone ou dado de lead. Sem promessas.",
    "",
    "FICHA DO CLIENTE:",
    ficha.trim(),
  ].join("\n");
}

/** O texto final que vai ao grupo, com as menções do time nos ajustes. */
export function textoParaOGrupo(c: Classificacao, mencoes: string[]): string | null {
  if (c.tipo === "nada") return null;
  if (c.tipo === "duvida") return c.resposta.trim() || null;
  const marcas = mencoes.map((d) => `@${d}`).join(" ");
  return marcas ? `${RESPOSTA_DO_AJUSTE} ${marcas}` : RESPOSTA_DO_AJUSTE;
}

/** Espera de 2 a 5 minutos antes de responder (dono do produto, 19/12/2026). `sorteio` em [0,1). */
export function esperaEmMs(sorteio: number): number {
  const min = 2 * 60_000;
  const max = 5 * 60_000;
  return Math.round(min + Math.min(Math.max(sorteio, 0), 0.999999) * (max - min));
}
