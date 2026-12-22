import { notFound, redirect } from "next/navigation";
import { requireAuth, resolveActiveOrg } from "@/lib/auth/server";
import { configFunilPorEtapa } from "@/lib/kanban/funil-por-etapa";
import { createClient } from "@/lib/supabase/server";
import { PipelinePageClient } from "./_client";

export const dynamic = "force-dynamic";

export default async function PipelinePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requireAuth();
  const activeOrg = await resolveActiveOrg(user);
  if (!activeOrg) redirect("/app");

  const { id } = await params;
  const supabase = await createClient();
  // Mesma razão da Agenda: a RLS é piso, não escopo. Sem este filtro o funil de
  // OUTRA organização do mesmo usuário abre, e o quadro monta com as etapas de
  // um lugar e o cabeçalho de outro.
  const { data: pipeline } = await supabase
    .from("crm_pipelines")
    .select("id, name, vocabulary")
    .eq("organization_id", activeOrg.orgId)
    .eq("id", id)
    .maybeSingle();
  if (!pipeline) notFound();
  // A lista que alimenta o seletor de troca rápida: os mesmos vivos da tela de
  // Funis (`app/app/kanban/page.tsx`), só `id` + `name`. Arquivado não entra —
  // trocar para um funil que não recebe negócio seria destino que não existe.
  // PC-096: a chave "poucos cards por etapa" vem junto. A leitura que falhou cai
  // no quadro de sempre — a chave é conforto, e não pode impedir o funil de abrir.
  const [{ data: funis }, { data: org }] = await Promise.all([
    supabase
      .from("crm_pipelines")
      .select("id, name")
      .eq("organization_id", activeOrg.orgId)
      .eq("is_archived", false)
      .order("position"),
    supabase.from("organizations").select("settings").eq("id", activeOrg.orgId).maybeSingle(),
  ]);
  return (
    <PipelinePageClient
      pipelineId={id}
      initialName={pipeline.name}
      role={activeOrg.role}
      funis={funis ?? []}
      poucosPorEtapa={configFunilPorEtapa(org?.settings).ligado}
    />
  );
}
