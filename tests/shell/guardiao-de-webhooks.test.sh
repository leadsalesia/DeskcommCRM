#!/usr/bin/env bash
# PC-116 — a atualizacao do servidor nao perde mensagem que chega por webhook.
#
# Duas metades, porque sao duas coisas que podem quebrar:
#
#   1. O GUARDIAO em si (hostgator-setup-kit/manutencao/guardiao.mjs), provado com
#      sockets de verdade por tests/shell/guardiao-de-webhooks.mjs: guardar com o
#      CRM parado, reentregar na ordem com cabecalhos e corpo originais, repassar
#      com o CRM de pe, nao perder o que sobra quando o CRM nao volta.
#
#   2. A LIGACAO dele no kit (manutencao.sh): o `docker run` que o sobe, o piso
#      (o aviso antigo em nginx) quando ele nao pode subir, e `manutencao_desce`
#      que AVISA em vez de remover. Aqui o docker e um duble que anota o que
#      recebeu — nao ha daemon no CI deste teste.
#
# O que este arquivo NAO prova: o roteamento real do Docker (apelido de rede,
# rotulos do Traefik) e a troca de conteiner numa VPS. Isso e a atualizacao de
# prova descrita no PR.
set -uo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ" || exit 1
falhas=0
ok() { printf '  \342\234\223 %s\n' "$1"; }
nao() {
  printf '  \342\234\227 %s\n     esperava: %s\n     veio:     %s\n' "$1" "$2" "$3"
  falhas=$((falhas + 1))
}

echo "── parte 1: o guardiao, com sockets de verdade ──"
if node tests/shell/guardiao-de-webhooks.mjs; then
  ok "a prova do guardiao passou"
else
  nao "a prova do guardiao" "todos os casos verdes" "ha caso vermelho acima"
fi

echo "── parte 2: a ligacao no kit ──"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"
diario="$tmp/diario"
export diario

# O duble: anota tudo e responde so o que o cenario mandar.
#   APP_EXISTE=1          → `compose ... ps -aq app` devolve um id
#   APP_REDES="a b"       → as redes do conteiner do CRM
#   GUARDIAO_VIVO=1       → o conteiner deskcomm-manutencao esta rodando com o rotulo
cat > "$tmp/bin/docker" <<'DUBLE'
#!/usr/bin/env bash
echo "$*" >> "$diario"
case " $* " in
  *" ps -aq app "*) [ "${APP_EXISTE:-0}" = "1" ] && echo "abc123def" ;;
  # A ordem importa: a pergunta sobre o CRM tambem pede o estado, entao ela
  # vem antes da pergunta sobre o conteiner do aviso.
  *" inspect "*"{{.Name}}"*) echo "/crmteste-app-1|sha256:0123abcd|${APP_RODANDO:-true}|${APP_REDES:-crmteste_internal} " ;;
  # O guardiao de verdade grava `escutando=1` depois de assumir a porta.
  # A faixa de enderecos de cada rede; SEM_FAIXA=1 simula a rede que nao a informa.
  *" network inspect "*) [ "${SEM_FAIXA:-0}" = "1" ] || case " $* " in *" traefik "*) echo "172.30.0.0/16 " ;; *) echo "172.18.0.0/16 " ;; esac ;;
  *" ps --format "*) [ -n "${RODANDO:-}" ] && printf '%s\n' $RODANDO ;;
  *" inspect "*"deskcomm.guardiao"*) [ "${GUARDIAO_VIVO:-0}" = "1" ] && echo "true|1" ;;
  *" run "*"deskcomm.guardiao=1"*) [ "${GUARDIAO_VIVO:-0}" = "1" ] && printf 'escutando=1\n' > "$DESKCOMM_FILA_DE_WEBHOOKS/estado.txt" ;;
esac
exit 0
DUBLE
chmod +x "$tmp/bin/docker"
export PATH="$tmp/bin:$PATH"

# shellcheck disable=SC1091
. "$RAIZ/hostgator-setup-kit/_common.sh"
export KIT_DIR="$RAIZ/hostgator-setup-kit"
# shellcheck disable=SC1091
. "$KIT_DIR/manutencao.sh"
set +e

