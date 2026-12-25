/**
 * PC-107 — a PRÉVIA que a pessoa confirma, montada pelo SERVIDOR a partir da ação
 * já resolvida. A IA nunca escreve este texto: se escrevesse, a tela poderia
 * dizer uma coisa e o CRM fazer outra. Puro.
 *
 * Regra do dono (25/12/2026): antes de fazer qualquer coisa, mostrar o que vai
 * ser escrito e perguntar. Por isso `mensagens` leva o texto EXATO que sai.
 */
import type { AcaoPronta } from "./acoes";
import { trechoSensivel } from "./avisos";

export interface Desenho {
  titulo: string;
  linhas: Array<{ rotulo: string; texto: string }>;
  /** O texto exato que alguém de fora (cliente ou grupo) vai receber. */
  mensagens: string[];
  opcoes: string[];
  /** Quantas pessoas, cards ou vezes a mudança alcança — só com número medido. */
  alcance: string | null;
  avisos: string[];
  pergunta: string;
  da_para_desfazer: boolean;
}

/** O que só o banco sabe (`medir`, em `servidor.ts`). Ausente ou nulo = não foi medido. */
export interface Medido {
  /** Quantas vezes o gatilho aconteceu em 7 dias. */
  vezes?: number | null;
  /** Cards que já cumprem o gatilho de tempo e entram todos na primeira rodada. */
  de_uma_vez?: { n: number; ou_mais: boolean } | null;
}

type T = (texto: string) => string;

/** `{{nome}}` não diz nada a um leigo: a prévia mostra onde o nome entra. */
const comNome = (texto: string, t: T) =>
  texto.replaceAll("{{primeiro_nome}}", t("[primeiro nome da pessoa]")).replaceAll("{{nome}}", t("[nome da pessoa]"));

const comNumero = (frase: string, n: number | string) => frase.replace("{n}", String(n));

export function desenhar(acao: AcaoPronta, t: T, medido: Medido = {}): Desenho {
  const d = corpo(acao, t);
  const deUmaVez = medido.de_uma_vez;
  if (typeof medido.vezes === "number") d.alcance = comNumero(t("Nos últimos 7 dias isso aconteceu {n} vezes."), medido.vezes);
  if (deUmaVez && deUmaVez.n > 0) {
    const n = deUmaVez.ou_mais ? `${deUmaVez.n} ${t("ou mais")}` : deUmaVez.n;
    d.avisos.unshift(comNumero(t("Cards que já estão parados assim: {n}. Todos entram de uma vez, na primeira hora."), n));
  }
  const trecho = trechoSensivel([...d.mensagens, ...d.opcoes]);
  if (trecho) {
    d.avisos.unshift(
      t("O texto diz “{trecho}”. A OAB não permite prometer resultado ou prazo, oferecer desconto nem apressar a pessoa. Confira com o advogado responsável antes de confirmar.").replace("{trecho}", trecho),
    );
  }
  return d;
}

