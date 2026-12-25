"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";

/** A resposta de quem administra a instalação a um pedido sob medida (PC-107). */
export function RespostaDoPedido({ id, atual }: { id: string; atual: string | null }) {
  const t = useT();
  const router = useRouter();
  const [texto, setTexto] = useState(atual ?? "");
  const [salvando, setSalvando] = useState(false);

  async function salvar(e: FormEvent) {
    e.preventDefault();
    setSalvando(true);
    try {
      await apiClient.patch(`/api/v1/admin/assistente/pedidos/${id}`, { resposta: texto });
      toast.success(t("Resposta enviada."));
      router.refresh();
    } catch {
      toast.error(t("Não consegui salvar."));
    } finally {
      setSalvando(false);
    }
  }

  return (
    <form onSubmit={salvar} className="space-y-2">
      <Textarea value={texto} onChange={(e) => setTexto(e.target.value)} rows={3} maxLength={2000} aria-label={t("Resposta para o escritório")} placeholder={t("Valor, prazo e o que você precisa deles")} />
      <Button type="submit" size="sm" disabled={salvando || !texto.trim() || texto.trim() === atual}>
        {atual ? t("Trocar a resposta") : t("Responder")}
      </Button>
    </form>
  );
}
