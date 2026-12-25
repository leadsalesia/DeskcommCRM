// @vitest-environment jsdom
/**
 * PC-107 — a tela: a prévia mostra o texto exato, nada sai sem o "Confirmar", a
 * sugestão troca o pedido, e o texto que falhou volta para o campo.
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api/client", () => ({ apiClient: api }));
vi.mock("@/hooks/i18n/useT", () => {
  const t = (s: string) => s;
  return { useT: () => t };
});
const { ConversaDoAssistente } = await import("@/components/assistente/ConversaDoAssistente");

const agora = new Date().toISOString();
const PEDIDO = {
  id: "p1",
  tipo: "postar_no_grupo",
  status: "proposto",
  erro: null,
  resposta: null,
  created_at: agora,
  confirmado_em: null,
  desenho: {
    titulo: "Programar uma mensagem no grupo",
    linhas: [{ rotulo: "Grupo", texto: "Grupo 1" }],
    mensagens: ["Bom dia, pessoal!"],
    opcoes: [],
    alcance: null,
    avisos: ["Aviso A", "Aviso B"],
    pergunta: "Vou mandar esta mensagem no grupo, você confirma?",
    da_para_desfazer: true,
  },
};
const USO = { pedidos_do_mes: 125, pedidos_usados: 3, acabou: false };
const estado = (extra: object = {}) => ({
  data: { ligado: true, nome: "Carla Souza", pode_mudar: true, posta_em_grupo: true, esperando: 0, uso: USO, mensagens: [], pedidos: [], ...extra },
});
const comPrevia = () =>
  estado({
    mensagens: [
      { id: "m1", papel: "pessoa", pedido_id: null, created_at: agora, conteudo: { tipo: "pessoa", texto: "mande bom dia" } },
      { id: "m2", papel: "assistente", pedido_id: "p1", created_at: agora, conteudo: { tipo: "pedido", sugestao: { texto: "Quer mandar às 9h?", pedido: "mande às 9h" } } },
    ],
    pedidos: [PEDIDO],
  });

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

describe("assistente do CRM na tela", () => {
  it("⭐ mostra o texto exato e as três saídas; só o Confirmar faz", async () => {
    api.get.mockResolvedValue(comPrevia());
    api.post.mockResolvedValue({ data: { pedido: { ...PEDIDO, status: "feito" } } });
    render(<ConversaDoAssistente />);
    expect(await screen.findByTestId("assistente-texto-exato")).toHaveTextContent("Bom dia, pessoal!");
    expect(screen.getByText("Vou mandar esta mensagem no grupo, você confirma?")).toBeInTheDocument();
    expect(screen.getByTestId("assistente-mudar")).toBeInTheDocument();
    expect(screen.getByTestId("assistente-usar-sugestao")).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("assistente-confirmar"));
    expect(await screen.findByText("Pronto, está feito.")).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls[0]![0]).toBe("/api/v1/assistente/pedidos/p1/confirmar");
    expect(screen.getByTestId("assistente-desfazer")).toBeInTheDocument();
  });

  it("⭐ usar a sugestão manda o pedido novo no lugar do antigo, e não confirma nada", async () => {
    api.get.mockResolvedValue(comPrevia());
    api.post.mockResolvedValue({ data: { mensagens: [], pedido: null, uso: USO } });
    render(<ConversaDoAssistente />);
    fireEvent.click(await screen.findByTestId("assistente-usar-sugestao"));
    await waitFor(() => expect(screen.getByText("Você trocou este pedido por outro.")).toBeInTheDocument());
    expect(api.post.mock.calls).toEqual([["/api/v1/assistente/mensagens", { texto: "mande às 9h", no_lugar_de: "p1" }, expect.anything()]]);
  });

  it("⭐ Mudar algo: a próxima mensagem troca aquele pedido", async () => {
    api.get.mockResolvedValue(comPrevia());
    api.post.mockResolvedValue({ data: { mensagens: [], pedido: null, uso: USO } });
    render(<ConversaDoAssistente />);
    fireEvent.click(await screen.findByTestId("assistente-mudar"));
    fireEvent.change(screen.getByTestId("assistente-campo"), { target: { value: "às 14h" } });
    fireEvent.click(screen.getByTestId("assistente-enviar"));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0]![1]).toEqual({ texto: "às 14h", no_lugar_de: "p1" });
  });

  it("falhou: o erro aparece e o texto volta para o campo", async () => {
    api.get.mockResolvedValue(estado());
    api.post.mockRejectedValue(new Error("rede"));
    render(<ConversaDoAssistente />);
    expect(await screen.findByText("Oi, Carla. O que você precisa?")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("assistente-campo"), { target: { value: "oi" } });
    fireEvent.click(screen.getByTestId("assistente-enviar"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sem conexão agora");
    expect(screen.getByTestId("assistente-campo")).toHaveValue("oi");
  });

  it("atendente: sem conta de pedidos e só com exemplos de dúvida; chave desligada: aviso", async () => {
    api.get.mockResolvedValue(estado({ pode_mudar: false }));
    render(<ConversaDoAssistente />);
    expect(await screen.findAllByTestId("assistente-exemplo")).toHaveLength(3);
    expect(screen.queryByTestId("assistente-uso")).toBeNull();
    cleanup();
    api.get.mockResolvedValue({ data: { ligado: false } });
    render(<ConversaDoAssistente />);
    expect(await screen.findByText(/ainda não está ligado/)).toBeInTheDocument();
  });
});
