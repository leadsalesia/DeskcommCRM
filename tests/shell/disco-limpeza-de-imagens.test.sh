#!/usr/bin/env bash
# PC-082 — a limpeza do disco do kit.
#
# Prende: (1) `limpar_imagens_antigas` usa `docker image prune -a` com o filtro
# de 20 dias (480h) — a regra do dono —, nunca `system prune`, nunca volume;
# (2) não lança quando o docker falha; (3) `uso_do_disco_pct` devolve um número;
# (4) o update.sh chama a limpeza só no ramo de sucesso, e o agent.sh manda o
# disco no heartbeat e só limpa acima do limite.
set -euo pipefail
cd "$(dirname "$0")/../.."
KIT=hostgator-setup-kit
falhou=0
erro() { echo "✖ $*"; falhou=1; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/disco-teste.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
cat > "$TMP/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$CHAMADAS"
case "$1 $2" in
  "image prune") [ -n "${FALHAR:-}" ] && exit 1; echo "Deleted Images:"; echo "Total reclaimed space: 12.5GB" ;;
  "info --format") echo "/" ;;
esac
STUB
chmod +x "$TMP/bin/docker"
export CHAMADAS="$TMP/chamadas"

saida="$(PATH="$TMP/bin:$PATH" bash -c "source $KIT/_common.sh >/dev/null 2>&1; limpar_imagens_antigas")"
grep -q -- 'image prune -a -f --filter until=480h' "$CHAMADAS" || erro "não usou prune -a com until=480h: $(cat "$CHAMADAS")"
grep -q 'system prune\|volume' "$CHAMADAS" && erro "a limpeza tocou em system prune ou volume"
case "$saida" in *"liberado: 12.5GB"*) ;; *) erro "não contou o espaço liberado: $saida" ;; esac

: > "$CHAMADAS"
PATH="$TMP/bin:$PATH" FALHAR=1 bash -c "source $KIT/_common.sh >/dev/null 2>&1; limpar_imagens_antigas" >/dev/null \
  || erro "limpar_imagens_antigas lançou quando o docker falhou"

pct="$(PATH="$TMP/bin:$PATH" bash -c "source $KIT/_common.sh >/dev/null 2>&1; uso_do_disco_pct")"
case "$pct" in ''|*[!0-9]*) erro "uso_do_disco_pct não devolveu número: '$pct'" ;; esac

# update.sh: a limpeza é a ÚLTIMA coisa e só com a atualização concluída
# (antes disso uma saída != 0 faz o agent.sh voltar para a imagem anterior).
ultima="$(grep -n 'limpar_imagens_antigas' $KIT/update.sh | tail -1 | cut -d: -f1)"
depois="$(awk -v n="$ultima" 'NR>n && /^[^#[:space:]]/ && !/^fi$/' $KIT/update.sh | head -1)"
[ -n "$ultima" ] && [ -z "$depois" ] || erro "update.sh tem comando depois da limpeza: '$depois'"
grep -q 'UPDATE_STATUS:-}" = "concluído"' $KIT/update.sh || erro "a limpeza do update.sh não exige a atualização concluída"
grep -q '^\.ultima-limpeza-do-disco$' .gitignore || erro ".ultima-limpeza-do-disco fora do .gitignore"

grep -q 'disco_usado_pct' $KIT/agent.sh || erro "agent.sh não manda o disco no heartbeat"
grep -q 'LIMITE_DO_DISCO_PCT' $KIT/agent.sh || erro "agent.sh não respeita o limite"
grep -q 'flock -n "$LOCK" true' $KIT/agent.sh || erro "agent.sh pode limpar no meio de uma atualização"

[ "$falhou" -eq 0 ] && echo "✓ disco-limpeza-de-imagens: ok"
exit "$falhou"
