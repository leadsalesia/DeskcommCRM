/**
 * Servidor MCP das portas da agência (multiempresa).
 *
 * Diferença para `lib/mcp/server.ts` (uma chave = uma organização): aqui a
 * organização vem POR CHAMADA, no argumento `organization_id`, e é conferida
 * contra o banco antes de qualquer coisa. Regras da PM aprovada em 30/10/2026:
 *
 *   - `crm_list_organizations` diz quais organizações existem (id + nome);
 *   - toda outra ferramenta EXIGE `organization_id` — sem ele, erro de validação;
 *     nada de "aplicar em todas" numa chamada só;
 *   - toda resposta traz `organizacao: { id, nome }`, para nenhum número sair
 *     sem origem.
 *
 * O handler de cada ferramenta é o MESMO da rota de sempre, com o `ctx` da
 * organização pedida: o filtro por `organization_id` que todo handler já faz é
 * o que isola uma organização da outra também aqui.
 *
 * Quais ferramentas cada porta vê sai de `ferramentasDaPorta` — a Leitura só
 * recebe as de categoria `read` (nenhuma de escrita é sequer registrada); a
 * Admin recebe a lista fechada de `porta-admin.ts`, com máscara na saída, foto
 * de antes e depois na auditoria e aviso ao dono a cada alteração em empresa
 * cliente; a Ficha (PC-036) recebe SÓ as quatro do Leitor pelo Claude
 * (`ferramentas-da-ficha.ts`) — nenhuma ferramenta do CRM entra nela.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { ModuloOpcional } from "@/lib/instalacao/modulos";
import { capacidadesDaOrganizacao } from "@/lib/organizacao/capacidades";
import { ehOperante } from "@/lib/organizacao/operante";
import { createAdminClient } from "@/lib/supabase/admin";
import { registrarChamadaDeIa } from "@/lib/ai/usage/registrar-chamada";
import { acaoDaAgenciaCobrada, TOKENS_POR_ACAO_DA_AGENCIA } from "@/lib/channels/agenda-dos-grupos/cobranca";

import { auditMcpToolCall } from "../audit";
import { McpAuthError, ensureRole, ensureScope, type McpAuthResult } from "../auth";
import { verificarTetoMcp } from "../rate-limit";
import { tamanhoDoResultado } from "../resultado-bytes";
import { allTools } from "../tools";
import { deCapacidadeDesligada, deModuloDesligado } from "../tools/catalog";
import type { McpContext, McpToolDefinition } from "../types";
import { higienizarUuidsDeAterro } from "../uuid-de-aterro";

import { avisarDonoDaAlteracao, enviarAvisoAoDono, resumirAlteracao } from "./alerta";
import { PAPEL_DA_PORTA, type ChaveDaAgenciaValidada } from "./auth";
import { FERRAMENTAS_EXCLUSIVAS_DA_PORTA_ADMIN } from "./ferramentas-do-agente";
import { FERRAMENTAS_DO_NUMERO_NA_PORTA_ADMIN } from "./ferramentas-do-numero";
import { crmLerFichas, FERRAMENTAS_DA_PORTA_FICHA } from "./ferramentas-da-ficha";
import { FERRAMENTAS_EXCLUSIVAS_DA_PORTA_LEITURA } from "./ferramentas-do-custo";
import { NUNCA_NA_PORTA_ADMIN, aplicarMascara, regraDaPortaAdmin } from "./porta-admin";
import { ACOES_DO_CRM, filtrarAcoes } from "./acoes-do-crm";
import { METODOS, dependenciasReais, executarAcao } from "./executar-acao";
import type { PortaDaAgencia } from "./portas";

const SERVER_NAME = "crm-agencia";
const SERVER_VERSION = "0.1.0";

/** Estados de organização que a agência ainda enxerga (anonimizada e arquivada saem). */
const STATUS_VISIVEIS = ["active", "suspended"] as const;

export const ORGANIZATION_ID_DESCRICAO =
  "Id da organização (escritório) em que esta chamada age. Obrigatório. Pegue em crm_list_organizations.";

