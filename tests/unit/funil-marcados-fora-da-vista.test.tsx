import { render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PC-096 — a barra de ação em lote diz quantos dos marcados a pessoa NÃO está
 * vendo, medida na PÁGINA (e não só na função): quem decide o que está à vista é a
 * lista filtrada que a coluna mostra. Achado da revisão: contado sobre o funil
 * inteiro, a busca dava aviso falso no card achado e calava sobre o escondido.
 */
const { tela } = vi.hoisted(() => ({
  tela: { url: "", marcados: [] as string[], recorte: true },
}));

const leads = Array.from({ length: 40 }, (_, n) => ({
  id: `c${String(n).padStart(2, "0")}`,
  title: `Card ${String(n).padStart(2, "0")}`,
  stage_id: "s-1",
  status: "open",
  tags: [],
  position_in_stage: 1000 * (n + 1),
  recente_em: new Date(Date.UTC(2026, 11, 20) - n * 60_000).toISOString(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/app/pipelines/p-1",
  useSearchParams: () => new URLSearchParams(tela.url),
}));
vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (texto: string) => texto }));
vi.mock("@/hooks/auth/AuthProvider", () => ({ useUser: () => ({ id: "u-1" }), useActiveOrg: () => null, usePermission: () => false }));
vi.mock("@/hooks/dados/useEsperandoAEquipe", () => ({ useEsperandoAEquipe: () => ({ data: undefined }) }));
vi.mock("@/hooks/kanban/useBoard", () => ({
  useBoard: () => ({
    data: {
      pipeline: { id: "p-1", name: "Vendas", vocabulary: null, settings: null },
      stages: [{ id: "s-1", name: "Novo" }],
      leads,
      ...(tela.recorte
        ? { recorte: { completo: true, etapas: {}, tags_do_negocio: [], marcadores: [], interesses: [] } }
        : {}),
    },
    isLoading: false,
    isFetching: false,
    error: null,
    pulses: new Map(),
    realtimeStatus: "SUBSCRIBED",
    seguranca: { divergencias: 0, ultimaVerificacao: null },
  }),
}));
vi.mock("@/components/kanban/AbasDoFunil", () => ({ AbasDoFunil: () => null, CHAVE_ULTIMO_FUNIL: "x" }));
vi.mock("@/components/kanban/FilterBar", () => ({ FilterBar: () => null }));
vi.mock("@/components/kanban/FiltrosDaQualidade", () => ({ FiltrosDaQualidade: () => null }));
vi.mock("@/components/kanban/NewLeadDialog", () => ({ NewLeadDialog: () => null }));
vi.mock("@/components/kanban/ExportarFunil", () => ({ ExportarFunil: () => null }));
vi.mock("@/components/kanban/KanbanBoard", () => ({
  KanbanBoard: ({ onSelectionChange }: { onSelectionChange: (ids: string[]) => void }) => {
    useEffect(() => onSelectionChange(tela.marcados), [onSelectionChange]);
    return null;
  },
}));
vi.mock("@/components/kanban/BulkActionBar", () => ({
  BulkActionBar: (p: { selectedIds: string[]; foraDaVista?: number }) => {
    return <output data-testid="barra">{`${p.selectedIds.length}/${p.foraDaVista}`}</output>;
  },
}));

import { PipelinePageClient } from "@/app/app/pipelines/[id]/_client";

const barra = (o: Partial<typeof tela>) => {
  Object.assign(tela, o);
  render(<PipelinePageClient pipelineId="p-1" initialName="Vendas" role="admin" funis={[]} poucosPorEtapa={tela.recorte} />);
  return screen.getByTestId("barra").textContent;
};

beforeEach(() => Object.assign(tela, { url: "", marcados: [], recorte: true }));

describe("quantos marcados estão fora da vista", () => {
  it("sem busca: o que passou dos 15 conta", () => expect(barra({ marcados: ["c00", "c14", "c15", "c39"] })).toBe("4/2"));
  it("card antigo achado pela busca está à vista: sem aviso falso", () =>
    expect(barra({ url: "q=Card 39", marcados: ["c39"] })).toBe("1/0"));
  it("o marcado que a busca escondeu conta", () => expect(barra({ url: "q=Card 39", marcados: ["c39", "c00"] })).toBe("2/1"));
  it("chave desligada: nada a dizer", () => expect(barra({ recorte: false, marcados: ["c39"] })).toBe("1/0"));
});
