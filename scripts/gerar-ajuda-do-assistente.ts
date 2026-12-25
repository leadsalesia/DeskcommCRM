/**
 * PC-107 — gera `lib/assistente/ajuda-do-produto.json`, o que o assistente
 * interno sabe do produto, a partir do guia de operação que já existe em
 * `.agents/skills/deskcomm-operacao/references/funcionalidades/`. Uma fonte só:
 * quem documenta a função no guia ensina o assistente.
 *
 * Só entram os arquivos do dia a dia do escritório. Administração da plataforma
 * e o que só existe por API ficam fora.
 *
 *   npx tsx scripts/gerar-ajuda-do-assistente.ts
 *
 * `tests/unit/assistente-ajuda.test.ts` reprova quando o JSON ficou para trás.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RAIZ = join(__dirname, "..");
const PASTA = join(RAIZ, ".agents/skills/deskcomm-operacao/references/funcionalidades");
const ARQUIVOS = ["atendimento", "crm", "ia", "canais", "analise", "organizacao"];
/** Telas de quem administra a instalação ou de assunto que o assistente não abre. */
const FORA = /API Tokens|Audit Log|Credenciais|Provedores|Trunk SIP|Servidor MCP/i;

export interface TopicoDeAjuda {
  onde: string;
  titulo: string;
  texto: string;
}

export function topicosDoGuia(): TopicoDeAjuda[] {
  const topicos: TopicoDeAjuda[] = [];
  for (const arquivo of ARQUIVOS) {
    let onde = "";
    for (const linha of readFileSync(join(PASTA, `${arquivo}.md`), "utf8").split("\n")) {
      if (linha.startsWith("### ")) onde = linha.slice(4).trim();
      const m = /^- \*\*(.+?)\*\* — (.+)$/.exec(linha);
      if (!m || !onde || FORA.test(onde)) continue;
      const texto = m[2]!.replace(/\s*_\(desde .*?\)_\s*$/, "").trim();
      topicos.push({ onde, titulo: m[1]!, texto });
    }
  }
  return topicos;
}

if (process.argv[1]?.endsWith("gerar-ajuda-do-assistente.ts")) {
  const topicos = topicosDoGuia();
  writeFileSync(join(RAIZ, "lib/assistente/ajuda-do-produto.json"), `${JSON.stringify(topicos, null, 1)}\n`);
  console.info(`${topicos.length} tópicos`);
}
