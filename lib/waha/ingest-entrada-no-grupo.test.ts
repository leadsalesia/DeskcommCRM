import { describe, expect, it } from "vitest";

import { conferirContratoWaha, lerRoteamentoWaha } from "@/lib/waha/envelope";
import { dispatchWahaEvent } from "@/lib/waha/ingest";

/**
 * `group.v2.participants` — o aviso de que alguém entrou (ou saiu) de um grupo.
 *
 * O compose de produção passou a assinar este evento só para ARQUIVAR: a
 * pergunta "o telefone de quem entrou chega, ou só o id opaco @lid?" se
 * responde lendo `webhook_events_log`, e não há outro jeito de medi-la.
 *
 * O que este arquivo garante: (1) o corpo, no formato documentado pelo WAHA,
 * passa pelos dois estágios do contrato — recusá-lo devolveria 400 e o evento
 * nunca chegaria ao arquivo; (2) sem a chave da abordagem de grupo (PC-076,
 * desligada de fábrica), o roteador do ingest não escreve NADA por causa dele.
 * Ninguém vira contato, lead ou conversa por ter entrado num grupo; com a
 * chave, o aviso vira uma linha da fila da abordagem (lib/channels/abordagem-de-grupo).
 */

const CORPO = {
  event: "group.v2.participants",
  session: "default",
  payload: {
    type: "join",
    timestamp: 1666943582,
    group: { id: "120363000000000000@g.us" },
    participants: [{ id: "100000000000001@lid", role: "participant" }],
    _data: {},
  },
};

function bancoQueRegistraTudo() {
  const toques: string[] = [];
  const q: Record<string, unknown> = {};
  for (const m of ["select", "insert", "update", "upsert", "delete", "eq", "in", "is", "limit", "order"]) {
    q[m] = () => {
      toques.push(m);
      return q;
    };
  }
  q.maybeSingle = async () => ({ data: null, error: null });
  q.single = async () => ({ data: null, error: null });
  const admin = {
    from: (t: string) => {
      toques.push(`from:${t}`);
      return q;
    },
    rpc: async (fn: string) => {
      toques.push(`rpc:${fn}`);
      return { data: null, error: null };
    },
  };
  return { admin, toques };
}

describe("aviso de entrada no grupo (group.v2.participants)", () => {
  it("passa pelo estágio 1 (roteamento) — o corpo chega ao arquivo", () => {
    const lido = lerRoteamentoWaha(JSON.stringify(CORPO));
    expect(lido.ok).toBe(true);
  });

  it("passa pelo estágio 2 (contrato completo) — não vira 400", () => {
    const lido = lerRoteamentoWaha(JSON.stringify(CORPO));
    if (!lido.ok) throw new Error("estágio 1 recusou");
    const conferido = conferirContratoWaha(lido.envelope);
    expect(conferido.ok).toBe(true);
  });

  it("sem a chave da abordagem (PC-076), o roteador só LÊ a configuração e não escreve nada", async () => {
    const lido = lerRoteamentoWaha(JSON.stringify(CORPO));
    if (!lido.ok) throw new Error("estágio 1 recusou");
    const conferido = conferirContratoWaha(lido.envelope);
    if (!conferido.ok) throw new Error("estágio 2 recusou");
    const b = bancoQueRegistraTudo();
    await dispatchWahaEvent(
      b.admin as never,
      { id: "sessao-1", organization_id: "org-1" } as never,
      conferido.envelope,
      "req-1",
    );
    // A única leitura é a configuração da organização DESTA sessão.
    expect(b.toques.filter((t) => t.startsWith("from:"))).toEqual(["from:abordagem_grupo_config"]);
    expect(b.toques.some((t) => ["insert", "update", "upsert", "delete"].includes(t) || t.startsWith("rpc:"))).toBe(false);
  });
});
