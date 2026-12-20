/**
 * PC-091 — a abertura garantida no primeiro contato.
 *
 * Arquivo puro (sem banco): a decisão e a frase da hora. Quem lê o banco e
 * envia é o adapter do canal, no envio da bolha.
 *
 * A regra:
 *  - a chave do áudio pronto (`ligado`) E a da abertura (`abertura.ligada`)
 *    estão ligadas;
 *  - o job é o turno de atendimento de uma mensagem que chegou (`inbound_turn`);
 *  - é a 1ª bolha do turno (seq 1), de texto livre;
 *  - o lead é NOVO: nenhuma mensagem do escritório para ele antes deste turno,
 *    por nenhum caminho (IA, equipe, automação, diálogo do canal). Quem
 *    respondeu a uma retomada ou veio de enquete já recebeu algo e fica de fora.
 *
 * Aí o TEXTO da bolha é trocado pela frase da hora, a que tem fala gravada, e a
 * bolha segue o caminho do áudio pronto: com `so_audio` (PC-090) o lead recebe
 * só a nota de voz, e o texto fica no CRM. Sem a fala gravada e ativa, nada
 * muda: sai o texto do modelo.
 */
import type { ConfigAudioPronto } from "@/lib/voz/config";

export type PeriodoDoDia = "manha" | "tarde" | "noite";

/** Fuso quando a organização não tem um válido. */
export const FUSO_PADRAO_DA_ABERTURA = "America/Sao_Paulo";

/** Manhã até 11h59, tarde até 17h59, noite depois — na hora local do fuso. */
export function periodoDoDia(agora: Date, fuso: string): PeriodoDoDia {
  let hora: number;
  try {
    hora = Number(
      new Intl.DateTimeFormat("en-US", { timeZone: fuso, hour: "numeric", hourCycle: "h23" }).format(agora),
    );
  } catch {
    hora = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: FUSO_PADRAO_DA_ABERTURA,
        hour: "numeric",
        hourCycle: "h23",
      }).format(agora),
    );
  }
  if (hora < 12) return "manha";
  if (hora < 18) return "tarde";
  return "noite";
}

/** A frase da abertura para agora, ou `null` quando a abertura está desligada. */
export function fraseDaAbertura(cfg: ConfigAudioPronto, agora: Date, fuso: string): string | null {
  if (!cfg.ligado || !cfg.abertura?.ligada) return null;
  return cfg.abertura[periodoDoDia(agora, fuso)];
}

export interface BolhaDaAbertura {
  seq: number;
  body: string;
  template?: unknown;
  media?: unknown;
}

/** Os jobs em que a abertura troca a bolha: só a resposta à mensagem que chegou. */
export const JOBS_DA_ABERTURA: readonly string[] = ["inbound_turn"];

/** A parte da decisão que não precisa de banco. */
export function bolhaPodeSerAbertura(b: BolhaDaAbertura, kindDoJob: string): boolean {
  return (
    JOBS_DA_ABERTURA.includes(kindDoJob) &&
    b.seq === 1 &&
    !b.template &&
    !b.media &&
    b.body.trim().length > 0
  );
}
