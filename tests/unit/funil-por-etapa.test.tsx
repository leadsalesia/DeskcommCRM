import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useMemo, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PC-096 — O FUNIL ABRE COM 15 CARDS POR ETAPA.
 *
 * O que não pode acontecer, e é o que este arquivo mede:
 *  - com a chave desligada, QUALQUER diferença no quadro ou na URL;
 *  - o cabeçalho dizer 15 quando a etapa tem 300;
 *  - filtro, busca ou exportação responderem só sobre os cards à vista;
 *  - card arrastado cair na posição de um card que a tela não mostra.
 */
const { get, post, toastInfo } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), toastInfo: vi.fn() }));
let soltar: ((r: unknown) => void) | undefined;
vi.mock("@hello-pangea/dnd", () => ({
  DragDropContext: (p: { onDragEnd: (r: unknown) => void; children: React.ReactNode }) => {
    soltar = p.onDragEnd;
    return <div>{p.children}</div>;
  },
  Droppable: ({ children }: { children: (p: unknown, s: unknown) => React.ReactNode }) =>
    children({ innerRef: () => {}, droppableProps: {}, placeholder: null }, { isDraggingOver: false }),
}));
vi.mock("@/components/kanban/KanbanCard", () => ({
  KanbanCard: ({ lead }: { lead: { id: string } }) => <div data-testid="card">{lead.id}</div>,
}));
vi.mock("@/lib/kanban/card-state", () => ({ buildCardInput: () => ({}) }));
vi.mock("@/components/kanban/LeadDossier", () => ({
  LeadDossier: (p: { lead: { id: string } }) => <div data-testid="popup">{p.lead.id}</div>,
}));
vi.mock("sonner", () => ({ toast: { info: toastInfo, error: vi.fn(), success: vi.fn() } }));
vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (texto: string) => texto }));
vi.mock("@/hooks/inbox/useAssignableMembers", () => ({ useAssignableMembers: () => ({ data: [] }) }));
vi.mock("@/hooks/leads/useAtRiskLeads", () => ({ useAtRiskLeads: () => ({ data: null }) }));
vi.mock("@/hooks/leads/useReactivations", () => ({ useReactivations: () => ({ data: [] }) }));
vi.mock("@/hooks/realtime/useRealtimeChannel", () => ({
  useRealtimeChannel: () => ({ status: "SUBSCRIBED", ultimaEntrega: { current: null } }),
}));
vi.mock("@/hooks/realtime/useRefetchDeSeguranca", () => ({
  useRefetchDeSeguranca: () => ({ divergencias: 0, ultimaVerificacao: null }),
}));
vi.mock("@/lib/api/client", () => ({ apiClient: { get, post, patch: vi.fn() } }));
vi.mock("@/components/feedback/ApiErrorToast", () => ({ showApiError: vi.fn() }));

import { KanbanBoard } from "@/components/kanban/KanbanBoard";
import { useBoard } from "@/hooks/kanban/useBoard";
import {
  CARDS_POR_ETAPA,
  configFunilPorEtapa,
  idsAVista,
  lerPedido,
  moverNoQuadro,
  paramsDoPedido,
  porRecencia,
  posicaoDeChegada,
  type PedidoDoQuadro,
} from "@/lib/kanban/funil-por-etapa";
import type { BoardData } from "@/lib/kanban/types";
import { makeQueryClient } from "@/lib/query/client";
import type { Lead } from "@/lib/types/leads";

const ETAPA = "11111111-1111-4111-8111-111111111111";
const OUTRA = "22222222-2222-4222-8222-222222222222";
const CARD = "33333333-3333-4333-8333-333333333333";

/** O card `n`: quanto maior o número, mais ANTIGO (o 0 é o mais recente). */
const card = (n: number, extra: Partial<Lead> = {}): Lead =>
  ({
    id: `c${String(n).padStart(3, "0")}`,
    title: `Card ${n}`,
    stage_id: ETAPA,
    pipeline_id: "p-1",
    position_in_stage: 1000 * (n + 1),
    recente_em: new Date(Date.UTC(2026, 11, 20) - n * 60_000).toISOString(),
    updated_at: "2026-12-20T00:00:00Z",
    status: "open",
    tags: [],
    value_cents: 100,
    currency: "BRL",
    ...extra,
  }) as unknown as Lead;

const etapa = (id: string, name: string) =>
  ({ id, name, position: 0, is_won: false, is_lost: false, is_archived: false, win_probability: null }) as never;

