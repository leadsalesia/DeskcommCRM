import { describe, expect, it } from "vitest";

import {
  horarioDoTipo,
  comArrobaAll,
  CONFIG_PADRAO,
  estouroDoRitmo,
  horariosDoPedido,
  lerConfig,
  numeroPostaNaAgenda,
  pedidoSchema,
  periodoDoRitmo,
  recusaDoHorario,
} from "./regras";

/** PC-092 (fase 1): as regras puras da agenda dos grupos. */

const FUSO = "America/Sao_Paulo";
// Segunda-feira, 21/12/2026, 12h em São Paulo (15h UTC).
const AGORA = new Date("2026-12-21T15:00:00Z");
const GRUPO = "120363000000000001@g.us";
const SESSAO = "00000000-0000-4000-8000-0000000000a1";
const em = (iso: string) => new Date(iso);

describe("configuração", () => {
  it("desligada de fábrica; linha inválida vale o padrão (sem ligar sozinha)", () => {
    expect(lerConfig(null)).toEqual(CONFIG_PADRAO);
    expect(lerConfig({ ligada: true, ritmo_unidade: "mes" }).ligada).toBe(true);
    expect(lerConfig({ ligada: true, ritmo_unidade: "mes" }).ritmo_unidade).toBe("dia");
  });

  it("por dia no máximo 5; por semana até 7", () => {
    expect(lerConfig({ ...CONFIG_PADRAO, ritmo_unidade: "dia", ritmo_maximo: 6 }).ritmo_maximo).toBe(CONFIG_PADRAO.ritmo_maximo);
    expect(lerConfig({ ...CONFIG_PADRAO, ritmo_unidade: "semana", ritmo_maximo: 2 }).ritmo_maximo).toBe(2);
  });

  it("só número por QR posta", () => {
    expect(numeroPostaNaAgenda("waha")).toBe(true);
    expect(numeroPostaNaAgenda("chatguru")).toBe(false);
    expect(numeroPostaNaAgenda(null)).toBe(false);
  });
});