/** As ferramentas que a porta registra. Exportada para o teste conferir a fronteira. */
export function ferramentasDaPorta(
  porta: PortaDaAgencia,
  ferramentas: readonly McpToolDefinition[] = allTools,
  exclusivasDaAdmin: readonly McpToolDefinition[] = [
    ...FERRAMENTAS_EXCLUSIVAS_DA_PORTA_ADMIN,
    ...FERRAMENTAS_DO_NUMERO_NA_PORTA_ADMIN,
  ],
  /**
   * PC-035: o custo de IA por resposta só existe na porta Leitura (fora de `allTools`).
   * PC-036: as fichas do Leitor também (a conferência das 17h10).
   */
  exclusivasDaLeitura: readonly McpToolDefinition[] = [
    ...FERRAMENTAS_EXCLUSIVAS_DA_PORTA_LEITURA,
    crmLerFichas as unknown as McpToolDefinition,
  ],
  /** PC-036: a porta Ficha só tem as do Leitor pelo Claude (fora de `allTools`). */
  daFicha: readonly McpToolDefinition[] = FERRAMENTAS_DA_PORTA_FICHA,
): McpToolDefinition[] {
  if (porta === "ficha") return [...daFicha];
  if (porta === "leitura") {
    // A régua é a mesma para as exclusivas: só categoria `read` entra nesta porta.
    return [...ferramentas, ...exclusivasDaLeitura].filter((t) => t.category === "read");
  }
  // Admin: lista fechada (`porta-admin.ts`) e, por cima, a lista do nunca. As
  // exclusivas (prompt do agente e funil de cada número) só existem aqui — não
  // estão em `allTools`.
  const nunca = new Set<string>(NUNCA_NA_PORTA_ADMIN);
  return [...ferramentas, ...exclusivasDaAdmin].filter(
    (t) => regraDaPortaAdmin(t.name) !== null && !nunca.has(t.name),
  );
}

/**
 * PC-087 · CRM_Admin completo: com o módulo `agencia_admin_completo` ligado, a
 * porta Admin recebe TODAS as ferramentas do CRM (as de `allTools`, as
 * exclusivas da Admin, da Leitura e da Ficha), sem a lista fechada, sem a lista
 * do nunca e sem máscara na saída — decisão do João de 18/12/2026, que
 * substitui o bloqueio de envio da PM de 30/10. Os portões continuam na regra do
 * projeto (OK escrito antes de mandar mensagem, publicar, ligar ou apagar).
 */
export function ferramentasDaPortaCompleta(
  listas: ReadonlyArray<readonly McpToolDefinition[]> = [
    allTools,
    FERRAMENTAS_EXCLUSIVAS_DA_PORTA_ADMIN,
    FERRAMENTAS_DO_NUMERO_NA_PORTA_ADMIN,
    FERRAMENTAS_EXCLUSIVAS_DA_PORTA_LEITURA,
    [crmLerFichas as unknown as McpToolDefinition],
    FERRAMENTAS_DA_PORTA_FICHA,
  ],
): McpToolDefinition[] {
  const vistas = new Set<string>();
  const saida: McpToolDefinition[] = [];
  for (const lista of listas) {
    for (const t of lista) {
      if (vistas.has(t.name)) continue;
      vistas.add(t.name);
      saida.push(t);
    }
  }
  return saida;
}

/** O módulo da instalação que abre a porta Admin inteira (PC-087). Só vale na porta Admin. */
export function portaAdminCompleta(porta: PortaDaAgencia, modulos: readonly ModuloOpcional[]): boolean {
  return porta === "admin" && modulos.includes("agencia_admin_completo");
}

interface OrganizacaoAlvo {
  id: string;
  nome: string;
  operante: boolean;
}

async function organizacaoAlvo(
  db: ReturnType<typeof createAdminClient>,
  id: string,
): Promise<OrganizacaoAlvo> {
  const { data, error } = await db
    .from("organizations")
    .select("id, display_name, status")
    .eq("id", id)
    .in("status", [...STATUS_VISIVEIS])
    .maybeSingle();
  if (error) throw new McpAuthError(-32603, 500, "Organization lookup failed.");
  if (!data) {
    throw new McpAuthError(
      -32602,
      404,
      "Organization not found. Call crm_list_organizations to get a valid organization_id.",
      "organizacao_nao_encontrada",
    );
  }
  return { id: data.id as string, nome: data.display_name as string, operante: ehOperante(data.status as string) };
}

