import { requirePlatformAdmin } from "@/lib/auth/requirePlatformAdmin";
import { traduzir } from "@/lib/i18n/dicionario";
import { normalizarIdioma } from "@/lib/i18n/idiomas";
import { createAdminClient } from "@/lib/supabase/admin";
import type { AcaoPronta } from "@/lib/assistente/acoes";

import { RespostaDoPedido } from "./_resposta";

export const dynamic = "force-dynamic";
export const metadata = { title: "Pedidos das empresas" };

interface Linha {
  id: string;
  status: string;
  acao: Extract<AcaoPronta, { tipo: "chamar_o_time" }>;
  resposta: string | null;
  confirmado_em: string | null;
  organizations: { display_name: string } | null;
}

/** PC-107 — o que as empresas pediram sob medida pelo assistente do CRM, os sem resposta primeiro. */
export default async function PedidosDasEmpresasPage() {
  const { user } = await requirePlatformAdmin();
  const idioma = normalizarIdioma((user.user_metadata?.locale as string | undefined) ?? null);
  const t = (texto: string) => traduzir(texto, idioma);
  const { data, error } = await createAdminClient()
    .from("assistente_pedidos")
    .select("id, status, acao, resposta, confirmado_em, organizations(display_name)")
    .in("status", ["enviado", "respondido"])
    .order("status", { ascending: true })
    .order("confirmado_em", { ascending: false })
    .limit(100);
  const pedidos = (data ?? []) as unknown as Linha[];
  const quando = new Intl.DateTimeFormat(idioma, { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" });

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">{t("Pedidos das empresas")}</h1>
        <p className="text-sm text-muted-foreground">
          {t("O que cada escritório pediu sob medida pelo assistente do CRM. Sua resposta aparece na conversa de quem pediu.")}
        </p>
      </header>
      {error ? <p role="alert">{t("Não consegui ler os pedidos agora.")}</p> : null}
      {!error && pedidos.length === 0 ? <p className="text-sm text-muted-foreground">{t("Nenhum pedido ainda.")}</p> : null}
      <ul className="space-y-4">
        {pedidos.map((p) => (
          <li key={p.id} className="space-y-3 rounded-lg border p-4 text-sm" data-testid="pedido-da-empresa" data-status={p.status}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-base font-semibold">{p.organizations?.display_name ?? p.acao.escritorio}</h2>
              <span className="text-muted-foreground">
                {p.status === "enviado" ? t("Sem resposta") : t("Respondido")}
                {p.confirmado_em ? ` · ${quando.format(new Date(p.confirmado_em))}` : ""}
              </span>
            </div>
            <p className="whitespace-pre-wrap">{p.acao.resumo}</p>
            <p className="text-muted-foreground">
              {t("Sob medida")}: {p.acao.time_faz}
            </p>
            {p.acao.eu_faco ? (
              <p className="text-muted-foreground">
                {t("O assistente já resolve")}: {p.acao.eu_faco}
              </p>
            ) : null}
            <RespostaDoPedido id={p.id} atual={p.resposta} />
          </li>
        ))}
      </ul>
    </div>
  );
}
