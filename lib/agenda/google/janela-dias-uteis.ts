/**
 * A LEITURA CURTA DA AGENDA DO GOOGLE (PC-079) — hoje mais os próximos N dias
 * úteis, por organização.
 *
 * ─── Por que existe ─────────────────────────────────────────────────────────
 *
 * A leitura padrão olha 90 dias à frente. Numa agenda cheia de eventos que se
 * repetem todo dia (almoço, bloco de follow-up, "indisponível"), isso dá
 * centenas de eventos por leitura, e um único evento que a leitura não sabe
 * tratar derruba a agenda inteira — a IA passa a oferecer horário em cima de
 * audiência marcada à mão. Quem atende por ligação no mesmo dia ou na mesma
 * semana não precisa de três meses: precisa que a semana esteja CERTA.
 *
 * ─── A régua da chave ───────────────────────────────────────────────────────
 *
 * Mora em `organizations.settings.agenda_google_janela_dias_uteis` (chave de
 * topo, mesmo motivo de `modelo_do_evento_agenda`: `fn_agenda_settings`
 * substitui `settings.agenda` inteiro). Um inteiro de 1 a 30. AUSENTE ou torto
 * = o comportamento de sempre (90 dias e a leitura estrita). Ler nunca lança.
 *
 * Ligada, ela muda três coisas, e só para esta organização:
 *   1. a janela lida do Google vai de agora até o fim do N-ésimo dia útil
 *      depois de hoje, no fuso da organização (seg a sex; feriado não é
 *      descontado);
 *   2. evento criado pelo CRM que aparece numa agenda onde o CRM não o
 *      registrou (movido de agenda no Google, ou lido por outra conexão) passa
 *      a OCUPAR o horário como qualquer evento do Google, em vez de abortar a
 *      leitura da agenda inteira;
 *   3. a IA só recebe horários dentro dessa janela — depois dela a agenda não
 *      foi lida, e oferecer horário ali é marcar por cima do que ninguém viu.
 *
 * ⚠️ A conta dos dias úteis existe DUAS vezes, aqui e em
 * `public.fn_agenda_google_fim_da_janela` (migration 9051), porque a janela é
 * decidida no banco (o cursor da leitura) e o recorte é feito aqui (a lista da
 * IA). As duas têm de dar o mesmo instante; o teste deste arquivo fixa os casos
 * de borda dos dois lados.
 */
import { z } from "zod";

import { instanteDe, partesNoFuso } from "@/lib/agenda/fuso";

export const CHAVE_DA_JANELA_DE_DIAS_UTEIS = "agenda_google_janela_dias_uteis";

const diasSchema = z.number().int().min(1).max(30);

/** Quantos dias úteis a organização pediu, ou `null` quando a chave está desligada. */
export function diasUteisDaJanela(settings: unknown): number | null {
  if (typeof settings !== "object" || settings === null) return null;
  const lido = diasSchema.safeParse((settings as Record<string, unknown>)[CHAVE_DA_JANELA_DE_DIAS_UTEIS]);
  return lido.success ? lido.data : null;
}

/**
 * O fim da janela: a meia-noite local que FECHA o N-ésimo dia útil depois de
 * hoje. Hoje entra sempre (mesmo sábado), e conta a partir de amanhã.
 *
 * Ex.: segunda 14/12, N = 5 → lê até o fim da segunda 21/12.
 *      sexta 18/12,   N = 5 → lê até o fim da sexta 25/12.
 */
export function fimDaJanelaDeDiasUteis(agora: Date, dias: number, fuso: string): Date {
  const hoje = partesNoFuso(agora, fuso);
  // Aritmética de calendário em UTC puro: só o DIA importa aqui, e o fuso só
  // entra no fim, ao transformar a meia-noite local em instante.
  const dia = new Date(Date.UTC(hoje.ano, hoje.mes - 1, hoje.dia));
  let contados = 0;
  while (contados < dias) {
    dia.setUTCDate(dia.getUTCDate() + 1);
    const semana = dia.getUTCDay(); // 0 = domingo, 6 = sábado
    if (semana !== 0 && semana !== 6) contados += 1;
  }
  dia.setUTCDate(dia.getUTCDate() + 1);
  return instanteDe(
    { ano: dia.getUTCFullYear(), mes: dia.getUTCMonth() + 1, dia: dia.getUTCDate(), hora: 0 },
    fuso,
  );
}
