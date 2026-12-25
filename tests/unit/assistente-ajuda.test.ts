/** PC-107 — a ajuda do assistente: igual ao guia, e só com telas que a pessoa abre. */
import { describe, expect, it } from "vitest";

import { buscarAjuda } from "@/lib/assistente/ajuda";
import GUIA from "@/lib/assistente/ajuda-do-produto.json";
import { permitidos } from "@/lib/navigation/interface";
import { topicosDoGuia } from "@/scripts/gerar-ajuda-do-assistente";

describe("ajuda do assistente", () => {
  it("o JSON é o guia de operação de hoje (rode: npx tsx scripts/gerar-ajuda-do-assistente.ts)", () => {
    const doGuia = topicosDoGuia();
    expect(doGuia.length).toBeGreaterThan(200);
    expect(GUIA).toEqual(doGuia);
  });

  it("⭐ não ensina o que é de quem administra a instalação", () => {
    expect(GUIA.filter((g) => /API Tokens|Credenciais|Provedores|Audit Log/i.test(g.onde))).toEqual([]);
  });

  it("⭐ nem o que é do servidor, nem recurso que mora em tela fechada para o papel", () => {
    const doAdmin = permitidos(false, "admin", []);
    for (const p of ["chave api token", "webhook", "instalação servidor env", "supabase"]) {
      expect(JSON.stringify(buscarAjuda(p, doAdmin).recursos)).not.toMatch(/\.env|supabase|webhook|\bAPI\b/i);
    }
    const recursos = (papel: "agent" | "admin") => buscarAjuda("agentes de IA instruções testar versão", permitidos(false, papel, [])).recursos.map((r) => r.onde);
    expect(recursos("admin").length).toBeGreaterThan(0);
    expect(recursos("agent").filter((o) => /Agentes/.test(o))).toEqual([]);
  });

  it("acha a tela pelo jeito que a pessoa pergunta", () => {
    const telas = permitidos(false, "admin", []);
    const caminhos = (p: string) => buscarAjuda(p, telas).telas.map((x) => x.caminho);
    expect(caminhos("como crio etiquetas")).toContain("/app/settings/tags");
    expect(caminhos("onde fica minha agenda")).toContain("/app/agenda");
    expect(caminhos("quero convidar alguém para a equipe")).toContain("/app/team");
    expect(buscarAjuda("follow-up", telas).recursos.length).toBeGreaterThan(0);
    expect(buscarAjuda("xyzabc", telas)).toEqual({ telas: [], recursos: [] });
  });

  it("⭐ tela que o papel não abre não aparece na resposta", () => {
    const doAtendente = permitidos(false, "agent", []);
    expect(buscarAjuda("agentes de IA instruções modelo", doAtendente).telas.map((x) => x.caminho)).not.toContain("/app/ai/agents");
    expect(buscarAjuda("agentes de IA instruções modelo", permitidos(false, "admin", [])).telas.map((x) => x.caminho)).toContain("/app/ai/agents");
  });
});
