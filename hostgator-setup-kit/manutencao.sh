#!/usr/bin/env bash
# O aviso que assume a porta enquanto o CRM esta parado para mexer no banco.
#
# ## Por que um conteiner separado, e nao um "modo manutencao" dentro do app
#
# Porque o app e justamente quem precisa PARAR. Medido na instalacao real: com
# ele de pe, 60 travamentos ao aplicar o baseline; com ele parado e mais tres
# pecas do Supabase, zero. Um modo dentro dele exigiria mante-lo no ar, que e o
# oposto do conserto.
#
# E nao ha `middleware.ts` no projeto (medido em 2026-09-12). Criar um so para
# isto poria uma peca no caminho de TODA requisicao do produto para resolver uma
# janela de poucos minutos por atualizacao.
#
# ## As DUAS hospedagens, e por que o caminho e diferente em cada uma
#
# O kit atende dois arranjos de proxy, e eles nao se parecem:
#
#   traefik  → o proxy da hospedagem LE LABELS dos conteineres. O aviso sobe com
#              as mesmas regras de roteamento do app e prioridade maior, e o
#              proxy passa a entregar o aviso sem ninguem editar nada.
#
#   caddy    → o proxy e NOSSO, e a regra dele mora num arquivo dentro do
#              conteiner (`reverse_proxy app:3000` no Caddyfile). Editar esse
#              arquivo no meio de uma atualizacao e mexer em configuracao que o
#              dono pode ter customizado. O caminho aqui e outro: o aviso entra
#              na rede interna com o APELIDO `app` enquanto o CRM esta parado, e
#              atende em 3000. O Caddy procura no mesmo lugar de sempre e acha
#              quem responder.
#
# ⚠️ O apelido e o motivo de `manutencao_desce` vir ANTES de `dc up -d app`, e
# nao depois. Com os dois de pe ao mesmo tempo, o Docker faz rodizio entre eles:
# metade das pessoas veria "estamos atualizando" com o CRM ja no ar. A janela
# que se abre por vir antes dura o `docker rm` — e, nela, o que aparece e o
# mesmo 502 que aparecia o tempo todo antes desta pagina existir.
#
# ## O que foi MEDIDO no compose, contra o que o plano dizia
#
# O plano desta onda escrevia `${APP_DOMAIN}` e `tls=true`. As duas estao
# erradas e as duas quebrariam a instalacao:
#
#   - a variavel do dominio e `DOMAIN` (docker-compose.traefik.yml). `APP_DOMAIN`
#     nao existe em lugar nenhum do kit, e sob `set -u` a atualizacao morreria
#     na linha — com o CRM ja parado;
#   - `tls=true` sem `certresolver` faz o Traefik servir o certificado interno
#     dele. Quem abrisse o CRM durante a atualizacao veria um aviso de site
#     inseguro, que e pior que o erro de conexao que ja via.
# ## O TERCEIRO ARRANJO — medido na nossa VPS, depois de a pagina NAO aparecer
#
# A primeira versao disto cobria dois arranjos e falhou no unico que a gente tem.
# A atualizacao para a v1.17.21 rodou, a pagina subiu, os rotulos estavam certos,
# a rede estava certa — e quem abrisse o CRM viu o erro do navegador do mesmo
# jeito, por 87 segundos. Medido com sonda de 3 em 3 segundos.
#
# A causa: NAO EXISTE TRAEFIK nesta VPS. O `.env` diz `REVERSE_PROXY=traefik`,
# mas quem atende 80/443 e o nginx DO HOST
# (/etc/nginx/sites-enabled/thoth-crm.conf), com `proxy_pass 127.0.0.1:3000`; e
# quem atende ali e uma ponte `socat tcp-listen:3000,fork tcp-connect:app:3000`.
# Ninguem le rotulo de conteiner. O `REVERSE_PROXY` do .env descreve com qual
# compose subir, NAO quem roteia de fora — e eu tratei os dois como a mesma coisa.
#
# O conserto e o apelido, e ele serve aos TRES arranjos: quem roteia por rotulo
# ignora o apelido; quem procura por NOME (o Caddy do kit, a ponte socat,
# qualquer proxy_pass para um nome de conteiner) acha o aviso onde ja procurava.
# E o `fork` do socat resolve o nome A CADA CONEXAO, entao a troca vale na hora.
#
# ## O GUARDIAO DE WEBHOOKS (PC-116) — o aviso deixa de perder mensagem
#
# MEDIDO em 28/12/2026: tres atualizacoes num dia, 13 a 16 minutos cada, e o
# aviso respondia 503 a tudo que nao era tela — inclusive ao webhook por onde
# chega a mensagem do cliente. Quem manda e desiste rapido (3 tentativas em ~10 s)
# perdeu mensagem. E havia uma segunda janela, menor: entre o aviso descer e o
# CRM responder, o que chegava recebia 502.
#
# O conserto e trocar QUEM atende, sem trocar onde: `manutencao/guardiao.mjs`
# roda com o `node` da propria imagem do CRM (ja esta no disco, na arquitetura
# certa, nada a baixar), no mesmo nome, com o mesmo apelido e os mesmos rotulos.
#
#   - CRM parado: POST em /api/v1/webhooks/ e gravado em disco e recebe 200. O
#     resto recebe o MESMO 503 de antes (JSON na API, a pagina na tela).
#   - CRM de pe: ele repassa a conexao inteira ao conteiner do CRM, pelo NOME
#     do conteiner (que nao e o apelido `app`). E isso que desfaz o motivo de o
#     aviso ter de descer ANTES do `up -d`: com os dois de pe o Docker continua
#     fazendo rodizio, mas a metade que cai no guardiao chega ao CRM do mesmo
#     jeito. Ninguem ve "estamos atualizando" com o sistema no ar.
#   - CRM voltou: os guardados sao reentregues na ordem; so sai da fila o que o
#     CRM respondeu.
#
# ⚠️ POR ISSO `manutencao_desce` NAO REMOVE O GUARDIAO: ela AVISA (um arquivo
# `pode-sair` na pasta da fila) e ele sai SOZINHO quando ve o CRM atendendo e a
# fila vazia. A chamada continua antes do `up -d`, no mesmo lugar — e e de
# proposito que a decisao de sair mora no guardiao e nao no script: o
# `update.sh` que RODA a atualizacao que traz este arquivo e o antigo (o bash
# segue lendo o arquivo que abriu), e ele so sabe chamar `manutencao_desce`
# antes do `up -d`. Um desenho que dependesse de uma chamada nova DEPOIS do
# `up -d` perderia a fila justamente na primeira atualizacao.
#
# O AVISO ANTIGO (nginx) CONTINUA SENDO O PISO. Se o guardiao nao puder subir —
# conteiner do CRM nao encontrado, nome, rede ou faixa de enderecos que nao da
# para provar, pasta que nao aceita escrita, CRM rodando e nao alcancado,
# `DESKCOMM_GUARDIAO_DE_WEBHOOKS=off` — sobe o nginx exatamente como antes, e
# para ele `manutencao_desce` segue removendo.
#
# O QUE SOBRA NA FILA NAO FICA ESQUECIDO. Se o guardiao morreu com item
# guardado (o servidor reiniciou no meio, o CRM levou mais que o prazo),
# `manutencao_reentrega_pendente` sobe o mesmo programa no modo so-entrega —
# sem apelido, sem rotulo, sem atender porta. Quem a chama e o agente de
# atualizacao, a cada batida, e a saida "ja esta na versao mais recente" do
# update.sh. Item com mais de 3 dias e apagado: a fila guarda texto de cliente.
#
# A fila guarda texto de cliente e o caminho com o segredo do canal: pasta 700,
# arquivo 600, apagado item a item depois da entrega, nada disso em registro.
# Webhook de cobranca fica de fora (ver o cabecalho do guardiao.mjs).
#
set -euo pipefail

