import { env } from "@/lib/env";

/**
 * O segredo do servidor de onde sai a chave do HMAC do telefone
 * (`hashDoTelefone`). É o `INTERNAL_SECRET` que toda instalação já tem: nada
 * novo no `.env`. Trocar o segredo faz a mesma pessoa poder ser abordada de
 * novo (o HMAC muda) — o defeito é de "uma vez a mais", nunca de vazamento.
 */
export function segredoDoServidor(): string {
  return env.INTERNAL_SECRET;
}