describe("pedido", () => {
  const base = { channel_session_id: SESSAO, grupos: [GRUPO], enviar_em: "2026-12-21T22:00:00Z" };

  it("texto pede texto; enquete pede só o código", () => {
    expect(pedidoSchema.safeParse({ ...base, tipo: "texto", texto: "Oi, grupo 🦋" }).success).toBe(true);
    expect(pedidoSchema.safeParse({ ...base, tipo: "enquete", enquete_codigo: "primeiro-passo" }).success).toBe(true);
    expect(pedidoSchema.safeParse({ ...base, tipo: "enquete", enquete_codigo: "x", texto: "a" }).success).toBe(false);
    expect(pedidoSchema.safeParse({ ...base, tipo: "texto" }).success).toBe(false);
  });

  it("sem grupo e sem 'todos da abordagem' é recusado", () => {
    expect(pedidoSchema.safeParse({ ...base, grupos: [], tipo: "texto", texto: "a" }).success).toBe(false);
    expect(pedidoSchema.safeParse({ ...base, grupos: [], todos_da_abordagem: true, tipo: "texto", texto: "a" }).success).toBe(true);
  });

  it("abrir e fechar grupo não levam conteúdo nem marcação, e aceitam repetição (PC-108)", () => {
    for (const tipo of ["abrir_grupo", "fechar_grupo"]) {
      expect(pedidoSchema.safeParse({ ...base, tipo }).success).toBe(true);
      expect(pedidoSchema.safeParse({ ...base, tipo, repetir: { dias: [1], hora: "11:30" } }).success).toBe(true);
      for (const sobra of [
        { texto: "Grupo aberto" },
        { enquete_codigo: "primeiro-passo" },
        { midia_path: "org/agenda-grupos/a", midia_mime: "image/jpeg" },
        { nome_arquivo: "a.jpg" },
        { legenda: "oi" },
        { marcar_todos: true },
      ]) {
        const r = pedidoSchema.safeParse({ ...base, tipo, ...sobra });
        expect(r.success).toBe(false);
        expect(r.error?.issues.map((i) => i.message)).toContainEqual(expect.stringMatching(/^Abrir e fechar grupo não levam/));
      }
    }
  });

  it("marcar todos não entra na repetição: ninguém marca o grupo toda semana sem pedir de novo (PC-102)", () => {
    const serie = { ...base, tipo: "texto", texto: "Oi", repetir: { dias: [1], hora: "19:00" } };
    expect(pedidoSchema.safeParse(serie).success).toBe(true);
    const r = pedidoSchema.safeParse({ ...serie, marcar_todos: true });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toMatch(/não para a repetição/);
  });

  it("o @all entra no fim do texto uma vez só, e sozinho quando não há texto (PC-103)", () => {
    expect(comArrobaAll("Bom dia")).toBe("Bom dia\n\n@all");
    expect(comArrobaAll("@all bom dia")).toBe("@all bom dia");
    expect(comArrobaAll("bom dia, @all!")).toBe("bom dia, @all!");
    expect(comArrobaAll("oi @allan")).toBe("oi @allan\n\n@all");
    for (const vazio of [null, undefined, ""]) expect(comArrobaAll(vazio)).toBe("@all");
  });

  it("marcar todos: só quando pedido, e recusado em áudio e enquete com a frase (PC-102)", () => {
    const texto = { ...base, tipo: "texto", texto: "Oi, grupo" };
    expect(pedidoSchema.parse(texto).marcar_todos).toBe(false);
    expect(pedidoSchema.parse({ ...texto, marcar_todos: true }).marcar_todos).toBe(true);
    // Só o booleano vale: "sim" ou 1 não marcam o grupo por engano.
    expect(pedidoSchema.safeParse({ ...texto, marcar_todos: "sim" }).success).toBe(false);

    const midia = { ...base, midia_path: "org/agenda-grupos/a", marcar_todos: true };
    for (const [tipo, mime] of [["imagem", "image/jpeg"], ["video", "video/mp4"], ["documento", "application/pdf"]]) {
      expect(pedidoSchema.safeParse({ ...midia, tipo, midia_mime: mime }).success).toBe(true);
    }
    for (const recusado of [
      { ...midia, tipo: "audio", midia_mime: "audio/ogg" },
      { ...base, tipo: "enquete", enquete_codigo: "primeiro-passo", marcar_todos: true },
    ]) {
      const r = pedidoSchema.safeParse(recusado);
      expect(r.success).toBe(false);
      expect(r.error?.issues[0]?.message).toMatch(/Áudio e enquete não marcam/);
    }
  });
});

describe("horários do pedido", () => {
  it("sem repetição: só o horário pedido", () => {
    expect(horariosDoPedido({ enviar_em: "2026-12-21T22:00:00Z" }, AGORA, FUSO)).toEqual([em("2026-12-21T22:00:00Z")]);
  });

  it("repetição: nos dias marcados, na hora de parede do fuso, até a data final", () => {
    const h = horariosDoPedido(
      { enviar_em: "2026-12-21T12:00:00Z", repetir: { dias: [2, 4], hora: "19:00", ate: "2026-12-31" } },
      AGORA,
      FUSO,
    );
    // Terças e quintas 19h de São Paulo = 22h UTC: 22, 24, 29 e 31 de dezembro.
    expect(h.map((d) => d.toISOString())).toEqual([
      "2026-12-22T22:00:00.000Z",
      "2026-12-24T22:00:00.000Z",
      "2026-12-29T22:00:00.000Z",
      "2026-12-31T22:00:00.000Z",
    ]);
  });

  it("repetição sem data final para nos 60 dias", () => {
    const h = horariosDoPedido({ enviar_em: "2026-12-21T12:00:00Z", repetir: { dias: [0, 1, 2, 3, 4, 5, 6], hora: "10:00" } }, AGORA, FUSO);
    expect(h.length).toBeLessThanOrEqual(61);
    expect(h.at(-1)!.getTime()).toBeLessThanOrEqual(AGORA.getTime() + 60 * 86_400_000);
  });
});

