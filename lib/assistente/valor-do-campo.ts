/**
 * PC-107 — o valor de um campo do card, do jeito que a pessoa escreve ("5.000",
 * "25/12/2026", "sim") para o jeito que a ficha guarda, e de volta para a prévia. O que não dá para ler com certeza é recusado: a prévia mostra o valor já
 * convertido, então o que a pessoa confirma é o que fica gravado. Puro.
 */
import { valorCanonico, type OpcaoPesquisavel } from "@/lib/leads/campos-pesquisaveis";

import type { CampoDoContexto } from "./contexto";

export type Lido = { ok: true; valor: unknown } | { ok: false; erro: string };

/** "1.500,50", "1500.50", "5.000" e "10,5". Um ponto só com três casas é milhar, como se escreve aqui. */
export function numeroDoTexto(texto: string): number | null {
  const s = texto.replace(/^R\$\s*/i, "").replace(/\s/g, "");
  if (!/^-?\d[\d.,]*$/.test(s)) return null;
  const virgula = s.lastIndexOf(",");
  const ponto = s.lastIndexOf(".");
  const milhar = (sep: "." | ",") => new RegExp(`^-?\\d{1,3}(\\${sep}\\d{3})+$`);
  if (virgula >= 0 && ponto >= 0) {
    const [decimal, outro] = virgula > ponto ? ([",", "."] as const) : ([".", ","] as const);
    const corte = s.lastIndexOf(decimal);
    if (s.indexOf(decimal) !== corte || !milhar(outro).test(s.slice(0, corte))) return null;
    return Number(`${s.slice(0, corte).split(outro).join("")}.${s.slice(corte + 1)}`);
  }
  if (virgula >= 0) return s.indexOf(",") === virgula ? Number(s.replace(",", ".")) : milhar(",").test(s) ? Number(s.replace(/,/g, "")) : null;
  if (ponto >= 0) return milhar(".").test(s) ? Number(s.replace(/\./g, "")) : s.indexOf(".") === ponto ? Number(s) : null;
  return Number(s);
}

function dataDoTexto(texto: string): string | null {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(texto);
  const br = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(texto);
  const [ano, mes, dia] = iso ? [iso[1], iso[2], iso[3]].map(Number) : br ? [br[3], br[2], br[1]].map(Number) : [0, 0, 0];
  const d = new Date(Date.UTC(ano!, mes! - 1, dia));
  if (!ano || d.getUTCFullYear() !== ano || d.getUTCMonth() !== mes! - 1 || d.getUTCDate() !== dia) return null;
  return d.toISOString().slice(0, 10);
}

const SIM = /^(sim|s|true|verdadeiro|1|yes)$/i;
const NAO = /^(n[aã]o|n|false|falso|0|no)$/i;

/** Em branco esvazia o campo (`null`), como a ficha faz. */
export function lerValor(campo: CampoDoContexto, bruto: string): Lido {
  const texto = bruto.trim();
  if (!texto) return { ok: true, valor: null };
  const erro = (como: string): Lido => ({ ok: false, erro: `${campo.nome} precisa ser ${como}. Pergunte à pessoa.` });
  switch (campo.tipo) {
    case "number":
    case "currency": {
      const n = numeroDoTexto(texto);
      if (n === null || !Number.isFinite(n)) return erro("um número");
      return { ok: true, valor: campo.tipo === "currency" ? Math.round(n * 100) / 100 : n };
    }
    case "date": {
      const d = dataDoTexto(texto);
      return d ? { ok: true, valor: d } : erro("uma data, dia/mês/ano com quatro números no ano");
    }
    case "boolean":
      return SIM.test(texto) ? { ok: true, valor: true } : NAO.test(texto) ? { ok: true, valor: false } : erro("sim ou não");
    case "multiselect": {
      const valores = opcoesDoTexto(campo.opcoes, texto);
      if (!valores) return erro(`uma ou mais destas opções: ${nomes(campo.opcoes)}`);
      return { ok: true, valor: [...new Set(valores)] };
    }
    case "select":
    case "searchable_select": {
      const v = valorCanonico(campo.opcoes, texto);
      if (v !== null) return { ok: true, valor: v };
      return campo.aceita_novo ? { ok: true, valor: texto } : erro(`uma destas opções: ${nomes(campo.opcoes)}`);
    }
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(texto) ? { ok: true, valor: texto } : erro("um e-mail");
    default:
      return { ok: true, valor: texto };
  }
}

/** Separa por vírgula, mas uma opção pode ter vírgula no nome: vale sempre a mais comprida que casar. */
function opcoesDoTexto(opcoes: readonly OpcaoPesquisavel[], texto: string): string[] | null {
  const achadas: string[] = [];
  for (const linha of texto.split(/[;\n]/)) {
    let partes = linha.split(",").map((x) => x.trim()).filter(Boolean);
    while (partes.length > 0) {
      let n = partes.length;
      let v: string | null = null;
      while (n > 0 && (v = valorCanonico([...opcoes], partes.slice(0, n).join(", "))) === null) n--;
      if (v === null) return null;
      achadas.push(v);
      partes = partes.slice(n);
    }
  }
  return achadas;
}

const nomes = (opcoes: readonly OpcaoPesquisavel[]) => opcoes.slice(0, 20).map((o) => o.label).join(", ");

/** Como a pessoa lê o valor guardado. `""` = vazio. */
export function mostrarValor(campo: CampoDoContexto, valor: unknown, t: (s: string) => string): string {
  if (valor === null || valor === undefined || valor === "" || (Array.isArray(valor) && valor.length === 0)) return "";
  const rotulo = (v: unknown) => campo.opcoes.find((o) => o.value === v)?.label ?? String(v);
  if (typeof valor === "boolean") return valor ? t("Sim") : t("Não");
  if (Array.isArray(valor)) return valor.map(rotulo).join(", ");
  if (campo.tipo === "currency" && Number.isFinite(Number(valor))) {
    return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(valor)).replace(/\u00a0/g, " ");
  }
  if (campo.tipo === "number" && typeof valor === "number") return new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 10 }).format(valor);
  const iso = campo.tipo === "date" ? /^(\d{4})-(\d{2})-(\d{2})/.exec(String(valor)) : null;
  if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
  return rotulo(valor);
}

const COMO: Record<string, string> = {
  number: "número",
  currency: "valor em reais",
  date: "data dia/mês/ano",
  boolean: "sim ou não",
  multiselect: "uma ou mais opções, separadas por vírgula",
  email: "e-mail",
  phone: "telefone",
  url: "link",
};
/** O que a IA precisa saber para preencher certo. */
export function descreverCampo(campo: CampoDoContexto): string {
  const partes = [COMO[campo.tipo], campo.opcoes.length ? `opções: ${campo.opcoes.slice(0, 12).map((o) => o.label).join(", ")}` : null].filter(Boolean);
  return partes.length ? `${campo.nome} (${partes.join("; ")})` : campo.nome;
}