export COMPOSE_PROJECT_NAME=crmteste
export MANUTENCAO_PROVA_INTERVALO_S=0
export MANUTENCAO_PROVA_TENTATIVAS=2
export MANUTENCAO_ESPERA_DA_ENTREGA_S=0
fila="$tmp/fila"
export DESKCOMM_FILA_DE_WEBHOOKS="$fila"
linha_do_run() { grep -a '^run ' "$diario" | tail -1; }

echo "caso 20 — GUARDA DE VACUIDADE: as funcoes existem"
for f in manutencao_sobe manutencao_desce manutencao_sobe_guardiao manutencao_guardiao_de_pe manutencao_relata manutencao_fila_dir manutencao_reentrega_pendente manutencao_guardiao_avisado manutencao_subredes; do
  declare -F "$f" >/dev/null 2>&1 && ok "$f esta declarada" || nao "$f" "declarada em manutencao.sh" "ausente — os casos abaixo medem o nada"
done

echo "caso 21 — com o CRM encontrado, quem sobe e o guardiao (Caddy do kit)"
: > "$diario"
APP_EXISTE=1 GUARDIAO_VIVO=1 REVERSE_PROXY=caddy manutencao_sobe >/dev/null 2>&1
l="$(linha_do_run)"
case "$l" in *"--name deskcomm-manutencao"*"--network-alias app"*) ok "mesmo nome e mesmo apelido do aviso" ;; *) nao "nome e apelido" "--name deskcomm-manutencao ... --network-alias app" "$l" ;; esac
case "$l" in *"--network crmteste_internal"*) ok "na rede interna do projeto" ;; *) nao "rede" "--network crmteste_internal" "$l" ;; esac
case "$l" in *"--label deskcomm.guardiao=1"*) ok "com o rotulo que o distingue do aviso antigo" ;; *) nao "rotulo" "--label deskcomm.guardiao=1" "$l" ;; esac
case "$l" in *"GUARDIAO_APP_HOST=crmteste-app-1"*) ok "o alvo do repasse e o NOME do conteiner do CRM, nao o apelido" ;; *) nao "alvo" "GUARDIAO_APP_HOST=crmteste-app-1" "$l" ;; esac
case "$l" in *"--entrypoint node sha256:0123abcd /guardiao/guardiao.mjs"*) ok "roda com o node da imagem que o CRM ja usa (nada a baixar)" ;; *) nao "imagem" "--entrypoint node sha256:0123abcd /guardiao/guardiao.mjs" "$l" ;; esac
case "$l" in *"--read-only"*"--cap-drop ALL"*"no-new-privileges"*) ok "sem escrita fora da fila e sem privilegio" ;; *) nao "endurecimento" "--read-only --cap-drop ALL --security-opt no-new-privileges" "$l" ;; esac
case "$l" in *"-v $fila:/fila"*) ok "a fila e uma pasta do servidor" ;; *) nao "fila montada" "-v $fila:/fila" "$l" ;; esac
case "$l" in *"GUARDIAO_SUBREDES=172.18.0.0/16"*) ok "⛔ leva a faixa de enderecos da rede: o guardiao so fala com endereco de dentro dela" ;; *) nao "faixa da rede" "GUARDIAO_SUBREDES=172.18.0.0/16" "$l" ;; esac
grep -aq '^network connect' "$diario" && nao "uma rede so no Caddy" "(sem network connect)" "$(grep -a '^network connect' "$diario")" || ok "ja esta na rede interna: nao ha segunda rede a ligar"
case "$l" in *"GUARDIAO_EXIGE_APP=1"*) ok "com o CRM rodando, o guardiao tem de alcanca-lo antes de assumir a porta" ;; *) nao "prova de alcance" "GUARDIAO_EXIGE_APP=1" "$l" ;; esac
case "$l" in *"--env-file"* | *".env"*) nao "⛔ sem o .env do CRM" "(nenhuma chave do CRM no guardiao)" "$l" ;; *) ok "⛔ nenhuma chave do CRM vai para o guardiao" ;; esac
case "$l" in *"nginx:alpine"*) nao "nao subiu o aviso antigo junto" "(so o guardiao)" "$l" ;; *) ok "e o aviso antigo nao sobe junto" ;; esac
modo="$(stat -c '%a' "$fila" 2>/dev/null || stat -f '%Lp' "$fila" 2>/dev/null)"
[ "$modo" = "700" ] && ok "a pasta da fila nasce 700" || nao "permissao da fila" "700" "$modo"

