#!/usr/bin/env bash
# PC-067: o update.sh troca só as tags x86 NOWEB conhecidas por travar.
set -u
cd "$(dirname "$0")/../.."
# shellcheck disable=SC1091
. hostgator-setup-kit/_common.sh >/dev/null 2>&1 || true
set +e  # o _common.sh liga -e; aqui o retorno 1 e o que se mede
falhas=0
espera() { # <esperado 0|1> <arq> <imagem>
  waha_x86_conhecida_defeituosa "$2" "$3"; r=$?
  if [ "$r" != "$1" ]; then echo "FALHOU: $2 '$3' → $r (esperado $1)"; falhas=$((falhas+1)); fi
}
espera 0 x86_64 ""
espera 0 x86_64 devlikeapro/waha:latest-2026.7.2
espera 0 x86_64 devlikeapro/waha:latest-2026.10.1
espera 0 x86_64 devlikeapro/waha
espera 1 x86_64 devlikeapro/waha:latest-2026.11.1
espera 1 x86_64 devlikeapro/waha-plus:latest-2026.10.1
espera 1 x86_64 devlikeapro/waha:gows-2026.10.1
espera 1 aarch64 devlikeapro/waha:latest-2026.10.1
espera 1 arm64 ""
[ "$WAHA_X86_CORRIGIDA" = devlikeapro/waha:latest-2026.11.1 ] || { echo "FALHOU: alvo"; falhas=$((falhas+1)); }
[ "$falhas" = 0 ] && echo "ok: waha-x86-defeituosa" || exit 1