function quadro(naTela: number, total: number, completo = false): BoardData {
  return {
    pipeline: { id: "p-1", name: "Vendas", settings: null, vocabulary: null } as never,
    stages: [etapa(ETAPA, "Atendimento humano"), etapa(OUTRA, "Fechado")],
    leads: Array.from({ length: naTela }, (_, n) => card(n)),
    recorte: {
      completo,
      etapas: {
        [ETAPA]: {
          total,
          ultima_posicao: 900_000,
          moedas: [{ moeda: "BRL", soma: total * 100, com_valor: total, ponderado: null }],
        },
      },
      tags_do_negocio: [],
      marcadores: [],
      interesses: [],
    },
  };
}

beforeEach(() => {
  get.mockReset();
  post.mockReset().mockResolvedValue({ data: {} });
  toastInfo.mockReset();
});

describe("a chave da organização", () => {
  it.each([
    ["ausente", {}],
    ["nula", null],
    ["torta", { funil_por_etapa: { ligado: "sim" } }],
    ["desligada", { funil_por_etapa: { ligado: false } }],
  ])("%s = desligada", (_r, settings) => expect(configFunilPorEtapa(settings).ligado).toBe(false));
  it("ligada", () => expect(configFunilPorEtapa({ funil_por_etapa: { ligado: true } }).ligado).toBe(true));
});

describe("o pedido vai e volta pela URL", () => {
  it("chave desligada: a URL de sempre, e a rota não vê pedido", () => {
    expect(paramsDoPedido(null)).toBe("");
    expect(lerPedido(new URLSearchParams(""))).toBeNull();
  });

  it("abre com 15; 'ver mais' e o card aberto vão junto", () => {
    const url = paramsDoPedido({ inteiro: false, limites: { [ETAPA]: 30, [OUTRA]: 15 }, incluir: [CARD] });
    expect(lerPedido(new URLSearchParams(url))).toEqual({
      porEtapa: CARDS_POR_ETAPA,
      inteiro: false,
      mais: { [ETAPA]: 30 },
      incluir: [CARD],
    });
  });

  it("o que vem torto na URL é ignorado, e não vira erro no banco", () => {
    expect(lerPedido(new URLSearchParams(`por_etapa=15&mais=x:30,${ETAPA}:abc,${ETAPA}:-1&incluir=1;drop`))).toEqual({
      porEtapa: 15,
      inteiro: false,
      mais: {},
      incluir: [],
    });
    expect(lerPedido(new URLSearchParams("por_etapa=0"))).toBeNull();
    expect(lerPedido(new URLSearchParams("por_etapa=muitos"))).toBeNull();
  });
});

describe("as contas do quadro", () => {
  it("compara o INSTANTE, e não o texto: o banco manda com fuso, a tela manda em Z", () => {
    const doBanco = card(1, { recente_em: "2026-12-21T20:00:00.123456-03:00" });
    const daTela = card(2, { recente_em: "2026-12-21T22:30:00.000Z" });
    expect([daTela, doBanco].sort(porRecencia).map((l) => l.id)).toEqual(["c001", "c002"]);
  });

  it("quem chega entra depois do último da etapa INTEIRA", () => {
    const q = quadro(15, 300);
    expect(posicaoDeChegada(q.recorte!, ETAPA)).toBe(901_000);
    expect(posicaoDeChegada(q.recorte!, OUTRA)).toBe(1000);
  });

  it("mover: o card vai para cima no destino e os dois cabeçalhos andam", () => {
    const antes = quadro(15, 300);
    const depois = moverNoQuadro(antes, { leadId: "c009", stageId: OUTRA, positionInStage: 1000 });
    expect(depois.recorte!.etapas[ETAPA]).toMatchObject({ total: 299 });
    expect(depois.recorte!.etapas[ETAPA]!.moedas[0]).toMatchObject({ soma: 29_900, com_valor: 299 });
    expect(depois.recorte!.etapas[OUTRA]).toMatchObject({ total: 1, ultima_posicao: 1000 });
    expect(Date.parse(depois.leads.find((l) => l.id === "c009")!.recente_em!)).toBeGreaterThan(
      Date.parse(antes.leads[0]!.recente_em!),
    );
  });

  it("à vista são os mais recentes até o limite de CADA etapa", () => {
    const leads = [...quadro(40, 40).leads, card(50, { stage_id: OUTRA })].reverse();
    const vista = idsAVista(leads, { [ETAPA]: 30 });
    expect(vista.size).toBe(31);
    expect([vista.has("c029"), vista.has("c030"), vista.has("c050")]).toEqual([true, false, true]);
    expect(idsAVista(leads, {}).has("c015")).toBe(false);
  });

  it("sem recorte, mover é a troca de sempre", () => {
    const { recorte: _fora, ...q } = quadro(2, 2);
    const depois = moverNoQuadro(q, { leadId: "c001", stageId: OUTRA, positionInStage: 5 });
    expect(depois).not.toHaveProperty("recorte");
    expect(depois.leads[1]).toEqual({ ...q.leads[1], stage_id: OUTRA, position_in_stage: 5 });
  });
});