echo "caso 22 — com proxy externo, o guardiao leva os MESMOS rotulos de roteamento do aviso"
: > "$diario"
APP_EXISTE=1 GUARDIAO_VIVO=1 APP_REDES="crmteste_internal traefik" REVERSE_PROXY=traefik DOMAIN="crm.exemplo.com.br" TRAEFIK_NETWORK=traefik manutencao_sobe >/dev/null 2>&1
l="$(linha_do_run)"
case "$l" in *"deskcomm.guardiao=1"*) ok "e o guardiao" ;; *) nao "guardiao no ramo do proxy externo" "--label deskcomm.guardiao=1" "$l" ;; esac
case "$l" in *"Host(\`crm.exemplo.com.br\`)"*"priority=500"*"loadbalancer.server.port=3000"*) ok "roteado pelo dominio, prioridade 500, porta 3000" ;; *) nao "rotulos" "Host(crm.exemplo.com.br) ... priority=500 ... port=3000" "$l" ;; esac
case "$l" in *"tls.certresolver="*) ok "com o certificado do resolvedor de verdade" ;; *) nao "certresolver" "tls.certresolver=<nome>" "$l" ;; esac
case "$l" in *"--network traefik"*"--network-alias app"* | *"--network-alias app"*"--network traefik"*) ok "na rede do proxy, e com o apelido (o terceiro arranjo)" ;; *) nao "rede e apelido" "--network traefik + --network-alias app" "$l" ;; esac

case "$l" in *"GUARDIAO_SUBREDES=172.30.0.0/16 172.18.0.0/16"*) ok "leva as faixas das DUAS redes" ;; *) nao "faixas das duas redes" "GUARDIAO_SUBREDES=172.30.0.0/16 172.18.0.0/16" "$l" ;; esac
grep -aq '^network connect --alias app crmteste_internal deskcomm-manutencao' "$diario" && ok "⛔ e entra TAMBEM na rede interna, com o apelido: e por ela que o WhatsApp por QR e as rotinas falam com o CRM" || nao "segunda rede" "network connect --alias app crmteste_internal deskcomm-manutencao" "$(grep -a 'network' "$diario" | tr '\n' ';')"

echo "caso 22b — ⛔ PISO: rede que nao informa a faixa de enderecos → aviso antigo"
# Sem a faixa nao ha como recusar um nome que resolva para FORA do Docker.
: > "$diario"
APP_EXISTE=1 GUARDIAO_VIVO=1 SEM_FAIXA=1 REVERSE_PROXY=caddy manutencao_sobe >/dev/null 2>&1
case "$(linha_do_run)" in *"deskcomm.guardiao"*) nao "piso sem faixa" "nginx:alpine" "$(linha_do_run)" ;; *"nginx:alpine"*) ok "sem faixa conhecida → aviso antigo" ;; *) nao "piso sem faixa" "nginx:alpine" "$(linha_do_run)" ;; esac

echo "caso 23 — ⛔ PISO: sem prova de que o CRM esta na rede, sobe o aviso antigo"
# O guardiao que nao alcanca o CRM mostraria o aviso com o sistema no ar e nunca
# sairia. Sem a prova, o comportamento e o de antes do PC-116.
: > "$diario"
APP_EXISTE=1 GUARDIAO_VIVO=1 APP_REDES="outra_rede" REVERSE_PROXY=caddy manutencao_sobe >/dev/null 2>&1
l="$(linha_do_run)"
case "$l" in *"nginx:alpine"*"deskcomm.guardiao"* | *"deskcomm.guardiao"*) nao "piso por rede" "nginx:alpine, sem guardiao" "$l" ;; *"nginx:alpine"*) ok "rede nao provada → aviso antigo" ;; *) nao "piso por rede" "run ... nginx:alpine" "$l" ;; esac

