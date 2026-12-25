/**
 * PC-107 — o aviso FIXO do servidor sobre um texto que cliente ou grupo vai ler.
 * A IA já é instruída a não escrever isto, mas a pessoa pode ditar o texto dela, e
 * uma automação antiga pode trazê-lo. Não bloqueia: quem responde pelo que o
 * escritório publica é o advogado (Provimento 205/2021 da OAB). Puro.
 */
const SENSIVEIS: readonly RegExp[] = [
  /(?<!n[aã]o )\bgarant(?:o|imos|ido|ida|idos|idas|ia)\b/iu,
  /\bcausa ganha\b/iu,
  /\b(?:com )?certeza (?:de )?que (?:voc[eê]|vai|vamos|ser[aá])/iu,
  /\b(?:voc[eê]|a gente|n[oó]s) (?:vai|vamos) (?:ganhar|conseguir|receber)\b/iu,
  /\b(?:sai|sair[aá]|libera|liberado|aprovado|concedido) em (?:at[eé] )?\d+ (?:dias?|semanas?|mes(?:es)?)\b/iu,
  /\bdescontos?\b/iu,
  /\bpromo[cç][aã]o\b/iu,
  /\b(?:[uú]ltima chance|[uú]ltimas vagas|s[oó] hoje|n[aã]o perca)\b/iu,
  /\b\d{1,3} ?% (?:de )?(?:chance|sucesso|aprova)/iu,
];

export function trechoSensivel(textos: readonly string[]): string | null {
  for (const texto of textos) {
    for (const r of SENSIVEIS) {
      const achou = r.exec(texto);
      if (achou) return achou[0].trim();
    }
  }
  return null;
}