NOME_DA_MANUTENCAO="deskcomm-manutencao"
NOME_DA_REENTREGA="deskcomm-reentrega"

# Fora do controle de versao (`.runtime/` esta no .gitignore) e fora do backup.
# Devolve vazio quando nao da para saber onde fica — e quem chama desiste.
manutencao_fila_dir() {
  if [ -n "${DESKCOMM_FILA_DE_WEBHOOKS:-}" ]; then
    printf '%s' "$DESKCOMM_FILA_DE_WEBHOOKS"
    return 0
  fi
  local raiz
  raiz="$(cd "$KIT_DIR/.." 2>/dev/null && pwd)" || return 0
  [ -n "$raiz" ] && [ "$raiz" != "/" ] || return 0
  printf '%s/.runtime/fila-de-webhooks' "$raiz"
}

manutencao_pendentes() {
  local fila
  fila="$(manutencao_fila_dir)"
  if [ -z "$fila" ] || [ ! -d "$fila" ]; then
    printf '0'
    return 0
  fi
  find "$fila" -maxdepth 1 -name '*.json' 2>/dev/null | wc -l | tr -d ' '
}

# Verdade so para o guardiao EM EXECUCAO. O nginx do aviso antigo nao tem o
# rotulo, e conteiner parado nao segura apelido nenhum.
manutencao_guardiao_de_pe() {
  local estado
  estado="$(docker inspect --format '{{.State.Running}}|{{index .Config.Labels "deskcomm.guardiao"}}' "$NOME_DA_MANUTENCAO" 2>/dev/null || true)"
  [ "$estado" = "true|1" ]
}