echo "caso 24 — ⛔ PISO: sem conteiner do CRM, sobe o aviso antigo"
: > "$diario"
APP_EXISTE=0 GUARDIAO_VIVO=1 REVERSE_PROXY=caddy manutencao_sobe >/dev/null 2>&1
l="$(linha_do_run)"
case "$l" in *"deskcomm.guardiao"*) nao "piso sem CRM" "nginx:alpine" "$l" ;; *"nginx:alpine"*"--network-alias app"* | *"--network-alias app"*"nginx:alpine"*) ok "sem CRM para repassar → aviso antigo, com o apelido" ;; *) nao "piso sem CRM" "run ... --network-alias app ... nginx:alpine" "$l" ;; esac

echo "caso 25 — ⛔ PISO: o guardiao morreu na partida → e removido e o aviso antigo assume"
: > "$diario"
(cd "$fila" && rm -f ./estado.txt)
APP_EXISTE=1 GUARDIAO_VIVO=0 REVERSE_PROXY=caddy manutencao_sobe >/dev/null 2>&1
n_runs="$(grep -ac '^run ' "$diario")"
[ "$n_runs" = "2" ] && ok "duas subidas: a do guardiao e, depois, a do aviso" || nao "duas subidas" "2" "$n_runs"
case "$(linha_do_run)" in *"nginx:alpine"*) ok "a que ficou e a do aviso antigo" ;; *) nao "aviso assume" "nginx:alpine" "$(linha_do_run)" ;; esac
[ "$(grep -ac '^rm -f deskcomm-manutencao' "$diario")" -ge 2 ] && ok "o guardiao morto foi removido antes" || nao "remocao do morto" "rm -f deskcomm-manutencao (2x)" "$(tr '\n' ';' < "$diario")"

echo "caso 26 — a chave de desligar: DESKCOMM_GUARDIAO_DE_WEBHOOKS=off"
: > "$diario"
APP_EXISTE=1 GUARDIAO_VIVO=1 DESKCOMM_GUARDIAO_DE_WEBHOOKS=off REVERSE_PROXY=caddy manutencao_sobe >/dev/null 2>&1
case "$(linha_do_run)" in *"deskcomm.guardiao"*) nao "chave off" "nginx:alpine" "$(linha_do_run)" ;; *"nginx:alpine"*) ok "com a chave em off, e o aviso antigo" ;; *) nao "chave off" "nginx:alpine" "$(linha_do_run)" ;; esac

echo "caso 27 — ⛔ manutencao_desce NAO remove o guardiao: avisa, e ele sai sozinho"
# E o que cobre a janela entre o `up -d` e o CRM responder (antes: 502), e o que
# faz a PRIMEIRA atualizacao — rodada pelo update.sh antigo — funcionar.
: > "$diario"
mkdir -p "$fila"
(cd "$fila" && rm -f ./pode-sair)
GUARDIAO_VIVO=1 manutencao_desce >/dev/null 2>&1
grep -aq '^rm -f deskcomm-manutencao' "$diario" && nao "guardiao fica" "sem 'rm -f deskcomm-manutencao'" "$(tr '\n' ';' < "$diario")" || ok "o guardiao nao foi removido"
[ -f "$fila/pode-sair" ] && ok "e o aviso de saida foi gravado na fila" || nao "aviso de saida" "$fila/pode-sair" "ausente"

echo "caso 28 — ⛔ CONTROLE: o aviso antigo continua sendo REMOVIDO por manutencao_desce"
: > "$diario"
GUARDIAO_VIVO=0 manutencao_desce >/dev/null 2>&1
grep -aq '^rm -f deskcomm-manutencao' "$diario" && ok "sem guardiao de pe, remove como sempre" || nao "remocao do aviso antigo" "rm -f deskcomm-manutencao" "$(tr '\n' ';' < "$diario")"

