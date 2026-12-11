"use client";
import { useEffect, useRef } from "react";
import { useT } from "@/hooks/i18n/useT";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Microphone } from "@/lib/ui/icons";
import { formatBytes } from "@/components/inbox/media/media-utils";

interface Props {
  /** O arquivo escolhido em "+" › Áudio. `null` = diálogo fechado. */
  file: File | null;
  sending: boolean;
  onCancel: () => void;
  onSend: () => void;
}

/**
 * PC-074 — prévia do áudio do computador antes de sair como nota de voz.
 *
 * Sem legenda: nota de voz não tem texto junto (o canal por QR descarta, o
 * oficial recusa). O operador ouve o que escolheu e só então envia — arquivo
 * errado é o risco real de escolher do disco, e a gravação não tem esse risco.
 */
export function AudioFilePreviewDialog({ file, sending, onCancel, onSend }: Props) {
  const t = useT();
  // URL criada e revogada no MESMO efeito e entregue direto ao player: com
  // `useMemo` + limpeza, o modo estrito do React revogava a URL e o player
  // quebrava em desenvolvimento.
  const playerRef = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const player = playerRef.current;
    if (!file || !player) return;
    const url = URL.createObjectURL(file);
    player.src = url;
    return () => {
      player.removeAttribute("src");
      URL.revokeObjectURL(url);
    };
  }, [file]);

  if (!file) return null;

  return (
    <Dialog open onOpenChange={(open) => !open && !sending && onCancel()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("Enviar como áudio gravado")}</DialogTitle>
          <DialogDescription>
            {t("O cliente recebe como áudio de voz, igual ao gravado no microfone.")}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 rounded-lg bg-muted/40 p-3">
          <div className="flex items-center gap-3">
            <Microphone size={24} weight="duotone" className="text-primary" aria-hidden />
            <div className="min-w-0 text-sm">
              <p className="truncate font-medium">{file.name}</p>
              <p className="text-xs text-muted-foreground">{formatBytes(file.size)}</p>
            </div>
          </div>
          <audio ref={playerRef} controls className="w-full" aria-label={t("Ouvir o áudio")} />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel} disabled={sending}>
            {t("Cancelar")}
          </Button>
          <Button onClick={onSend} disabled={sending}>
            {sending ? t("Enviando…") : t("Enviar")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