/** A página em miniatura: quem decide o pedido e guarda os limites é ela. */
function Pagina({ ligado, comFiltro = false, filtra }: { ligado: boolean; comFiltro?: boolean; filtra?: (l: Lead) => boolean }) {
  const [limites, setLimites] = useState<Record<string, number>>({});
  const pedido = useMemo<PedidoDoQuadro | null>(
    () => (ligado ? { inteiro: comFiltro, limites, incluir: [] } : null),
    [ligado, comFiltro, limites],
  );
  const { data, isFetching } = useBoard("p-1", pedido);
  if (!data) return null;
  return (
    <KanbanBoard
      pipelineId="p-1"
      stages={data.stages}
      leads={filtra ? data.leads.filter(filtra) : data.leads}
      pipeline={data.pipeline}
      recorte={data.recorte}
      limites={limites}
      comFiltro={comFiltro}
      buscandoMais={isFetching}
      onVerMais={(id) => setLimites((a) => ({ ...a, [id]: (a[id] ?? CARDS_POR_ETAPA) + CARDS_POR_ETAPA }))}
    />
  );
}

function abrir(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const com = (n: React.ReactElement) => <QueryClientProvider client={qc}>{n}</QueryClientProvider>;
  const r = render(com(ui));
  return { ...r, trocar: (n: React.ReactElement) => r.rerender(com(n)) };
}
const cards = () => screen.queryAllByTestId("card").map((c) => c.textContent);

/**
 * O quadro guardado vale 30 s, e é o cliente DE VERDADE que prova isto: com um
 * `new QueryClient()` cru, toda montagem relê e o defeito não aparece.
 */
