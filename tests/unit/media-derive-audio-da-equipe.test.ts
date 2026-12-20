import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A chave "não transcrever o áudio da equipe" dentro do `media-derive-worker`.
 *
 * O portão fica ANTES do download: com a chave ligada, o áudio que saiu do
 * escritório não é baixado, não é transcrito e fica `skipped` (terminal — o
 * drain do turno não espera por ele). Sem a chave, ou com o áudio do cliente,
 * o worker segue até o download, como antes.
 */
const downloadMock = vi.fn();
const updateMock = vi.fn();

const messageRow: Record<string, unknown> = {
  id: "msg1",
  organization_id: "org1",
  conversation_id: "conv1",
  type: "audio",
  media_mime: "audio/ogg",
  media_storage_path: "org1/conv1/msg1.ogg",
  media_derived_status: null,
  metadata: {},
  direction: "outbound",
  sent_via: "external_device",
  created_at: "2026-12-19T04:00:00Z",
};

let orgSettings: Record<string, unknown> | null = null;
let erroNaLeituraDaOrg: { message: string } | null = null;

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (tabela: string) => {
      const resultado =
        tabela === "organizations"
          ? erroNaLeituraDaOrg
            ? { data: null, error: erroNaLeituraDaOrg }
            : { data: { settings: orgSettings }, error: null }
          : tabela === "messages"
            ? { data: messageRow, error: null }
            : { data: null, error: null };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const terminais: any = {
        maybeSingle: async () => resultado,
        single: async () => resultado,
        insert: async () => ({ error: null }),
        update: (patch: Record<string, unknown>) => {
          updateMock(tabela, patch);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const cadeia: any = new Proxy(
            {
              then: (ok: (v: unknown) => unknown) =>
                Promise.resolve({ data: [messageRow], error: null }).then(ok),
            },
            { get: (alvo, prop) => (prop in alvo ? alvo[prop as keyof typeof alvo] : () => cadeia) },
          );
          return cadeia;
        },
        then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok),
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cadeia: any = new Proxy(terminais, {
        get: (alvo, prop) => (prop in alvo ? alvo[prop as keyof typeof alvo] : () => cadeia),
      });
      return cadeia;
    },
    storage: { from: () => ({ download: downloadMock }) },
  }),
}));

vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { deriveMessageMedia } from "@/workers/media-derive-worker";

function evento() {
  return {
    id: "ev1",
    organization_id: "org1",
    event_type: "media.derive_requested",
    entity_kind: "message",
    entity_id: "msg1",
    payload: { message_id: "msg1" },
    metadata: {},
    consumed_by: [],
    attempts: 4, // última tentativa: o caminho de erro não reagenda
  } as never;
}

describe("media-derive-worker · áudio da equipe", () => {
  beforeEach(() => {
    downloadMock.mockReset().mockResolvedValue({ data: null, error: { message: "parar aqui" } });
    updateMock.mockReset();
    messageRow.type = "audio";
    messageRow.direction = "outbound";
    orgSettings = null;
    erroNaLeituraDaOrg = null;
  });

  it("chave ligada + áudio da equipe: não baixa, não transcreve, fica `skipped`", async () => {
    orgSettings = { audio_da_equipe: { nao_transcrever: true } };
    const r = await deriveMessageMedia(evento());
    expect(r).toMatchObject({ status: "skipped", detail: "audio_da_equipe_sem_transcricao" });
    expect(downloadMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledWith("messages", { media_derived_status: "skipped" });
  });

  it("chave desligada (o padrão): segue até o download, como antes", async () => {
    await deriveMessageMedia(evento());
    expect(downloadMock).toHaveBeenCalledTimes(1);
  });

  it("chave ligada NÃO alcança o áudio do cliente", async () => {
    orgSettings = { audio_da_equipe: { nao_transcrever: true } };
    messageRow.direction = "inbound";
    await deriveMessageMedia(evento());
    expect(downloadMock).toHaveBeenCalledTimes(1);
  });

  it("chave ligada NÃO alcança foto da equipe", async () => {
    orgSettings = { audio_da_equipe: { nao_transcrever: true } };
    messageRow.type = "image";
    await deriveMessageMedia(evento());
    expect(downloadMock).toHaveBeenCalledTimes(1);
  });

  it("leitura da chave que falhou transcreve como antes (lado barato do erro)", async () => {
    erroNaLeituraDaOrg = { message: "falhou" };
    await deriveMessageMedia(evento());
    expect(downloadMock).toHaveBeenCalledTimes(1);
  });
});