echo "caso 29 — subir de novo NAO apaga o que ficou guardado; apaga so o aviso de saida e a contagem velha"
item="$fila/1767000000000-000001-0a0b0c0d.json"
printf '{}' > "$item"
: > "$fila/pode-sair"
printf 'guardados=9\n' > "$fila/estado.txt"
: > "$diario"
APP_EXISTE=1 GUARDIAO_VIVO=1 REVERSE_PROXY=caddy manutencao_sobe >/dev/null 2>&1
[ -f "$item" ] && ok "o item guardado segue no disco (o guardiao novo o reentrega)" || nao "item preservado" "$item" "apagado"
[ ! -f "$fila/pode-sair" ] && ok "o aviso de saida da vez anterior foi limpo" || nao "aviso limpo" "(ausente)" "pode-sair ainda existe"
grep -q '^guardados=9$' "$fila/estado.txt" 2>/dev/null && nao "contagem limpa" "(sem guardados=9)" "a contagem velha continua la" || ok "a contagem da vez anterior tambem"

echo "caso 29b — CRM parado na hora de subir (nova tentativa depois de uma falha): sem a exigencia de alcance"
: > "$diario"
APP_EXISTE=1 GUARDIAO_VIVO=1 APP_RODANDO=false REVERSE_PROXY=caddy manutencao_sobe >/dev/null 2>&1
case "$(linha_do_run)" in *"deskcomm.guardiao=1"*"GUARDIAO_EXIGE_APP=0"*) ok "o guardiao sobe e nao exige alcancar um CRM que esta parado" ;; *) nao "CRM parado" "guardiao com GUARDIAO_EXIGE_APP=0" "$(linha_do_run)" ;; esac

echo "caso 29c — subir o guardiao tira de cena uma reentrega que estivesse rodando (um so mexe na fila)"
grep -aq '^rm -f deskcomm-reentrega' "$diario" && ok "a reentrega do agente e removida antes" || nao "um so mexe na fila" "rm -f deskcomm-reentrega" "$(tr '\n' ';' < "$diario")"