describe("voltar ao funil em menos de 30 s (o quadro guardado)", () => {
  function voltarCom(guardado: BoardData, pedido: PedidoDoQuadro | null) {
    const qc = makeQueryClient();
    qc.setQueryData(["board", "p-1"], guardado);
    function Ler() {
      const { data } = useBoard("p-1", pedido);
      return <span data-testid="n">{data?.leads.length}</span>;
    }
    render(<QueryClientProvider client={qc}><Ler /></QueryClientProvider>);
  }
  const { recorte: _semRecorte, ...inteiroDeSempre } = quadro(40, 40);
  const pedido = (extra: Partial<PedidoDoQuadro> = {}): PedidoDoQuadro => ({ inteiro: false, limites: {}, incluir: [], ...extra });

  it("nada mudou: usa o guardado, sem nova leitura", async () => {
    voltarCom(quadro(15, 307), pedido({ incluir: ["c003"] }));
    await new Promise((r) => setTimeout(r, 20));
    expect(get).not.toHaveBeenCalled();
  });

  it("o link aponta para um card que o guardado não tem: relê já com ele", async () => {
    get.mockResolvedValue({ data: quadro(16, 307) });
    voltarCom(quadro(15, 307), pedido({ incluir: ["c015"] }));
    await waitFor(() => expect(screen.getByTestId("n")).toHaveTextContent("16"));
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]![0]).toContain("incluir=c015");
  });

  it("card de outro funil no link: relê uma vez e para, sem laço", async () => {
    get.mockResolvedValue({ data: quadro(15, 307) });
    voltarCom(quadro(15, 307), pedido({ incluir: ["de-outro-funil"] }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["ligou a chave", inteiroDeSempre as BoardData, pedido(), quadro(15, 40), "15"],
    ["desligou a chave", quadro(15, 40), null, inteiroDeSempre as BoardData, "40"],
  ] as const)("%s e voltou: relê no modo novo", async (_r, guardado, p, resposta, n) => {
    get.mockResolvedValue({ data: resposta });
    voltarCom(guardado, p);
    await waitFor(() => expect(screen.getByTestId("n")).toHaveTextContent(n));
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("a tela", () => {
  it("chave desligada: todos os cards, na ordem de posição, sem 'ver mais' e com a URL de sempre", async () => {
    const { recorte: _fora, ...q } = quadro(40, 40);
    get.mockResolvedValue({ data: { ...q, leads: [...q.leads].reverse() } });
    abrir(<Pagina ligado={false} />);
    await waitFor(() => expect(cards()).toHaveLength(40));
    expect(cards()[0]).toBe("c000");
    expect(screen.queryByTestId("ver-mais-da-etapa")).toBeNull();
    expect(get.mock.calls.map((c) => c[0])).toEqual(["/api/v1/pipelines/p-1/board"]);
  });

  it("abre com 15, o cabeçalho diz 307, e 'ver mais' busca e mostra 30", async () => {
    get.mockResolvedValueOnce({ data: quadro(15, 307) }).mockResolvedValue({ data: quadro(30, 307) });
    abrir(<Pagina ligado />);
    await waitFor(() => expect(cards()).toHaveLength(15));
    expect(screen.getByText("307")).toBeInTheDocument();
    expect(screen.getByTestId("ver-mais-da-etapa")).toHaveTextContent("Ver mais 15 · faltam 292");
    fireEvent.click(screen.getByTestId("ver-mais-da-etapa"));
    await waitFor(() => expect(cards()).toHaveLength(30));
    expect(get.mock.calls[1]![0]).toContain(encodeURIComponent(`${ETAPA}:30`));
    expect(screen.getByTestId("ver-mais-da-etapa")).toHaveTextContent("Ver mais 15 · faltam 277");
  });

  it("filtro procura no funil INTEIRO e o cabeçalho conta o que ele achou", async () => {
    get.mockResolvedValueOnce({ data: quadro(15, 40) }).mockResolvedValue({ data: quadro(40, 40, true) });
    const { trocar } = abrir(<Pagina ligado />);
    await waitFor(() => expect(cards()).toHaveLength(15));
    // Só os cards 20 em diante: nenhum deles estava à vista.
    trocar(<Pagina ligado comFiltro filtra={(l) => l.id >= "c020"} />);
    await waitFor(() => expect(cards()).toHaveLength(15));
    expect(get.mock.calls[1]![0]).toContain("inteiro=1");
    expect(cards()[0]).toBe("c020");
    expect(screen.getByText("20")).toBeInTheDocument();
    // Uma leitura do inteiro, e não uma por render.
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("filtro ligado com a primeira leitura ainda no ar também acaba no funil inteiro", async () => {
    let chegar!: (v: unknown) => void;
    get.mockReturnValueOnce(new Promise((r) => (chegar = r))).mockResolvedValue({ data: quadro(40, 40, true) });
    const { trocar } = abrir(<Pagina ligado />);
    trocar(<Pagina ligado comFiltro />);
    chegar({ data: quadro(15, 40) });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(get.mock.calls[1]![0]).toContain("inteiro=1");
  });

  it("arrastar para outra etapa grava depois do último card da etapa inteira", async () => {
    const q = quadro(15, 307);
    q.recorte!.etapas[OUTRA] = { total: 80, ultima_posicao: 77_000, moedas: [] };
    get.mockResolvedValue({ data: q });
    abrir(<Pagina ligado />);
    await waitFor(() => expect(cards()).toHaveLength(15));
    soltar!({ draggableId: "c003", source: { droppableId: ETAPA, index: 3 }, destination: { droppableId: OUTRA, index: 0 } });
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]).toEqual([
      "/api/v1/leads/c003/move",
      { stage_id: OUTRA, position_in_stage: 78_000, expected_updated_at: "2026-12-20T00:00:00Z" },
    ]);
  });

  it("arrastar dentro da mesma etapa não grava nada e explica por quê", async () => {
    get.mockResolvedValue({ data: quadro(15, 307) });
    abrir(<Pagina ligado />);
    await waitFor(() => expect(cards()).toHaveLength(15));
    soltar!({ draggableId: "c003", source: { droppableId: ETAPA, index: 3 }, destination: { droppableId: ETAPA, index: 0 } });
    expect(post).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledTimes(1);
  });

  it("o card do pop-up vem fora dos 15 e abre, sem furar a fila da coluna", async () => {
    const q = quadro(16, 307);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <KanbanBoard pipelineId="p-1" stages={q.stages} leads={q.leads} pipeline={q.pipeline} recorte={q.recorte} leadInicial="c015" />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("popup")).toHaveTextContent("c015");
    expect(cards()).toHaveLength(15);
    expect(cards()).not.toContain("c015");
  });

  it("etapa com até 15 cards não tem 'ver mais'", async () => {
    get.mockResolvedValue({ data: quadro(12, 12) });
    abrir(<Pagina ligado />);
    await waitFor(() => expect(cards()).toHaveLength(12));
    expect(screen.queryByTestId("ver-mais-da-etapa")).toBeNull();
  });
});
