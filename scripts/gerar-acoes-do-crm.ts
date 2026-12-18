/**
 * PC-087 · gera `lib/mcp/agencia/acoes-do-crm.json`: a lista das rotas
 * `/api/v1/*` (e dos métodos de cada uma) que `crm_listar_acoes` mostra.
 *
 * O build de produção não leva o código-fonte das rotas, então a lista é
 * gerada aqui e versionada. `lib/mcp/agencia/acoes-do-crm.test.ts` reprova
 * quando a lista não bate com as rotas: rodou esta geração, commitou o JSON.
 *
 *   npx tsx scripts/gerar-acoes-do-crm.ts
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { motivoDaRecusa } from "../lib/mcp/agencia/caminho-da-acao";

export interface AcaoDoCrm {
  caminho: string;
  metodos: string[];
}

const METODOS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

function rotas(dir: string): string[] {
  const saida: string[] = [];
  for (const nome of readdirSync(dir).sort()) {
    const p = join(dir, nome);
    if (statSync(p).isDirectory()) saida.push(...rotas(p));
    else if (nome === "route.ts") saida.push(p);
  }
  return saida;
}

export function montarCatalogo(raiz: string): AcaoDoCrm[] {
  const base = join(raiz, "app", "api", "v1");
  const acoes: AcaoDoCrm[] = [];
  for (const arquivo of rotas(base)) {
    const pasta = relative(base, arquivo).split(sep).slice(0, -1).join("/");
    const caminho = `/api/v1/${pasta}`.replace(/\/$/, "");
    // `[id]` no lugar do id real: a recusa olha só o prefixo.
    if (motivoDaRecusa(caminho.replace(/\[[^\]]+\]/g, "x")) !== null) continue;
    const fonte = readFileSync(arquivo, "utf8");
    const metodos = METODOS.filter((m) =>
      new RegExp(`export\\s+(async\\s+)?(function|const)\\s+${m}\\b|export\\s*\\{[^}]*\\b${m}\\b`).test(fonte),
    );
    if (metodos.length > 0) acoes.push({ caminho, metodos: [...metodos] });
  }
  return acoes.sort((a, b) => a.caminho.localeCompare(b.caminho));
}

if (process.argv[1] && process.argv[1].endsWith("gerar-acoes-do-crm.ts")) {
  const raiz = process.cwd();
  const destino = join(raiz, "lib", "mcp", "agencia", "acoes-do-crm.json");
  writeFileSync(destino, `${JSON.stringify(montarCatalogo(raiz), null, 1)}\n`);
  console.info(`acoes-do-crm.json gerado em ${destino}`);
}