function corpo(acao: AcaoPronta, t: T): Desenho {
  const base = { mensagens: [] as string[], opcoes: [] as string[], alcance: null, avisos: [] as string[], da_para_desfazer: true };
  switch (acao.tipo) {
    case "criar_automacao": {
      const mensagens = acao.rotulos.faz.flatMap((p) => (p.mensagem ? [comNome(p.mensagem, t)] : []));
      return {
        ...base,
        titulo: t("Vai funcionar assim"),
        linhas: [
          { rotulo: t("Quando"), texto: acao.rotulos.quando },
          ...(acao.rotulos.vale_para ? [{ rotulo: t("Vale para"), texto: acao.rotulos.vale_para }] : []),
          ...acao.rotulos.faz.map((p) => ({ rotulo: t("Eu faço"), texto: p.destaque ? `${p.frase} ${p.destaque}` : p.frase })),
        ],
        mensagens,
        avisos: mensagens.length > 0 ? [t("Depois de ligada, a mensagem sai sozinha para cada pessoa. O que já foi enviado não volta.")] : [],
        pergunta: t("Você quer que a automação faça isso, está confirmado?"),
      };
    }
    case "ligar_automacao":
      return {
        ...base,
        titulo: acao.ligar ? t("Ligar uma automação") : t("Desligar uma automação"),
        linhas: [{ rotulo: t("Automação"), texto: acao.nome }, ...acao.descricao.linhas],
        mensagens: acao.ligar ? acao.descricao.mensagens.map((m) => comNome(m, t)) : [],
        avisos: [
          ...(acao.ligar && acao.descricao.incompleta ? [t("Parte do que ela faz não cabe aqui. Abra a automação na tela e confira antes de ligar.")] : []),
          ...(acao.ligar && acao.descricao.fala_com_cliente
            ? [t("Depois de ligada, a mensagem sai sozinha para cada pessoa. O que já foi enviado não volta.")]
            : []),
        ],
        pergunta: acao.ligar ? t("Posso ligar?") : t("Posso desligar?"),
      };
    case "mover_card":
      return {
        ...base,
        titulo: t("Mover um card"),
        linhas: [
          { rotulo: t("Card"), texto: acao.card },
          { rotulo: t("De"), texto: acao.de.nome },
          { rotulo: t("Para"), texto: acao.para.nome },
        ],
        avisos: [
          ...(acao.para.fecha === "ganho" ? [t("Esta etapa fecha o negócio como ganho.")] : []),
          t("Se você tem automação ligada para essa etapa, ela também vai rodar."),
        ],
        pergunta: t("Posso mover?"),
      };
    case "mudar_card":
      return {
        ...base,
        titulo: t("Mudar um card"),
        linhas: [
          { rotulo: t("Card"), texto: acao.card },
          ...acao.linhas.map((l) => ({ rotulo: l.campo, texto: l.de ? `${l.de} → ${l.para || t("vazio")}` : l.para || t("vazio") })),
        ],
        pergunta: t("Está certo assim?"),
      };
    case "criar_tarefa":
      return {
        ...base,
        titulo: t("Criar uma tarefa"),
        linhas: [
          { rotulo: t("Tarefa"), texto: acao.corpo.title },
          { rotulo: t("Para"), texto: acao.para },
          ...(acao.prazo ? [{ rotulo: t("Prazo"), texto: acao.prazo }] : []),
          ...(acao.card ? [{ rotulo: t("Card"), texto: acao.card }] : []),
          ...(acao.corpo.description ? [{ rotulo: t("Detalhes"), texto: acao.corpo.description }] : []),
        ],
        pergunta: t("Posso criar?"),
      };
    case "postar_no_grupo":
      return {
        ...base,
        titulo: acao.enquete ? t("Programar uma enquete") : t("Programar uma mensagem no grupo"),
        linhas: [
          { rotulo: acao.grupos.length > 1 ? t("Grupos") : t("Grupo"), texto: acao.grupos.join(", ") },
          { rotulo: acao.repete ? t("Primeira vez") : t("Quando"), texto: acao.quando },
          ...(acao.repete
            ? [
                { rotulo: t("Repete"), texto: acao.repete.dias },
                { rotulo: t("Até"), texto: `${acao.repete.ate} (${comNumero(t("{n} vezes em cada grupo"), acao.repete.vezes)})` },
              ]
            : []),
          ...(acao.marcar_todos ? [{ rotulo: t("Marca"), texto: t("todos do grupo") }] : []),
        ],
        mensagens: acao.texto ? [acao.texto] : acao.enquete ? [acao.enquete.pergunta] : [],
        opcoes: acao.enquete?.opcoes ?? [],
        avisos: [
          ...(acao.chamam.length > 0
            ? [t("Esta enquete é da campanha: quem votar em {opcoes} pode receber mensagem no privado.").replace("{opcoes}", acao.chamam.map((o) => `“${o}”`).join(", "))]
            : []),
          ...(acao.repete ? [t("A repetição vai no máximo 60 dias à frente. Depois disso, peça de novo.")] : []),
          t("Dá para cancelar até a hora de sair. Depois de enviada, não volta."),
        ],
        pergunta: acao.enquete ? t("Vou mandar esta enquete no grupo, você confirma?") : t("Vou mandar esta mensagem no grupo, você confirma?"),
      };
    case "fechar_agenda":
      return {
        ...base,
        titulo: t("Fechar a agenda"),
        linhas: [
          { rotulo: t("Agenda"), texto: acao.pessoa },
          { rotulo: t("Dia"), texto: acao.dia },
          { rotulo: t("Fechada"), texto: acao.horario },
          ...(acao.corpo.reason ? [{ rotulo: t("Motivo"), texto: acao.corpo.reason }] : []),
        ],
        avisos: acao.marcados > 0 ? [comNumero(t("Já existem {n} compromissos nesse dia. Eles continuam marcados."), acao.marcados)] : [],
        pergunta: t("Posso fechar?"),
      };
    case "chamar_o_time":
      return {
        ...base,
        titulo: t("Pedido para o nosso time"),
        linhas: [
          { rotulo: t("Você precisa"), texto: acao.resumo },
          ...(acao.eu_faco ? [{ rotulo: t("Eu faço agora"), texto: acao.eu_faco }] : []),
          { rotulo: t("O time faz sob medida"), texto: acao.time_faz },
        ],
        avisos: [t("Mandar o pedido não tem custo. O time responde com valor e prazo antes de começar.")],
        pergunta: t("Posso mandar este pedido?"),
      };
  }
}