export function createServidorDaAgencia(
  chave: ChaveDaAgenciaValidada,
  requestId: string,
  modulosLigados: readonly ModuloOpcional[] = [],
): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const supabase = createAdminClient();
  const completo = portaAdminCompleta(chave.porta, modulosLigados);
  // PC-087: a porta inteira roda como admin da organização (a tela inteira).
  const papel = completo ? ("admin" as const) : PAPEL_DA_PORTA[chave.porta];
  // A Ficha grava (só a ficha): leitura e escrita, com a lista fechada de ferramentas dela.
  const escoposDaChamada = chave.porta === "leitura" ? ["mcp:read"] : ["mcp:read", "mcp:write"];

  function authDaOrganizacao(organizationId: string): McpAuthResult {
    return {
      organizationId,
      role: papel,
      actor: { type: "api_token", id: chave.apiTokenId, role: papel },
      apiTokenId: chave.apiTokenId,
      scopes: escoposDaChamada,
    };
  }

  function ctxDe(auth: McpAuthResult): McpContext {
    return {
      organizationId: auth.organizationId,
      role: auth.role,
      actor: auth.actor,
      apiTokenId: auth.apiTokenId,
      requestId,
      supabase,
    };
  }

  // ── PC-087 · crm_listar_acoes e crm_executar_acao (só na porta completa) ──
  function registrarAcoesDoCrm(): void {
    server.registerTool(
      "crm_listar_acoes",
      {
        description:
          "Lista as rotas do CRM (/api/v1/...) que crm_executar_acao pode chamar, com os métodos de cada uma. " +
          "São as mesmas que os botões da tela usam. Filtre por um pedaço do caminho (ex.: 'automation-rules', " +
          "'message-templates', 'pipelines', 'ai/agents', 'settings'); sem filtro devolve só os grupos.",
        inputSchema: {
          filtro: z.string().max(120).optional().describe("Pedaço do caminho para filtrar. Vazio = só os grupos."),
        },
      },
      async (rawArgs) => {
        const filtro = typeof rawArgs?.filtro === "string" ? rawArgs.filtro : "";
        const resultado = filtrarAcoes(ACOES_DO_CRM, filtro);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(resultado) }],
          structuredContent: resultado as unknown as Record<string, unknown>,
        };
      },
    );

    server.registerTool(
      "crm_executar_acao",
      {
        description:
          "Executa qualquer ação da tela do CRM numa organização: chama a rota /api/v1/... com o método e o corpo " +
          "JSON que o botão usaria, como o usuário 'Agência · Claude' com papel admin naquela organização (sessão de " +
          "até 5 min, aberta e fechada nesta chamada). Use crm_listar_acoes para achar a rota. Rotas de plataforma " +
          "(/admin), login, cron, sistema, MCP e chaves de API são recusadas. Devolve o status HTTP e a resposta da rota.",
        inputSchema: {
          organization_id: z.string().uuid().describe(ORGANIZATION_ID_DESCRICAO),
          metodo: z.enum(METODOS).describe("GET, POST, PUT, PATCH ou DELETE."),
          caminho: z
            .string()
            .min(8)
            .max(500)
            .describe("Caminho da rota com ids e query, ex.: /api/v1/automation-rules ou /api/v1/pipelines/<id>/stages"),
          corpo: z.unknown().optional().describe("Corpo JSON da chamada (POST, PUT, PATCH, DELETE). Omitir em GET."),
        },
      },
      async (rawArgs) => {
        const startedAt = Date.now();
        const organizationId = String(rawArgs.organization_id);
        const metodo = rawArgs.metodo;
        const caminho = String(rawArgs.caminho);
        // Na auditoria vai só método e caminho: o corpo pode levar texto de mensagem ou dado de contato.
        // Revisão do PC-087 (ajuste B): sem a query (pode levar telefone ou nome de busca).
        const argsAudit = { metodo, caminho: caminho.split("?")[0] };
        let ctxDaAuditoria = ctxDe(authDaOrganizacao(chave.organizacaoDaChave));
        try {
          const auth = authDaOrganizacao(organizationId);
          await verificarTetoMcp(auth, metodo === "GET" ? "read" : "write");
          const org = await organizacaoAlvo(supabase, organizationId);
          ctxDaAuditoria = ctxDe(auth);
          const r = await executarAcao(
            { requestId, organizationId: org.id, metodo, caminho, corpo: rawArgs.corpo },
            dependenciasReais(supabase),
          );
          const resposta = { organizacao: { id: org.id, nome: org.nome }, status: r.status, cortada: r.cortada, resposta: r.resposta };
          // PC-092: o trabalho da agência na agenda dos grupos desconta da franquia de tokens da organização.
          if (acaoDaAgenciaCobrada(metodo, caminho, r.status)) {
            await registrarChamadaDeIa(supabase, {
              organization_id: org.id,
              purpose: "agencia_agenda_dos_grupos",
              provider: "anthropic",
              model: "claude-agencia",
              input_tokens: TOKENS_POR_ACAO_DA_AGENCIA,
              output_tokens: 0,
              cost_cents: 0,
              latency_ms: Date.now() - startedAt,
            });
          }
          await auditMcpToolCall({
            ctx: ctxDaAuditoria,
            toolName: "crm_executar_acao",
            args: argsAudit,
            durationMs: Date.now() - startedAt,
            success: r.status < 400,
            resultBytes: tamanhoDoResultado(resposta),
            resultSummary: `${metodo} ${caminho.split("?")[0]} -> ${r.status}`,
            portaDaAgencia: chave.porta,
          });
          if (metodo !== "GET" && org.id !== chave.organizacaoDaChave) {
            void avisarDonoDaAlteracao(supabase, {
              criadaPor: chave.criadaPor,
              organizacao: { id: org.id, nome: org.nome },
              resumo: {
                ferramenta: `crm_executar_acao · ${metodo} ${caminho.split("?")[0]} (status ${r.status})`,
                argumentos: ["caminho", "corpo", "metodo"],
                ids: {},
              },
              requestId,
            });
          }
          return {
            ...(r.status >= 400 ? { isError: true } : {}),
            content: [{ type: "text" as const, text: JSON.stringify(resposta) }],
            structuredContent: resposta as Record<string, unknown>,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : "unknown_error";
          await auditMcpToolCall({
            ctx: ctxDaAuditoria,
            toolName: "crm_executar_acao",
            args: { organization_id: organizationId, ...argsAudit },
            durationMs: Date.now() - startedAt,
            success: false,
            errorMessage: message,
            portaDaAgencia: chave.porta,
          });
          return { isError: true, content: [{ type: "text" as const, text: message }] };
        }
      },
    );
  }

  // ── crm_list_organizations ──────────────────────────────────────────────
  server.registerTool(
    "crm_list_organizations",
    {
      description:
        "Lista as organizações (escritórios) que esta chave alcança: id, nome e se está operando. " +
        "Use o id como organization_id em todas as outras ferramentas.",
      inputSchema: {},
    },
    async () => {
      const startedAt = Date.now();
      const { data, error } = await supabase
        .from("organizations")
        .select("id, display_name, status")
        .in("status", [...STATUS_VISIVEIS])
        .order("display_name", { ascending: true });
      const resultado = error
        ? null
        : {
            organizacoes: (data ?? []).map((o) => ({
              id: o.id as string,
              nome: o.display_name as string,
              operando: ehOperante(o.status as string),
            })),
          };
      // A auditoria precisa de uma organização: a da própria chave.
      await auditMcpToolCall({
        ctx: ctxDe(authDaOrganizacao(chave.organizacaoDaChave)),
        toolName: "crm_list_organizations",
        args: {},
        durationMs: Date.now() - startedAt,
        success: !error,
        portaDaAgencia: chave.porta,
        ...(error ? { errorMessage: error.message } : {}),
        ...(resultado ? { resultSummary: `${resultado.organizacoes.length} organizations` } : {}),
      });
      if (!resultado) return { isError: true, content: [{ type: "text" as const, text: "Organization list failed." }] };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(resultado) }],
        structuredContent: resultado,
      };
    },
  );

  // ── as ferramentas do CRM, com organization_id obrigatório ───────────────
  if (completo) registrarAcoesDoCrm();

  for (const tool of completo ? ferramentasDaPortaCompleta() : ferramentasDaPorta(chave.porta)) {
    if (deModuloDesligado(tool.name, modulosLigados)) continue;
    const shape = {
      organization_id: z.string().uuid().describe(ORGANIZATION_ID_DESCRICAO),
      ...tool.inputSchema,
    };
    server.registerTool(
      tool.name,
      { description: `${tool.description}\n\nPorta da agência: informe organization_id.`, inputSchema: shape },
      async (rawArgs) => {
        const startedAt = Date.now();
        const { organization_id: organizationId, ...resto } = (rawArgs ?? {}) as Record<string, unknown>;
        const higiene = higienizarUuidsDeAterro(tool.inputSchema as Record<string, z.ZodTypeAny>, resto);
        const args = higiene.limpos;
        const argsAudit = tool.redigirParaAuditoria ? tool.redigirParaAuditoria(args) : args;
        const auth = authDaOrganizacao(String(organizationId));
        const ctx = ctxDe(auth);
        // Até a organização ser conferida, a auditoria vai na organização da
        // chave: um id que não existe estouraria a FK de `api_audit_log` e a
        // tentativa ficaria sem rastro.
        let ctxDaAuditoria = ctxDe(authDaOrganizacao(chave.organizacaoDaChave));

        try {
          await verificarTetoMcp(auth, tool.category);
          const org = await organizacaoAlvo(supabase, auth.organizationId);
          ctxDaAuditoria = ctx;
          if (!org.operante && !tool.permiteOrgSuspensa) {
            throw new McpAuthError(
              -32002,
              403,
              "Organization suspended: only privacy (LGPD) tools answer until the account is reactivated.",
              "org_suspended",
            );
          }
          if (deCapacidadeDesligada(tool.name, await capacidadesDaOrganizacao(supabase, org.id))) {
            throw new McpAuthError(-32002, 403, "This capability is turned off in this organization.");
          }
          ensureScope(auth.scopes, tool.requiresScope);
          ensureRole(auth.role, tool.requiresRole);

          // Porta Admin: foto do alvo antes, máscara na saída, foto depois.
          const regra = chave.porta === "admin" ? regraDaPortaAdmin(tool.name) : null;
          const ehEscrita = tool.category !== "read";
          const antes = regra?.foto && ehEscrita ? await regra.foto(supabase, org.id, args) : undefined;

          const bruto = await tool.handler(args as never, ctx);
          const motivoDoVazio = tool.motivoDoVazio?.(bruto) ?? null;
          // PC-087: a porta completa devolve o resultado inteiro, como a tela.
          const result = regra?.projetar && !completo ? aplicarMascara(bruto, regra.projetar) : bruto;
          const resposta = { organizacao: { id: org.id, nome: org.nome }, resultado: result };
          const depois = regra?.foto && ehEscrita ? await regra.foto(supabase, org.id, args) : undefined;

          await auditMcpToolCall({
            ctx,
            toolName: tool.name,
            args: argsAudit,
            durationMs: Date.now() - startedAt,
            success: motivoDoVazio === null,
            resultBytes: tamanhoDoResultado(resposta),
            portaDaAgencia: chave.porta,
            ...(regra && ehEscrita ? { antesEDepois: { antes, depois } } : {}),
            ...(motivoDoVazio === null ? {} : { desfecho: "sem_resultado" as const, motivo: motivoDoVazio }),
          });

          // Aviso próprio da ferramenta (pedido de publicação): sempre.
          // Senão, alteração em empresa CLIENTE (não a da agência): aviso genérico.
          if (regra?.aviso) {
            void enviarAvisoAoDono(supabase, chave.criadaPor, regra.aviso({ id: org.id, nome: org.nome }, bruto));
          } else if (chave.porta === "admin" && ehEscrita && org.id !== chave.organizacaoDaChave) {
            void avisarDonoDaAlteracao(supabase, {
              criadaPor: chave.criadaPor,
              organizacao: { id: org.id, nome: org.nome },
              resumo: resumirAlteracao(tool.name, args),
              requestId,
            });
          }

          return {
            content: [{ type: "text" as const, text: JSON.stringify(resposta) }],
            structuredContent: resposta as Record<string, unknown>,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : "unknown_error";
          await auditMcpToolCall({
            ctx: ctxDaAuditoria,
            toolName: tool.name,
            args: { organization_id: organizationId, ...argsAudit },
            durationMs: Date.now() - startedAt,
            success: false,
            errorMessage: message,
            portaDaAgencia: chave.porta,
          });
          return { isError: true, content: [{ type: "text" as const, text: message }] };
        }
      },
    );
  }

  return server;
}
