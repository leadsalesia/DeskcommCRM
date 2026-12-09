/**
 * Régua anti-regressão do PC-072: o WAHA guarda a mídia baixada no volume
 * `waha-media` e por 24 h, não no padrão dele (/tmp/whatsapp-files, apagada
 * 180 s depois — src/core/media/local/MediaLocalStorageConfig.ts do WAHA).
 *
 * No padrão, basta a fila de mídia do CRM chegar ao arquivo depois de 3 min
 * (lote de reconexão, banco lento, worker parado) para a mídia do lead virar
 * "indisponível" para sempre: medido em produção em 08/12/2026, 115 mídias.
 *
 * Os nomes `WHATSAPP_FILES_FOLDER` e `WHATSAPP_FILES_LIFETIME` foram conferidos
 * na fonte do WAHA 2026.11.1 (src/core/media/local/MediaLocalStorageConfig.ts).
 * A spec 08 pedia `WAHA_FILES_*`, que o WAHA não lê, e o volume ficou vazio
 * por meses. Ao subir a versão do WAHA, confira os nomes de novo na fonte.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const COMPOSE_FILES = ["docker-compose.yml", "docker-compose.prod.yml", "docker-compose.local.yml"];

/** Só o bloco do serviço `waha`, sem as linhas de comentário. */
function servicoWaha(conteudo: string): string {
  const linhas = conteudo.split("\n");
  const inicio = linhas.findIndex((l) => /^ {2}waha:\s*$/.test(l));
  expect(inicio, "serviço waha não encontrado").toBeGreaterThanOrEqual(0);
  const fimRel = linhas.slice(inicio + 1).findIndex((l) => /^ {2}[a-z0-9_-]+:\s*$/.test(l) || /^[a-z]/.test(l));
  const fim = fimRel === -1 ? linhas.length : inicio + 1 + fimRel;
  return linhas
    .slice(inicio, fim)
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");
}

describe("WAHA guarda a mídia no volume e por 24 h (PC-072)", () => {
  for (const file of COMPOSE_FILES) {
    const waha = servicoWaha(readFileSync(path.resolve(__dirname, "../../", file), "utf8"));

    it(`${file}: a pasta de mídia do WAHA é a do volume waha-media`, () => {
      expect(waha).toMatch(/^\s+- waha-media:\/app\/\.media\s*$/m);
      expect(waha).toMatch(/^\s+WHATSAPP_FILES_FOLDER:\s*"?\/app\/\.media"?\s*$/m);
    });

    it(`${file}: a mídia vive 24 h por padrão, ajustável pelo .env`, () => {
      expect(waha).toMatch(
        /^\s+WHATSAPP_FILES_LIFETIME:\s*"\$\{WHATSAPP_FILES_LIFETIME:-86400\}"\s*$/m,
      );
    });
  }
});