echo "caso 29d — o que sobra na fila e reentregue sem esperar a proxima versao"
(cd "$fila" && rm -f ./*.json ./pode-sair)
: > "$diario"
APP_EXISTE=1 GUARDIAO_VIVO=0 manutencao_reentrega_pendente >/dev/null 2>&1
grep -aq '^run ' "$diario" && nao "fila vazia" "(nenhum docker run)" "$(linha_do_run)" || ok "fila vazia → nao sobe nada"
printf '{}' > "$item"
: > "$diario"
APP_EXISTE=1 GUARDIAO_VIVO=0 manutencao_reentrega_pendente >/dev/null 2>&1
l="$(linha_do_run)"
case "$l" in *"--name deskcomm-reentrega"*"GUARDIAO_SO_ENTREGA=1"*) ok "com item na fila e o CRM rodando, sobe o modo so-entrega" ;; *) nao "reentrega" "run ... --name deskcomm-reentrega ... GUARDIAO_SO_ENTREGA=1" "$l" ;; esac
case "$l" in *"--network-alias"* | *"traefik."* | *"deskcomm.guardiao"*) nao "⛔ a reentrega nao atende ninguem" "sem apelido, sem rotulo" "$l" ;; *) ok "⛔ sem apelido e sem rotulo: ela nao atende ninguem, so entrega" ;; esac
case "$l" in *"GUARDIAO_SUBREDES=172.18.0.0/16"*"sha256:0123abcd"*) ok "na rede interna, com a faixa dela e a imagem do CRM" ;; *) nao "rede e imagem da reentrega" "GUARDIAO_SUBREDES=172.18.0.0/16 ... sha256:0123abcd" "$l" ;; esac
: > "$diario"
APP_EXISTE=1 APP_RODANDO=false manutencao_reentrega_pendente >/dev/null 2>&1
grep -aq '^run ' "$diario" && nao "CRM parado" "(nenhum docker run)" "$(linha_do_run)" || ok "CRM parado → espera a proxima batida"
: > "$diario"
APP_EXISTE=1 RODANDO="deskcomm-manutencao" manutencao_reentrega_pendente >/dev/null 2>&1
grep -aq '^run ' "$diario" && nao "guardiao de pe" "(nenhum docker run)" "$(linha_do_run)" || ok "guardiao (ou aviso) de pe → nao sobe uma segunda mao na fila"
: > "$diario"
APP_EXISTE=1 DESKCOMM_GUARDIAO_DE_WEBHOOKS=off manutencao_reentrega_pendente >/dev/null 2>&1
grep -aq '^run ' "$diario" && nao "chave off" "(nenhum docker run)" "$(linha_do_run)" || ok "com a chave em off, nada roda"

echo "caso 29e — ⛔ texto de cliente nao fica guardado para sempre: item com mais de 3 dias e apagado"
velho="$fila/1700000000000-000001-0a0b0c0d.json"
printf '{}' > "$velho"
touch -d '4 days ago' "$velho" 2>/dev/null || touch -t "$(date -v-4d +%Y%m%d%H%M 2>/dev/null)" "$velho"
: > "$diario"
APP_EXISTE=1 APP_RODANDO=false manutencao_reentrega_pendente >/dev/null 2>&1
[ ! -f "$velho" ] && ok "o de 4 dias foi apagado" || nao "validade" "(apagado)" "ainda existe"
[ -f "$item" ] && ok "⛔ CONTROLE: o recente continua na fila" || nao "controle da validade" "$item" "apagado junto"

echo "caso 29e2 — ⛔ a limpeza so toca em arquivo com NOME de item da fila"
alheio="$fila/configuracao.json"
printf '{}' > "$alheio"
touch -d '10 days ago' "$alheio" 2>/dev/null || touch -t "$(date -v-10d +%Y%m%d%H%M 2>/dev/null)" "$alheio"
orfao="$fila/1700000000001-000002-0a0b0c0d.json.tmp"
printf 'meio' > "$orfao"
touch -d '2 hours ago' "$orfao" 2>/dev/null || touch -t "$(date -v-2H +%Y%m%d%H%M 2>/dev/null)" "$orfao"
printf '{}' > "$velho"
touch -d '4 days ago' "$velho" 2>/dev/null || touch -t "$(date -v-4d +%Y%m%d%H%M 2>/dev/null)" "$velho"
APP_EXISTE=1 APP_RODANDO=false manutencao_reentrega_pendente >/dev/null 2>&1
[ -f "$alheio" ] && ok "um .json que nao e item (pasta apontada para o lugar errado) nao e apagado" || nao "arquivo alheio" "preservado" "apagado"
[ ! -f "$orfao" ] && ok "escrita interrompida com mais de 1 hora e limpa" || nao "orfao" "(apagado)" "ainda existe"
grep -q 'vencidos_apagados=1' "$fila/guardiao.log" 2>/dev/null && ok "e o que venceu fica contado no registro (so a contagem)" || nao "registro do vencido" "vencidos_apagados=1" "$(cat "$fila/guardiao.log" 2>/dev/null)"
(cd "$fila" && rm -f ./configuracao.json ./guardiao.log)

echo "caso 29e3 — item que o CRM derruba sempre nao e reenviado a cada batida"
: > "$fila/reentrega-espera"
: > "$diario"
APP_EXISTE=1 GUARDIAO_VIVO=0 manutencao_reentrega_pendente >/dev/null 2>&1
grep -aq '^run ' "$diario" && nao "espera" "(nenhum docker run)" "$(linha_do_run)" || ok "com a marca de espera recente, esta batida nao tenta"
touch -d '45 minutes ago' "$fila/reentrega-espera" 2>/dev/null || touch -t "$(date -v-45M +%Y%m%d%H%M 2>/dev/null)" "$fila/reentrega-espera"
: > "$diario"
APP_EXISTE=1 GUARDIAO_VIVO=0 manutencao_reentrega_pendente >/dev/null 2>&1
grep -aq '^run .*deskcomm-reentrega' "$diario" && ok "passada meia hora, tenta de novo" || nao "depois da espera" "run ... deskcomm-reentrega" "$(tr '\n' ';' < "$diario")"
(cd "$fila" && rm -f ./reentrega-espera)

echo "caso 29f — quem chama a reentrega: o agente (fora de atualizacao) e a saida antecipada do update.sh"
AG="$(cat "$RAIZ/hostgator-setup-kit/agent.sh")"
case "$AG" in *'flock -n "${PROJECT_DIR}/.update.lock" true'*'timeout 90 bash -c'*'manutencao_reentrega_pendente'*) ok "o agente chama so com a trava da atualizacao livre, e com limite de tempo (Docker travado nao prende o agente)" ;; *) nao "agente" 'flock -n .update.lock ... timeout 90 bash -c ... manutencao_reentrega_pendente' "ausente" ;; esac
l_bloco="$(printf '%s' "$AG" | grep -n 'manutencao_reentrega_pendente' | head -1 | cut -d: -f1)"
l_saida="$(printf '%s' "$AG" | grep -n '\[ -n "\$SECRET" \] || exit 0' | head -1 | cut -d: -f1)"
if [ -n "$l_bloco" ] && [ -n "$l_saida" ] && [ "$l_bloco" -lt "$l_saida" ]; then ok "e antes das saidas antecipadas do agente: a fila nao depende de ele falar com o app"; else nao "lugar no agente" "reentrega antes de '[ -n \$SECRET ] || exit 0'" "bloco=$l_bloco saida=$l_saida"; fi
# O comando que o agente monta, EXECUTADO de verdade (com o duble de docker).
printf '{}' > "$item"
: > "$diario"
( cd "$RAIZ" && APP_EXISTE=1 GUARDIAO_VIVO=0 timeout 90 bash -c 'source "$1/_common.sh" && KIT_DIR="$1" && source "$1/manutencao.sh" && manutencao_reentrega_pendente' _ "$KIT_DIR" >/dev/null 2>&1 )
case "$(linha_do_run)" in *"--name deskcomm-reentrega"*) ok "o comando do agente, executado, sobe a reentrega" ;; *) nao "comando do agente" "run ... --name deskcomm-reentrega" "$(tr '\n' ';' < "$diario")" ;; esac
UP0="$(cat "$RAIZ/hostgator-setup-kit/update.sh")"
l_r="$(printf '%s' "$UP0" | grep -n 'manutencao_reentrega_pendente || true' | head -1 | cut -d: -f1)"
l_n="$(printf '%s' "$UP0" | grep -n 'Nada a atualizar' | head -1 | cut -d: -f1)"
if [ -n "$l_r" ] && [ -n "$l_n" ] && [ "$l_r" -lt "$l_n" ]; then ok "o update.sh chama na saida 'nada a atualizar', com '|| true'"; else nao "saida antecipada" "reentrega antes de 'Nada a atualizar'" "reentrega=$l_r nada=$l_n"; fi

echo "caso 29g — guardiao ja avisado nao vira alarme de 'atualizacao que nao terminou'"
(cd "$fila" && rm -f ./pode-sair)
manutencao_guardiao_avisado && nao "sem aviso" "falso" "verdadeiro" || ok "sem o arquivo de aviso: a atualizacao anterior nao terminou"
: > "$fila/pode-sair"
manutencao_guardiao_avisado && ok "com o arquivo de aviso: ele so esta terminando de entregar" || nao "com aviso" "verdadeiro" "falso"
(cd "$fila" && rm -f ./pode-sair ./*.json)

echo "caso 30 — o relato do fim da atualizacao"
c_grn() { printf '%s\n' "$*"; }
c_ylw() { printf '%s\n' "$*"; }
(cd "$fila" && rm -f ./*.json)
printf 'guardados=4\nentregues=4\nrecusados=0\npendentes=0\n' > "$fila/estado.txt"
saida="$(GUARDIAO_VIVO=0 manutencao_relata 2>&1)"
case "$saida" in *"4 guardada(s), 4 entregue(s)"*) ok "diz quantas foram guardadas e quantas entregues" ;; *) nao "relato" "4 guardada(s), 4 entregue(s)" "$saida" ;; esac
case "$saida" in *"ainda na fila"* | *"NÃO foram entregues"*) nao "sem alarme falso" "(nenhum aviso de pendencia)" "$saida" ;; *) ok "sem pendencia, sem alarme" ;; esac
printf '{}' > "$item"
saida="$(GUARDIAO_VIVO=0 manutencao_relata 2>&1)"
case "$saida" in *"1 ficaram guardadas"*"NÃO foram entregues"*"tenta de novo sozinho"*) ok "com item no disco e sem guardiao, avisa que ficou para tras e quem tenta de novo" ;; *) nao "aviso de pendencia" "1 ficaram guardadas ... NÃO foram entregues ... tenta de novo sozinho" "$saida" ;; esac
case "$saida" in *"depois de 1 hora"*) nao "sem desistencia, sem a frase" "(ausente)" "$saida" ;; *) ok "sem desistencia, nao fala de 1 hora de tentativas" ;; esac
printf 'guardados=4\nentregues=3\nrecusados=0\ndesistidos=1\nvencidos=2\npendentes=0\n' > "$fila/estado.txt"
saida="$(GUARDIAO_VIVO=0 manutencao_relata 2>&1)"
case "$saida" in *"1 depois de 1 hora de tentativas"*) ok "diz quantas o CRM derrubou por 1 hora" ;; *) nao "desistidas" "1 depois de 1 hora de tentativas" "$saida" ;; esac
case "$saida" in *"2 de uma atualização anterior tinham mais de 3 dias"*) ok "e quantas venceram sem entrega" ;; *) nao "vencidas" "2 ... mais de 3 dias" "$saida" ;; esac
(cd "$fila" && rm -f ./*.json)
printf 'guardados=0\nentregues=0\nrecusados=0\npendentes=0\n' > "$fila/estado.txt"
saida="$(GUARDIAO_VIVO=0 manutencao_relata 2>&1)"
[ -z "$saida" ] && ok "nada chegou na janela → nao diz nada" || nao "silencio" "(vazio)" "$saida"

echo "caso 31 — o update.sh relata so depois de o CRM responder, e sem poder falhar"
UP="$(cat "$RAIZ/hostgator-setup-kit/update.sh")"
l_saude="$(printf '%s' "$UP" | grep -n 'wait_app_healthy 20 3' | head -1 | cut -d: -f1)"
l_relata="$(printf '%s' "$UP" | grep -n 'manutencao_relata || true' | head -1 | cut -d: -f1)"
l_falhou="$(printf '%s' "$UP" | grep -n "o app não respondeu 'ok'" | head -1 | cut -d: -f1)"
if [ -n "$l_saude" ] && [ -n "$l_relata" ] && [ -n "$l_falhou" ] && [ "$l_saude" -lt "$l_relata" ] && [ "$l_relata" -lt "$l_falhou" ]; then
  ok "o relato mora no ramo em que o app respondeu, e leva '|| true'"
else
  nao "lugar do relato" "saude < relato < ramo de falha" "saude=$l_saude relato=$l_relata falha=$l_falhou"
fi

echo "caso 32 — ⛔ o motivo de a cobranca ficar de fora continua verdadeiro no CRM"
# O guardiao nao guarda /api/v1/webhooks/cobranca/ porque o CRM recusa aviso de
# pagamento com mais de 5 minutos. Se essa janela sumir do CRM, a excecao perde
# o motivo e este caso avisa quem mexer.
grep -q '"/api/v1/webhooks/cobranca/"' "$KIT_DIR/manutencao/guardiao.mjs" && ok "a cobranca esta na lista do que nao e guardado" || nao "excecao da cobranca" 'PREFIXOS_FORA com "/api/v1/webhooks/cobranca/"' "ausente"
grep -q 'TOLERANCIA_DO_WEBHOOK_S = 300' "$RAIZ/lib/cobranca/provedores/stripe.ts" && ok "e o CRM segue recusando aviso de pagamento com mais de 300 s" || nao "motivo da excecao" "TOLERANCIA_DO_WEBHOOK_S = 300 em lib/cobranca/provedores/stripe.ts" "mudou — reveja a excecao no guardiao.mjs"

echo "caso 33 — a fila fica fora do controle de versao"
grep -qx '\.runtime/' "$RAIZ/.gitignore" && ok ".runtime/ esta no .gitignore" || nao "fila fora do git" ".runtime/ no .gitignore" "ausente"

if [ "$falhas" -eq 0 ]; then
  echo "TUDO VERDE"
else
  echo "$falhas FALHA(S)"
fi
exit $((falhas > 0))
