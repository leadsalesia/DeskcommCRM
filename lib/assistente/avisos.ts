/**
 * PC-107 — o aviso FIXO do servidor sobre um texto que cliente ou grupo vai ler.
 * A IA já é instruída a não escrever isto, mas a pessoa pode ditar o texto dela, e
 * uma automação antiga pode trazê-lo. Não bloqueia: quem responde pelo que o
 * escritório publica é o advogado (Provimento 205/2021 da OAB). Puro.
 *
 * O texto é comparado SEM acento: `\b` não vê fronteira ao lado de "ú", e "últimas
 * vagas" passaria.
 */
const SENSIVEIS: readonly RegExp[] = [
  /(?<!\bnao )\bgarant(?:o|e|em|ir|imos|ido|idos|ida|idas|ia)\b/,
  /\bcausa ganha\b/,
  /\bcerteza (?:de )?que (?:voce|vai|vamos|sera)/,
  /\b(?:voce|a gente|nos) (?:vai|vamos) (?:ganhar|conseguir|receber)\b/,
  /\b(?:sai|saira|libera|liberado|aprovado|concedido) em (?:ate )?\d+ (?:dias?|semanas?|mes(?:es)?)\b/,
  /\bdescontos?\b/,
  /\bpromocao\b/,
  /\bgratis\b/,
  /\b(?:consulta|analise|avaliacao|atendimento) gratuit[oa]\b/,
  /\b(?:ultima chance|ultimas vagas|so hoje|nao perca)\b/,
  /\b\d{1,3} ?% (?:de )?(?:chance|sucesso|exito|aprova|certeza)/,
];

/** Tira o acento sem mudar o tamanho (emoji fica como está): o trecho mostrado sai do original. */
const semAcento = (texto: string) => [...texto].map((c) => (c.length === 1 ? c.normalize("NFD")[0]!.toLowerCase() : c)).join("");

export function trechoSensivel(textos: readonly string[]): string | null {
  for (const bruto of textos) {
    const texto = bruto.normalize("NFC");
    const plano = semAcento(texto);
    for (const r of SENSIVEIS) {
      const achou = r.exec(plano);
      if (achou) return texto.slice(achou.index, achou.index + achou[0].length);
    }
  }
  return null;
}
