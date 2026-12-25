/**
 * PC-107 — o que o assistente responde sobre o USO do CRM. Puro.
 *
 * Duas fontes: as telas que ESTA pessoa enxerga (o mesmo catálogo do menu) e os
 * recursos descritos no guia de operação (`ajuda-do-produto.json`, gerado por
 * `scripts/gerar-ajuda-do-assistente.ts`). Tela que o papel não abre não aparece:
 * mandar a pessoa para uma porta fechada é pior que dizer que não sabe.
 */
import { NAV_CATALOG, type NavMetadata } from "@/lib/navigation/catalogo";

import GUIA from "./ajuda-do-produto.json";

const VAZIAS = new Set(
  "a o as os um uma de do da dos das no na nos nas em por para pra com sem que qual quais como onde quando quem eu meu minha voce vc me se ser esta e ou ao faco fazer faz quero posso consigo ver tem ter isso esse essa".split(" "),
);

export function palavras(texto: string): string[] {
  const limpas = texto
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((p) => p.length > 2 && !VAZIAS.has(p));
  return [...new Set(limpas)];
}

/** Compara pelo começo da palavra: "enquetes" acha "enquete", "etiqueta" acha "etiquetas". */
function pontos(busca: string[], campos: Array<[string, number]>): number {
  let total = 0;
  for (const b of busca) {
    const raiz = b.slice(0, Math.max(4, b.length - 2));
    for (const [texto, peso] of campos) {
      if (palavras(texto).some((p) => p.startsWith(raiz) || b.startsWith(p.slice(0, Math.max(4, p.length - 2))))) total += peso;
    }
  }
  return total;
}

export interface Ajuda {
  telas: Array<{ nome: string; caminho: string; serve_para: string }>;
  recursos: Array<{ onde: string; titulo: string; texto: string }>;
}

/** Assunto de quem cuida do servidor. A pessoa do escritório não mexe nisso, e o assistente não fala disso. */
const DO_SERVIDOR = /\.env|\bvps\b|\bapi\b|webhook|token|\bchaves?\b|docker|supabase|\bcron\b|migration|instala[cç][aã]o|\bservidor\b|\.(?:log|sh)\b/i;
const simples = (s: string) => palavras(s).join(" ");

/** O recurso mora numa tela que ESTA pessoa não abre? (`onde` = "Atendimento → Agenda".) */
function moraEmTelaFechada(onde: string, abertas: ReadonlySet<string>): boolean {
  const partes = onde.split(/[→›>]/).map(simples).filter(Boolean);
  const telas = NAV_CATALOG.map((d) => simples(d.label)).filter((n) => partes.includes(n));
  return telas.length > 0 && !telas.some((n) => abertas.has(n));
}

export function buscarAjuda(assunto: string, telasVisiveis: readonly NavMetadata[]): Ajuda {
  const busca = palavras(assunto);
  const abertas = new Set(telasVisiveis.map((d) => simples(d.label)));
  const doEscritorio = GUIA.filter((g) => !DO_SERVIDOR.test(`${g.onde} ${g.titulo} ${g.texto}`) && !moraEmTelaFechada(g.onde, abertas));
  const melhores = <X,>(itens: readonly X[], nota: (x: X) => number, quantos: number) =>
    itens
      .map((x) => ({ x, n: nota(x) }))
      .filter((r) => r.n > 0)
      .sort((a, b) => b.n - a.n)
      .slice(0, quantos)
      .map((r) => r.x);
  return {
    telas: melhores(telasVisiveis, (d) => pontos(busca, [[d.label, 3], [d.description, 1], [d.section ?? "", 1]]), 4).map((d) => ({
      nome: d.label,
      caminho: d.href,
      serve_para: d.description,
    })),
    recursos: melhores(doEscritorio, (g) => pontos(busca, [[g.titulo, 3], [g.onde, 2], [g.texto, 1]]), 6),
  };
}
