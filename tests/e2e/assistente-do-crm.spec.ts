/**
 * PC-107 — o assistente do CRM pela tela, como quem usa: abre o Assistente, lê a
 * prévia com o texto exato, confirma, vê o card andar e desfaz.
 *
 * A IA não roda aqui (o CI não tem chave): a prévia entra no banco já resolvida,
 * escrita pela mesma `desenhar()` do servidor. Tudo o que vem depois é de
 * verdade: tela, sessão, rota de mover card e RLS. O que a IA escolhe é medido
 * em `tests/unit/assistente-turno.test.ts`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

import { createClient } from "@supabase/supabase-js";

import type { AcaoPronta } from "../../lib/assistente/acoes";
import { desenhar } from "../../lib/assistente/desenho";
import { carregarEnvLocal } from "../../scripts/lib/env-de-teste";
import { expect, test, type Page } from "./helpers/test";

const CREDS = path.join(process.cwd(), ".e2e-creds.json");
if (!fs.existsSync(CREDS)) execFileSync("npx", ["tsx", "scripts/seed-e2e-credentials.ts"], { stdio: "inherit" });
const creds = JSON.parse(fs.readFileSync(CREDS, "utf8")) as { password: string; org_id: string; users: Record<string, { email: string }> };

const env = carregarEnvLocal();
const admin = createClient(env.NEXT_PUBLIC_SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const SUFIXO = `${Date.now()}`.slice(-7);
const EVIDENCIA = path.join(process.cwd(), "evidence", "assistente-do-crm");
const t = (s: string) => s;

let settingsDeAntes: Record<string, unknown> = {};
let gerente = "";
let funil = "";
let lead = "";
const etapas: string[] = [];

async function umId(tabela: string, linha: Record<string, unknown>): Promise<string> {
  const { data, error } = await admin.from(tabela).insert(linha).select("id").single();
  if (error) throw new Error(`${tabela}: ${error.message}`);
  return (data as { id: string }).id;
}

async function propor(acao: AcaoPronta, sugestao: { texto: string; pedido: string } | null = null): Promise<void> {
  const base = { organization_id: creds.org_id, user_id: gerente };
  const pedido = await umId("assistente_pedidos", { ...base, tipo: acao.tipo, acao, desenho: desenhar(acao, t) });
  await umId("assistente_mensagens", { ...base, papel: "pessoa", conteudo: { tipo: "pessoa", texto: "faça isso para mim" } });
  await umId("assistente_mensagens", { ...base, papel: "assistente", conteudo: { tipo: "pedido", sugestao }, pedido_id: pedido, tokens: 1, desconta: true });
}

const etapaDoCard = async () => {
  const { data } = await admin.from("crm_leads").select("stage_id").eq("id", lead).single();
  return (data as { stage_id: string }).stage_id;
};

async function entrar(page: Page): Promise<void> {
  await page.goto("/login");
  await page.locator("#email").fill(creds.users.manager!.email);
  await page.locator("#password").fill(creds.password);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await page.waitForURL(/\/app\//);
}

test.describe.configure({ mode: "serial", timeout: 180_000 });

test.beforeAll(async () => {
  fs.mkdirSync(EVIDENCIA, { recursive: true });
  const { data: usuarios } = await admin.auth.admin.listUsers({ perPage: 1000 });
  gerente = usuarios.users.find((u) => u.email === creds.users.manager!.email)!.id;
  const { data } = await admin.from("organizations").select("settings").eq("id", creds.org_id).single();
  settingsDeAntes = (data as { settings: Record<string, unknown> | null }).settings ?? {};
  await admin
    .from("organizations")
    .update({ settings: { ...settingsDeAntes, assistente_interno: { ligado: true } } })
    .eq("id", creds.org_id);
  funil = await umId("crm_pipelines", { organization_id: creds.org_id, name: `Assistente E2E ${SUFIXO}`, slug: `assistente-e2e-${SUFIXO}` });
  for (const [nome, position] of [["Novo", 1000], ["Agendado", 2000]] as const) {
    etapas.push(await umId("crm_stages", { organization_id: creds.org_id, pipeline_id: funil, name: nome, slug: `${nome.toLowerCase()}-${SUFIXO}`, position }));
  }
  lead = await umId("crm_leads", {
    organization_id: creds.org_id,
    pipeline_id: funil,
    stage_id: etapas[0],
    title: `Card do assistente ${SUFIXO}`,
    position_in_stage: 1000,
  });
});

test.afterAll(async () => {
  await admin.from("assistente_mensagens").delete().eq("organization_id", creds.org_id);
  await admin.from("assistente_pedidos").delete().eq("organization_id", creds.org_id);
  await admin.from("crm_lead_activities").delete().eq("pipeline_id", funil);
  await admin.from("crm_leads").delete().eq("pipeline_id", funil);
  await admin.from("crm_stages").delete().eq("pipeline_id", funil);
  await admin.from("crm_pipelines").delete().eq("id", funil);
  await admin.from("organizations").update({ settings: settingsDeAntes }).eq("id", creds.org_id);
});

test("⭐ lê a prévia, confirma, o card anda, e o Desfazer volta", async ({ page }) => {
  await entrar(page);
  await page.goto("/app/assistente");
  // Primeira vez: exemplos para tocar, sem página em branco.
  await expect(page.getByTestId("assistente-exemplo").first()).toBeVisible();
  await expect(page.getByTestId("assistente-uso")).toContainText("pedidos usados");
  await page.screenshot({ path: path.join(EVIDENCIA, "1-primeira-vez.png") });

  await propor(
    {
      tipo: "mover_card",
      lead_id: lead,
      card: `Card do assistente ${SUFIXO}`,
      de: { id: etapas[0]!, nome: "Novo" },
      para: { id: etapas[1]!, nome: "Agendado", fecha: null },
    },
    { texto: "Quer que eu também crie uma tarefa para ligar?", pedido: "crie também uma tarefa" },
  );
  await page.reload();
  const cartao = page.getByTestId("assistente-pedido");
  await expect(cartao).toContainText("Posso mover?");
  await expect(page.getByTestId("assistente-usar-sugestao")).toBeVisible();
  await expect(page.getByTestId("assistente-mudar")).toBeVisible();
  // Nada mudou só porque a prévia apareceu.
  expect(await etapaDoCard()).toBe(etapas[0]);
  await page.screenshot({ path: path.join(EVIDENCIA, "2-previa.png") });

  await page.getByTestId("assistente-confirmar").click();
  await expect(cartao).toContainText("Pronto, está feito.");
  expect(await etapaDoCard()).toBe(etapas[1]);

  await page.getByRole("button", { name: "O que já mudei para você" }).click();
  await page.getByTestId("assistente-desfazer").click();
  await expect(cartao).toContainText("voltou a ser como era antes");
  expect(await etapaDoCard()).toBe(etapas[0]);
  await page.screenshot({ path: path.join(EVIDENCIA, "3-desfeito.png") });
});

test("⭐ no celular a porta está na barra de baixo, e o texto que vai ao grupo aparece inteiro", async ({ page }) => {
  await propor({
    tipo: "postar_no_grupo",
    corpo: {},
    grupos: ["Grupo de teste"],
    quando: "terça, 05/01, às 10h",
    repete: null,
    chamam: [],
    texto: "Bom dia, pessoal! A reunião de hoje é às 15h.",
    marcar_todos: false,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await entrar(page);
  await page.locator("[data-barra-inferior]").getByRole("link", { name: "Assistente" }).click();
  await page.waitForURL(/\/app\/assistente/);
  await expect(page.getByTestId("assistente-texto-exato")).toHaveText("Bom dia, pessoal! A reunião de hoje é às 15h.");
  await expect(page.getByText("Vou mandar esta mensagem no grupo, você confirma?")).toBeVisible();
  const largura = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(largura).toBeLessThanOrEqual(0);
  await page.screenshot({ path: path.join(EVIDENCIA, "4-celular.png") });
});

test("⭐ com a chave da empresa desligada, o assistente some do menu", async ({ page }) => {
  await admin.from("organizations").update({ settings: settingsDeAntes }).eq("id", creds.org_id);
  await entrar(page);
  await expect(page.getByTestId("assistente-no-topo")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Assistente", exact: true })).toHaveCount(0);
});
