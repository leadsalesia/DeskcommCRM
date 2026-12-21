/**
 * O TRABALHO DA AGÊNCIA NA AGENDA DOS GRUPOS ENTRA NA FRANQUIA (PC-092).
 *
 * Quem monta a agenda de uma organização pelo conector da agência (o usuário
 * de serviço "Agência · Claude") gasta modelo do lado de lá — ler o material,
 * escrever a postagem, subir o arquivo. Decisão do dono do produto (20/12):
 * cada AÇÃO de escrita bem-sucedida numa rota da agenda desconta um valor
 * fixo da franquia de tokens da organização, como uma resposta da IA.
 *
 * Valor fixo, não medido: o modelo que trabalha não é chamado por este
 * servidor, então não há contagem real a registrar. O custo em dólar vai zero
 * (não sai da conta de API do CRM); só a franquia de tokens é tocada.
 */
export const PONTO_AGENCIA_AGENDA = "agencia_agenda_dos_grupos";
export const TOKENS_POR_ACAO_DA_AGENCIA = 30_000;

/** A ação conta? Escrita (não GET), deu certo, e numa rota da agenda dos grupos. */
export function acaoDaAgenciaCobrada(metodo: string, caminho: string, status: number): boolean {
  const rota = caminho.split("?")[0]!;
  return metodo !== "GET" && status >= 200 && status < 300 && (rota === "/api/v1/agenda-dos-grupos" || rota.startsWith("/api/v1/agenda-dos-grupos/"));
}