# As faixas de endereco (IPv4) de uma rede do Docker, separadas por espaco.
# O guardiao so fala com endereco que esteja numa delas.
manutencao_subredes() {
  local bruto s saida=""
  bruto="$(docker network inspect --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}' "$1" 2>/dev/null || true)"
  for s in $bruto; do
    case "$s" in
      *[!0-9./]* | '') ;;
      *.*.*.*/*) saida="${saida}${saida:+ }${s}" ;;
    esac
  done
  printf '%s' "$saida"
}

# Le do conteiner do CRM que EXISTE (parado serve) o que o guardiao precisa
# saber: nome, imagem, se esta rodando e em que redes esta. Devolve 1 quando
# qualquer parte nao pode ser provada — e sem prova nao ha guardiao.
# Preenche: ALVO_NOME ALVO_IMAGEM ALVO_RODANDO ALVO_REDES
manutencao_alvo_do_crm() {
  ALVO_NOME="" ALVO_IMAGEM="" ALVO_RODANDO="" ALVO_REDES=""
  declare -F dc >/dev/null 2>&1 || return 1
  local c dados resto
  c="$(dc ps -aq app 2>/dev/null | head -1 || true)"
  [ -n "$c" ] || return 1
  dados="$(docker inspect --format '{{.Name}}|{{.Image}}|{{.State.Running}}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$c" 2>/dev/null || true)"
  ALVO_NOME="${dados%%|*}"
  ALVO_NOME="${ALVO_NOME#/}"
  resto="${dados#*|}"
  ALVO_IMAGEM="${resto%%|*}"
  resto="${resto#*|}"
  ALVO_RODANDO="${resto%%|*}"
  ALVO_REDES="${resto#*|}"
  # O alvo do repasse e o conteiner do CRM pelo NOME — nunca o apelido `app`,
  # que o proprio guardiao vai dividir com ele.
  case "$ALVO_NOME" in '' | app | *[!A-Za-z0-9_.-]*) return 1 ;; esac
  case "$ALVO_IMAGEM" in sha256:?*) ;; *) return 1 ;; esac
  return 0
}

# O que os dois modos tem em comum no `docker run`: sem variavel de ambiente do
# CRM e sem o .env, so a fila gravavel, sem privilegio. `--user` e quem roda a
# atualizacao, para a fila ficar com o mesmo dono no servidor; `--rm` porque o
# programa sai sozinho e nao deve sobrar conteiner parado.
# manutencao_roda_guardiao <nome do conteiner> <pasta> <fila> <subredes> [args do docker run...]
manutencao_roda_guardiao() {
  local nome="$1" html="$2" fila="$3" subredes="$4"
  shift 4
  docker run -d --rm --name "$nome" "$@" \
    --user "$(id -u):$(id -g)" --read-only --cap-drop ALL --security-opt no-new-privileges \
    -e "GUARDIAO_APP_HOST=$ALVO_NOME" -e GUARDIAO_APP_PORTA=3000 -e GUARDIAO_PORTA=3000 \
    -e GUARDIAO_FILA=/fila -e GUARDIAO_PAGINA=/guardiao/index.html \
    -e "GUARDIAO_SUBREDES=$subredes" \
    -v "$html/guardiao.mjs:/guardiao/guardiao.mjs:ro" \
    -v "$html/index.html:/guardiao/index.html:ro" \
    -v "$fila:/fila" \
    --entrypoint node "$ALVO_IMAGEM" /guardiao/guardiao.mjs >/dev/null 2>&1
}

# manutencao_sobe_guardiao <pasta> <rede> [rotulos de roteamento...]
# 0 = o guardiao esta de pe. 1 = nao deu; quem chamou sobe o aviso antigo.
manutencao_sobe_guardiao() {
  local html="$1" rede="$2"
  shift 2
  [ "${DESKCOMM_GUARDIAO_DE_WEBHOOKS:-on}" != "off" ] || return 1
  [ -f "$html/guardiao.mjs" ] || return 1
  manutencao_alvo_do_crm || return 1
  # ⛔ Sem PROVA de que o CRM esta na rede em que o guardiao vai entrar, nao ha
  # guardiao: ele nunca alcancaria o CRM, mostraria o aviso a metade das pessoas
  # com o sistema no ar e nunca sairia.
  case " $ALVO_REDES " in *" $rede "*) ;; *) return 1 ;; esac

  local fila subredes interna extra exige=0 i=0
  subredes="$(manutencao_subredes "$rede")"
  # Com proxy externo o guardiao nasce na rede DO PROXY. O WhatsApp por QR e as
  # rotinas falam com o CRM pela rede INTERNA (`http://app:3000`), e la o que
  # eles mandassem nao seria guardado: por isso ele entra nas duas.
  interna="$(nome_do_projeto_atual)_internal"
  if [ "$rede" != "$interna" ]; then
    case " $ALVO_REDES " in
      *" $interna "*)
        extra="$(manutencao_subredes "$interna")"
        subredes="${subredes}${extra:+ }${extra}"
        ;;
      *) interna="" ;;
    esac
  else
    interna=""
  fi
  # Sem saber a faixa de enderecos da rede, nao ha como recusar um nome que
  # resolva para FORA do Docker (cabecalho do guardiao.mjs, "Para onde ele fala").
  [ -n "$subredes" ] || return 1

  fila="$(manutencao_fila_dir)"
  [ -n "$fila" ] || return 1
  mkdir -p "$fila" 2>/dev/null || return 1
  chmod 700 "$fila" 2>/dev/null || return 1
  # Uma fila nova comeca sem o aviso de saida e sem a contagem da vez anterior.
  # Os ITENS ficam: se sobraram de uma atualizacao que nao terminou, este
  # guardiao os reentrega.
  (cd "$fila" && rm -f ./pode-sair ./estado.txt ./reentrega-espera) 2>/dev/null || true
  # Na atualizacao normal o CRM esta RODANDO agora (o aviso sobe antes da
  # pausa). Entao o guardiao tem de alcanca-lo antes de assumir a porta: e a
  # prova, feita na rede de verdade, de que nome e rede estao certos.
  [ "$ALVO_RODANDO" = "true" ] && exige=1

  manutencao_roda_guardiao "$NOME_DA_MANUTENCAO" "$html" "$fila" "$subredes" \
    --network-alias app --network "$rede" "$@" \
    --label deskcomm.guardiao=1 -e "GUARDIAO_EXIGE_APP=$exige" || return 1
  if [ -n "$interna" ]; then
    docker network connect --alias app "$interna" "$NOME_DA_MANUTENCAO" >/dev/null 2>&1 || true
  fi

  # Subir nao e ficar de pe. A prova e POSITIVA, nao um tempo de espera: o
  # guardiao grava `escutando=1` so depois de assumir a porta (e, com o CRM
  # rodando, depois de alcanca-lo). Sem pasta gravavel, sem `node` na imagem ou
  # sem alcancar o CRM, ele morre na partida — e quem assume e o aviso antigo.
  while [ "$i" -lt "${MANUTENCAO_PROVA_TENTATIVAS:-16}" ]; do
    if grep -qx 'escutando=1' "$fila/estado.txt" 2>/dev/null && manutencao_guardiao_de_pe; then
      return 0
    fi
    sleep "${MANUTENCAO_PROVA_INTERVALO_S:-0.5}"
    i=$((i + 1))
  done
  docker rm -f "$NOME_DA_MANUTENCAO" >/dev/null 2>&1 || true
  return 1
}

manutencao_sobe() {
  local html="$KIT_DIR/manutencao"
  [ -d "$html" ] || return 0
  docker rm -f "$NOME_DA_MANUTENCAO" >/dev/null 2>&1 || true
  # Uma reentrega do agente que estivesse rodando sairia entregando os mesmos
  # arquivos que o guardiao novo: um so mexe na fila.
  docker rm -f "$NOME_DA_REENTREGA" >/dev/null 2>&1 || true

  local rede roteamento=()
  if [ "${REVERSE_PROXY:-caddy}" = "traefik" ]; then
    rede="${TRAEFIK_NETWORK:-traefik}"
    local ep="${TRAEFIK_ENTRYPOINT:-websecure}"
    local ep_http="${TRAEFIK_ENTRYPOINT_HTTP:-web}"
    local cr="${TRAEFIK_CERTRESOLVER:-letsencrypt}"
    local dom="${DOMAIN:-}"
    # Sem dominio nao ha rota possivel. Calar aqui e melhor que subir um
    # conteiner que nunca sera alcancado e que alguem tera de limpar a mao.
    [ -n "$dom" ] || return 0
    roteamento=(
      --label "traefik.enable=true"
      --label "traefik.docker.network=$rede"
      # Prioridade 500: acima de qualquer regra `Host(...)` (a prioridade padrao
      # do Traefik e o TAMANHO da regra) e abaixo do 1000 do bloqueio do webhook
      # global do WAHA, que continua tendo de barrar durante a atualizacao.
      --label "traefik.http.routers.deskcomm-manutencao.rule=Host(\`$dom\`)"
      --label "traefik.http.routers.deskcomm-manutencao.entrypoints=$ep"
      --label "traefik.http.routers.deskcomm-manutencao.tls.certresolver=$cr"
      --label "traefik.http.routers.deskcomm-manutencao.priority=500"
      --label "traefik.http.routers.deskcomm-manutencao.service=deskcomm-manutencao"
      # O redirecionamento http→https vive nos labels do APP, e o app esta
      # parado — o Traefik so enxerga conteiner em execucao, entao aquela regra
      # some junto. Por isso o aviso atende nas duas portas em vez de redirecionar.
      --label "traefik.http.routers.deskcomm-manutencao-http.rule=Host(\`$dom\`)"
      --label "traefik.http.routers.deskcomm-manutencao-http.entrypoints=$ep_http"
      --label "traefik.http.routers.deskcomm-manutencao-http.priority=500"
      --label "traefik.http.routers.deskcomm-manutencao-http.service=deskcomm-manutencao"
      --label "traefik.http.services.deskcomm-manutencao.loadbalancer.server.port=3000"
    )
  else
    rede="$(nome_do_projeto_atual)_internal"
  fi

  # Primeiro o guardiao (guarda os webhooks e repassa quando o CRM volta). Se
  # ele nao puder subir, o aviso de sempre — o comportamento de antes do PC-116.
  # `${a[@]+"${a[@]}"}`: lista vazia sob `set -u` em bash anterior ao 4.4.
  if manutencao_sobe_guardiao "$html" "$rede" ${roteamento[@]+"${roteamento[@]}"}; then
    return 0
  fi
  # Sem guardiao nesta rodada, a contagem de uma rodada anterior nao e desta.
  local fila
  fila="$(manutencao_fila_dir)"
  if [ -n "$fila" ] && [ -d "$fila" ]; then
    (cd "$fila" && rm -f ./estado.txt) 2>/dev/null || true
  fi

  # ⚠️ O APELIDO `app` VEM SEMPRE, em qualquer arranjo — e foi uma medicao na VPS
  # real que ensinou isso. Ver "O TERCEIRO ARRANJO", no cabecalho.
  local args=(
    -d --name "$NOME_DA_MANUTENCAO"
    --network-alias app
    -v "$html/index.html:/usr/share/nginx/html/index.html:ro"
    -v "$html/nginx.conf:/etc/nginx/conf.d/default.conf:ro"
    --network "$rede"
  )
  docker run "${args[@]}" ${roteamento[@]+"${roteamento[@]}"} nginx:alpine >/dev/null 2>&1 || true
}

manutencao_desce() {
  if manutencao_guardiao_de_pe; then
    # O guardiao NAO e removido: ele sai sozinho quando ve o CRM atendendo e a
    # fila vazia (cabecalho, "POR ISSO manutencao_desce NAO REMOVE"). Se o aviso
    # nao puder ser gravado, ele ainda sai sozinho — com o CRM atendendo ha 10
    # minutos e a fila vazia.
    local fila
    fila="$(manutencao_fila_dir)"
    if [ -n "$fila" ] && [ -d "$fila" ]; then
      : > "$fila/pode-sair" 2>/dev/null || true
    fi
    return 0
  fi
  docker rm -f "$NOME_DA_MANUTENCAO" >/dev/null 2>&1 || true
}

# Verdade quando a atualizacao ja avisou o guardiao de que ele pode sair: ele
# so esta terminando de entregar, e nao ha atualizacao pela metade a concluir.
manutencao_guardiao_avisado() {
  local fila
  fila="$(manutencao_fila_dir)"
  [ -n "$fila" ] && [ -f "$fila/pode-sair" ]
}

# O que sobrou na fila sem guardiao de pe e reentregue aqui, em segundo plano.
# Nunca falha, nunca espera, e nao faz nada quando nao ha o que entregar.
# Chamada pelo agente (a cada batida, fora de atualizacao) e pela saida
# antecipada do update.sh.
manutencao_reentrega_pendente() {
  local fila html="$KIT_DIR/manutencao" rede interna subredes
  [ "${DESKCOMM_GUARDIAO_DE_WEBHOOKS:-on}" != "off" ] || return 0
  fila="$(manutencao_fila_dir)"
  [ -n "$fila" ] && [ -d "$fila" ] || return 0
  # Texto de cliente nao fica guardado para sempre: mais de 3 dias, apaga — e
  # deixa a contagem no registro. So arquivo com o NOME de item da fila: se a
  # pasta for apontada para o lugar errado, nenhum outro `.json` e tocado.
  local item='[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f].json'
  local vencidos
  vencidos="$(find "$fila" -maxdepth 1 -type f -name "$item" -mmin "+${MANUTENCAO_VALIDADE_MIN:-4320}" -print -delete 2>/dev/null | wc -l | tr -d ' ' || true)"
  if [ "${vencidos:-0}" != "0" ]; then
    printf '%s [agente] vencidos_apagados=%s\n' "$(date -u +%FT%TZ)" "$vencidos" >> "$fila/guardiao.log" 2>/dev/null || true
  fi
  # Escrita interrompida que ficou para tras (nunca recebeu 200): sem guardiao
  # completo subindo, ninguem mais a limparia.
  find "$fila" -maxdepth 1 -type f -name "$item.tmp" -mmin +60 -delete 2>/dev/null || true
  [ "$(manutencao_pendentes)" != "0" ] || return 0
  [ -f "$html/guardiao.mjs" ] || return 0
  # Um guardiao de pe ja esta cuidando da fila; uma reentrega rodando, tambem.
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qxE "${NOME_DA_MANUTENCAO}|${NOME_DA_REENTREGA}"; then
    return 0
  fi
  # Item que o CRM derruba sempre nao e reenviado a cada batida: depois de uma
  # passada que nao esvaziou a fila, a proxima espera meia hora.
  if [ -n "$(find "$fila/reentrega-espera" -mmin "-${MANUTENCAO_ESPERA_DA_REENTREGA_MIN:-30}" 2>/dev/null)" ]; then
    return 0
  fi
  manutencao_alvo_do_crm || return 0
  [ "$ALVO_RODANDO" = "true" ] || return 0
  interna="$(nome_do_projeto_atual)_internal"
  case " $ALVO_REDES " in
    *" $interna "*) rede="$interna" ;;
    *" ${TRAEFIK_NETWORK:-traefik} "*) rede="${TRAEFIK_NETWORK:-traefik}" ;;
    *) return 0 ;;
  esac
  subredes="$(manutencao_subredes "$rede")"
  [ -n "$subredes" ] || return 0
  # Sem apelido e sem rotulo: este conteiner nao atende ninguem, so entrega.
  manutencao_roda_guardiao "$NOME_DA_REENTREGA" "$html" "$fila" "$subredes" \
    --network "$rede" -e GUARDIAO_SO_ENTREGA=1 || true
  return 0
}

manutencao_le_estado() { sed -n "s/^$2=\\([0-9][0-9]*\\)\$/\\1/p" "$1" 2>/dev/null | head -1 || true; }

# Diz, no fim da atualizacao, o que aconteceu com o que chegou na janela. Nunca
# falha, e nunca segura a atualizacao por mais que a espera curta abaixo.
manutencao_relata() {
  local fila estado guardados entregues recusados desistidos vencidos pendentes i=0
  fila="$(manutencao_fila_dir)"
  [ -n "$fila" ] || return 0
  estado="$fila/estado.txt"
  [ -f "$estado" ] || return 0
  while [ "$i" -lt "${MANUTENCAO_ESPERA_DA_ENTREGA_S:-60}" ] && [ "$(manutencao_pendentes)" != "0" ] && manutencao_guardiao_de_pe; do
    sleep 1
    i=$((i + 1))
  done
  guardados="$(manutencao_le_estado "$estado" guardados)"
  entregues="$(manutencao_le_estado "$estado" entregues)"
  recusados="$(manutencao_le_estado "$estado" recusados)"
  desistidos="$(manutencao_le_estado "$estado" desistidos)"
  vencidos="$(manutencao_le_estado "$estado" vencidos)"
  pendentes="$(manutencao_pendentes)"
  if [ "${guardados:-0}" = "0" ] && [ "${pendentes:-0}" = "0" ] && [ "${vencidos:-0}" = "0" ]; then
    return 0
  fi
  c_grn "✓ Mensagens que chegaram por webhook durante a atualização: ${guardados:-0} guardada(s), ${entregues:-0} entregue(s) ao CRM."
  if [ "${recusados:-0}" != "0" ]; then
    c_ylw "  ${recusados} o CRM recusou, conferidas mais de uma vez (teria recusado do mesmo jeito se estivesse no ar)."
  fi
  if [ "${vencidos:-0}" != "0" ]; then
    c_ylw "  ⚠ ${vencidos} de uma atualização anterior tinham mais de 3 dias e foram apagadas sem entrega."
  fi
  if [ "${pendentes:-0}" != "0" ]; then
    if manutencao_guardiao_de_pe; then
      c_ylw "  ⚠ ${pendentes} ainda na fila — o guardião segue entregando e sai sozinho quando terminar."
    else
      c_ylw "  ⚠ ${pendentes} ficaram guardadas no servidor e ainda NÃO foram entregues."
      if [ "${desistidos:-0}" != "0" ]; then
        c_ylw "    (${desistidos} depois de 1 hora de tentativas com o CRM respondendo erro.)"
      fi
      c_ylw "    O agente de atualização tenta de novo sozinho, por até 3 dias; depois disso são apagadas."
    fi
  fi
  return 0
}
