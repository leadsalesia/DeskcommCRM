/**
 * Banco em memória para os testes da abordagem de grupo: o mínimo do PostgREST
 * que `entrada.ts` e `envio.ts` usam (filtros eq/neq/in/is/not/lte/gte, order,
 * limit, maybeSingle, select depois de insert/update/upsert, upsert com
 * ignoreDuplicates). Não é um PostgREST: é o contrato dessas duas peças.
 */
type Linha = Record<string, unknown>;
type Filtro = (l: Linha) => boolean;

let seq = 0;

export function bancoFalso(inicial: Record<string, Linha[]>) {
  const tabelas: Record<string, Linha[]> = {};
  for (const [t, ls] of Object.entries(inicial)) tabelas[t] = ls.map((l) => ({ ...l }));
  const tabela = (t: string) => (tabelas[t] ??= []);

  function consulta(t: string) {
    const filtros: Filtro[] = [];
    let ordem: { col: string; asc: boolean } | null = null;
    let teto: number | null = null;
    let operacao: { tipo: "select" } | { tipo: "insert"; linhas: Linha[] } | { tipo: "update"; valores: Linha } | { tipo: "upsert"; linhas: Linha[]; conflito: string[]; ignorar: boolean } = {
      tipo: "select",
    };
    const q = {
      select: () => q,
      // `count: "exact"` é respondido em toda leitura (o campo extra não atrapalha quem não o pede).
      eq: (c: string, v: unknown) => (filtros.push((l) => l[c] === v), q),
      neq: (c: string, v: unknown) => (filtros.push((l) => l[c] !== v), q),
      in: (c: string, vs: unknown[]) => (filtros.push((l) => vs.includes(l[c])), q),
      is: (c: string, v: unknown) => (filtros.push((l) => (l[c] ?? null) === v), q),
      not: (c: string, _op: string, v: unknown) => (filtros.push((l) => (l[c] ?? null) !== v), q),
      lt: (c: string, v: string) => (filtros.push((l) => l[c] != null && String(l[c]) < v), q),
      lte: (c: string, v: string) => (filtros.push((l) => l[c] != null && String(l[c]) <= v), q),
      gte: (c: string, v: string) => (filtros.push((l) => l[c] != null && String(l[c]) >= v), q),
      gt: (c: string, v: string) => (filtros.push((l) => l[c] != null && String(l[c]) > v), q),
      order: (col: string, o?: { ascending?: boolean }) => ((ordem = { col, asc: o?.ascending !== false }), q),
      limit: (n: number) => ((teto = n), q),
      insert: (linhas: Linha[] | Linha) => (
        (operacao = { tipo: "insert", linhas: Array.isArray(linhas) ? linhas : [linhas] }), q
      ),
      update: (valores: Linha) => ((operacao = { tipo: "update", valores }), q),
      upsert: (linhas: Linha[] | Linha, o?: { onConflict?: string; ignoreDuplicates?: boolean }) => (
        (operacao = {
          tipo: "upsert",
          linhas: Array.isArray(linhas) ? linhas : [linhas],
          conflito: (o?.onConflict ?? "id").split(","),
          ignorar: o?.ignoreDuplicates === true,
        }),
        q
      ),
      executar(): { data: Linha[]; error: null } {
        const rows = tabela(t);
        if (operacao.tipo === "insert") {
          const novas = operacao.linhas.map((l) => ({ id: `id-${++seq}`, ...l }));
          rows.push(...novas);
          return { data: novas.map((r) => ({ ...r })), error: null };
        }
        if (operacao.tipo === "upsert") {
          const op = operacao;
          const afetadas: Linha[] = [];
          for (const nova of op.linhas) {
            const existente = rows.find((r) => op.conflito.every((c) => r[c] === nova[c]));
            if (existente) {
              if (!op.ignorar) Object.assign(existente, nova);
              if (!op.ignorar) afetadas.push(existente);
            } else {
              const linha = { id: `id-${++seq}`, toques: 0, motivo: null, primeiro_toque_em: null, ultimo_toque_em: null, ...nova };
              rows.push(linha);
              afetadas.push(linha);
            }
          }
          return { data: afetadas.map((r) => ({ ...r })), error: null };
        }
        let alvo = rows.filter((r) => filtros.every((f) => f(r)));
        if (operacao.tipo === "update") {
          for (const r of alvo) Object.assign(r, operacao.valores);
          return { data: alvo.map((r) => ({ ...r })), error: null };
        }
        if (ordem) {
          const { col, asc } = ordem;
          alvo = [...alvo].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (asc ? 1 : -1));
        }
        const total = alvo.length;
        if (teto !== null) alvo = alvo.slice(0, teto);
        return { data: alvo.map((r) => ({ ...r })), error: null, count: total } as { data: Linha[]; error: null };
      },
      maybeSingle: async () => {
        const { data } = q.executar();
        return { data: data[0] ?? null, error: null };
      },
      then: (ok: (v: { data: Linha[]; error: null }) => unknown, falha?: (e: unknown) => unknown) =>
        Promise.resolve(q.executar()).then(ok, falha),
    };
    return q;
  }

  return { admin: { from: (t: string) => consulta(t) } as never, tabelas };
}
