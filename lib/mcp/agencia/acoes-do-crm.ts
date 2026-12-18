/**
 * PC-087 · as rotas do CRM que `crm_executar_acao` alcança, para
 * `crm_listar_acoes`. O JSON é gerado por `scripts/gerar-acoes-do-crm.ts`
 * (o build não leva o código das rotas) e conferido por
 * `acoes-do-crm.test.ts` contra a pasta `app/api/v1`.
 */
import lista from "./acoes-do-crm.json";

export interface AcaoDoCrm {
  caminho: string;
  metodos: string[];
}

export const ACOES_DO_CRM: readonly AcaoDoCrm[] = lista as AcaoDoCrm[];

/** Teto de linhas por resposta: filtro largo demais pede um filtro mais fino. */
export const TETO_DE_ACOES = 150;

export interface ListaDeAcoes {
  total: number;
  /** Sem filtro: os grupos (1º segmento depois de /api/v1) e quantas rotas cada um tem. */
  grupos?: Array<{ grupo: string; rotas: number }>;
  acoes?: readonly AcaoDoCrm[];
  cortada?: boolean;
}

export function filtrarAcoes(acoes: readonly AcaoDoCrm[], filtro: string): ListaDeAcoes {
  const termo = filtro.trim().toLowerCase();
  if (!termo) {
    const contagem = new Map<string, number>();
    for (const a of acoes) {
      const grupo = a.caminho.split("/")[3] ?? "";
      contagem.set(grupo, (contagem.get(grupo) ?? 0) + 1);
    }
    return {
      total: acoes.length,
      grupos: [...contagem].map(([grupo, rotas]) => ({ grupo, rotas })),
    };
  }
  const achadas = acoes.filter((a) => a.caminho.toLowerCase().includes(termo));
  return {
    total: achadas.length,
    acoes: achadas.slice(0, TETO_DE_ACOES),
    ...(achadas.length > TETO_DE_ACOES ? { cortada: true } : {}),
  };
}