describe("recusas de horário", () => {
  const c = CONFIG_PADRAO; // 8h–20h, seg–sáb
  it("passado, mais de 60 dias, fora da janela e domingo", () => {
    expect(recusaDoHorario(em("2026-12-21T10:00:00Z"), AGORA, FUSO, c)).toMatch(/já passou/);
    expect(recusaDoHorario(em("2027-03-01T15:00:00Z"), AGORA, FUSO, c)).toMatch(/60 dias/);
    expect(recusaDoHorario(em("2026-12-21T23:30:00Z"), AGORA, FUSO, c)).toMatch(/Fora do horário/); // 20h30 SP
    expect(recusaDoHorario(em("2026-12-27T15:00:00Z"), AGORA, FUSO, c)).toMatch(/dias da agenda/); // domingo
    expect(recusaDoHorario(em("2026-12-21T22:00:00Z"), AGORA, FUSO, c)).toBeNull(); // 19h SP
  });
});

describe("horário por tipo (PC-108)", () => {
  it("fechar vale a qualquer hora e dia; abrir e postar seguem a janela", () => {
    const noite = em("2026-12-22T01:00:00Z"); // 22h SP
    const domingo = em("2026-12-27T15:00:00Z");
    for (const quando of [noite, domingo]) {
      expect(recusaDoHorario(quando, AGORA, FUSO, horarioDoTipo(CONFIG_PADRAO, "fechar_grupo"))).toBeNull();
      expect(recusaDoHorario(quando, AGORA, FUSO, horarioDoTipo(CONFIG_PADRAO, "abrir_grupo"))).toMatch(/^Fora d/);
      expect(recusaDoHorario(quando, AGORA, FUSO, horarioDoTipo(CONFIG_PADRAO, "texto"))).toMatch(/^Fora d/);
    }
    // O passado segue recusado, também para fechar.
    expect(recusaDoHorario(em("2026-12-21T10:00:00Z"), AGORA, FUSO, horarioDoTipo(CONFIG_PADRAO, "fechar_grupo"))).toMatch(/já passou/);
  });
});

describe("ritmo por grupo", () => {
  it("por dia: conta o que já existe no mesmo dia local", () => {
    const dia = { ritmo_unidade: "dia" as const, ritmo_maximo: 2 };
    const existentes = [em("2026-12-22T12:00:00Z")];
    expect(estouroDoRitmo(existentes, [em("2026-12-22T15:00:00Z")], FUSO, dia)).toBeNull();
    expect(estouroDoRitmo(existentes, [em("2026-12-22T15:00:00Z"), em("2026-12-22T20:00:00Z")], FUSO, dia)).toEqual(
      em("2026-12-22T20:00:00Z"),
    );
    // 22h30 de SP ainda é o mesmo dia local, mesmo sendo outro dia em UTC.
    expect(periodoDoRitmo(em("2026-12-23T01:30:00Z"), FUSO, "dia")).toBe("2026-12-22");
  });

  it("por semana: a semana começa na segunda", () => {
    const semana = { ritmo_unidade: "semana" as const, ritmo_maximo: 2 };
    expect(periodoDoRitmo(em("2026-12-21T15:00:00Z"), FUSO, "semana")).toBe(periodoDoRitmo(em("2026-12-26T15:00:00Z"), FUSO, "semana"));
    expect(periodoDoRitmo(em("2026-12-26T15:00:00Z"), FUSO, "semana")).not.toBe(periodoDoRitmo(em("2026-12-28T15:00:00Z"), FUSO, "semana"));
    expect(
      estouroDoRitmo([], [em("2026-12-22T15:00:00Z"), em("2026-12-24T15:00:00Z"), em("2026-12-26T15:00:00Z")], FUSO, semana),
    ).toEqual(em("2026-12-26T15:00:00Z"));
  });
});
