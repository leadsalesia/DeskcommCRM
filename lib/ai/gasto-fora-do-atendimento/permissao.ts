/**
 * PC-104 — quem gasta IA fora do atendimento com a chave ligada: o administrador
 * da INSTALAÇÃO com escrita, inclusive em acompanhamento com acesso total — é
 * quem paga o crédito (`lib/auth/administra-a-instalacao.ts`).
 *
 * LIGAR e DESLIGAR a chave segue a regra mais estreita, `ehAdminDaInstalacao`:
 * fora de acompanhamento, como as chaves vizinhas da mesma tela.
 */
export { administraAInstalacao as podeGastarForaDoAtendimento } from "@/lib/auth/administra-a-instalacao";
