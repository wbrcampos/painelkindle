#!/bin/sh
# Laço do painel: baixa o PNG de tempos em tempos e escreve a hora a cada minuto.
DIR=/mnt/us/extensions/painel
LOG="$DIR/painel.log"
echo "$(date) painel.sh comecou" >> "$LOG"
tr -d '\r' < "$DIR/config.sh" > /tmp/painel_cfg.sh
. /tmp/painel_cfg.sh || { echo "$(date) ERRO: nao consegui ler config.sh" >> "$LOG"; exit 1; }
echo "$(date) config ok: $SERVIDOR" >> "$LOG"
PNG=/tmp/painel.png
FONTE="$DIR/relogio.ttf"
export TZ='<-03>3'                 # America/Fortaleza (UTC-3, sem horário de verão)

FBINK=$(command -v fbink 2>/dev/null)
[ -n "$FBINK" ] || FBINK=$(ls /mnt/us/libkh/bin/fbink /usr/bin/fbink /usr/local/bin/fbink 2>/dev/null | head -1)
[ -n "$FBINK" ] || FBINK=$(find /mnt/us /usr/bin /var/local -name fbink -type f 2>/dev/null | head -1)
[ -n "$FBINK" ] || { echo "$(date) ERRO: fbink nao encontrado" >> "$LOG"; exit 1; }
log() { echo "$(date '+%d/%m %H:%M:%S') $*" >> "$LOG"; }
aviso() { log "$*"; "$FBINK" -q -m -y -4 "$*"; }   # mensagem no rodapé da tela

q() { [ -n "$TOKEN" ] && echo "t=$TOKEN&" ; }

wifi_ok() {
  lipc-set-prop com.lab126.cmd wirelessEnable 1 2>/dev/null
  i=0; while [ $i -lt 20 ]; do
    [ "$(lipc-get-prop com.lab126.wifid cmState 2>/dev/null)" = "CONNECTED" ] && return 0
    sleep 1; i=$((i+1))
  done; return 1
}

acertar_hora() {
  h=$(curl -fsS -m 10 "$SERVIDOR/hora?$(q)") || return
  date -u -s "$h" >/dev/null 2>&1 && hwclock -u -w 2>/dev/null
}

# Estado da tela (página da agenda e vista), compartilhado com o leitor de toques
ESTADO=/tmp/painel_estado        # "pagina vista expira_em"
estado() { [ -f $ESTADO ] && cat $ESTADO || echo "0 normal 0"; }

baixar_painel() {   # $1 = "rapido": não acerta a hora (usado nos toques)
  bat=$(lipc-get-prop com.lab126.powerd battLevel 2>/dev/null)
  set -- "$1" $(estado)
  extra="bat=$bat&pag=$2"; [ "$3" = horas ] && extra="$extra&vista=horas"
  wifi_ok || { aviso "Sem Wi-Fi (desligue o modo aviao)"; return 1; }
  err=$(curl -fsS -m 30 -o "$PNG.novo" "$SERVIDOR/painel.png?$(q)$extra" 2>&1) \
    || { aviso "Servidor inacessivel: $SERVIDOR"; log "curl: $err"; return 1; }
  mv "$PNG.novo" "$PNG"; date +%s > /tmp/painel_ok
  curl -fsS -m 10 -o /tmp/painel_zonas.novo "$SERVIDOR/zonas.txt?$(q)" 2>/dev/null && mv /tmp/painel_zonas.novo /tmp/painel_zonas
  [ "$1" = rapido ] || acertar_hora
  return 0
}

# Baixa e desenha tudo (painel + hora). Trava para o laço e os toques não desenharem ao mesmo tempo.
atualizar_tela() {
  i=0; while ! mkdir /tmp/painel.trava 2>/dev/null; do sleep 1; i=$((i+1)); [ $i -gt 60 ] && break; done
  baixar_painel "$1" && { mostrar_painel; mostrar_hora; rm -f /tmp/painel_aviso; }
  rmdir /tmp/painel.trava 2>/dev/null
}

# Aviso no rodapé quando a última atualização boa ficou velha
aviso_desatualizado() {
  ok=$(cat /tmp/painel_ok 2>/dev/null || echo 0); idade=$(( ($(date +%s) - ok) / 60 ))
  [ $idade -ge 60 ] || return
  if [ $idade -ge 120 ]; then msg="Sem atualizacao ha $((idade / 60))h"; else msg="Sem atualizacao ha ${idade} min"; fi
  [ "$(cat /tmp/painel_aviso 2>/dev/null)" = "$msg" ] && return
  echo "$msg" > /tmp/painel_aviso
  "$FBINK" -q -k top=1396,left=0,width=1072,height=52
  "$FBINK" -q -O -t regular="$FONTE",px=34,top=1398,left=64 "$msg" 2>/dev/null || "$FBINK" -q -y -2 -x 2 "$msg"
}

mostrar_painel() {   # $1 = "-f" para refresh completo
  [ -f "$PNG" ] && "$FBINK" -q -c $1 -g file="$PNG"
}

mostrar_hora() {
  hora=$(date +%H:%M)
  # limpa só a área do relógio (refresh parcial, sem piscar a tela) e escreve a hora
  "$FBINK" -q -k top=${RELOGIO_LIMPA_TOP:-200},left=$RELOGIO_LEFT,width=$RELOGIO_LARGURA,height=${RELOGIO_LIMPA_ALTURA:-300}
  "$FBINK" -q -O -t regular="$FONTE",px=$RELOGIO_PX,top=$RELOGIO_TOP,left=$RELOGIO_LEFT "$hora" 2>/dev/null \
    || "$FBINK" -q -S 16 -y 3 -x 1 "$hora"          # reserva: fonte interna, se a TTF falhar
}

alterna_luz() {
  atual=$(lipc-get-prop com.lab126.powerd flIntensity 2>/dev/null)
  if [ "${atual:-0}" -gt 0 ]; then novo=0; else novo=${LUZ_ACESA:-12}; fi
  lipc-set-prop com.lab126.powerd flIntensity "$novo" 2>/dev/null
  log "luz: $atual -> $novo"
}

# Zonas de toque vêm do servidor (/zonas.txt: nome x1 x2 y1 y2); reserva: botão LUZ do config
zona_de() {
  if [ -s /tmp/painel_zonas ]; then
    while read nome x1 x2 y1 y2; do
      [ $1 -ge $x1 ] && [ $1 -le $x2 ] && [ $2 -ge $y1 ] && [ $2 -le $y2 ] && { echo $nome; return; }
    done < /tmp/painel_zonas
  elif [ $1 -ge $BOTAO_X1 ] && [ $1 -le $BOTAO_X2 ] && [ $2 -ge $BOTAO_Y1 ] && [ $2 -le $BOTAO_Y2 ]; then echo luz
  fi
}

tocar() {
  set -- "$1" $(estado); agora=$(date +%s)
  case "$1/$3" in
    luz/*)            alterna_luz; return ;;
    clima/normal)     echo "0 horas $((agora + 120))" > $ESTADO ;;      # previsão hora a hora por 2 min
    clima/horas|inferior/horas|agenda/horas) echo "0 normal 0" > $ESTADO ;;
    agenda/normal)    echo "$(($2 + 1)) normal $((agora + 180))" > $ESTADO ;;  # próxima página por 3 min
    *) return ;;
  esac
  log "toque: $1 -> $(estado)"
  atualizar_tela rapido
}

# Lê a tela de toque direto do kernel (a interface do Kindle está parada).
# Cada evento tem 16 bytes: tempo(8) tipo(2) codigo(2) valor(4). X=código 53, Y=código 54.
escutar_toque() {
  DEV=""; NOME=""
  for d in /sys/class/input/event*; do
    n=$(cat "$d/device/name" 2>/dev/null)
    log "entrada ${d##*/}: $n"
    case "$n" in *goodix*|*[Tt]ouch*|*cyttsp*|*pt_mt*|*zforce*|*_mt*|*elan*|*-ts|*_ts) DEV=/dev/input/${d##*/}; NOME=$n; break;; esac
  done
  if [ -z "$DEV" ]; then          # reserva: o dispositivo com eixos absolutos (tela de toque)
    for d in /sys/class/input/event*; do
      abs=$(cat "$d/device/capabilities/abs" 2>/dev/null)
      [ -n "$abs" ] && [ "$abs" != "0" ] && { DEV=/dev/input/${d##*/}; NOME=$(cat "$d/device/name"); break; }
    done
  fi
  [ -n "$DEV" ] || { log "ERRO: tela de toque nao encontrada"; return; }
  log "tela de toque: $DEV ($NOME)"
  command -v od >/dev/null 2>&1 || log "ERRO: comando od nao existe"
  x=-1; y=-1; novo=0; fx=0; fy=0; ultimo=0; brutos=0
  exec 3< "$DEV"                      # mantém o sensor aberto: nenhum evento se perde entre leituras
  while true; do
    # lê um bloco (múltiplo de 16 e de 24 bytes: serve para os dois formatos de evento)
    raw=$(dd bs=96 count=1 <&3 2>/dev/null | od -An -v -tu2 | tr -s ' \n' '  ')
    if [ $brutos -lt 3 ]; then log "bruto: $raw"; brutos=$((brutos + 1)); fi
    [ -n "${raw# }" ] || { sleep 1; continue; }
    # cada evento vira "tipo codigo valor" (detecta 16 ou 24 bytes pelo campo de segundos)
    echo "$raw" | awk '{ for (i = 1; i <= NF; i++) w[n++] = $i }
      END { if (n < 8) exit; sz = (w[2] == 0 && w[3] == 0 && n % 12 == 0) ? 12 : 8
            for (i = 0; i + sz <= n; i += sz) { v = w[i+sz-2] + w[i+sz-1] * 65536; if (v >= 2147483648) v -= 4294967296
              print w[i+sz-4], w[i+sz-3], v } }' > /tmp/painel_ev
    while read tipo cod val; do
      solto=0
      if [ "$tipo" = 3 ] && [ "$cod" = 57 ]; then          # ABS_MT_TRACKING_ID: dedo novo (>=0) ou levantado (-1)
        if [ "$val" -ge 0 ]; then novo=1; fx=0; fy=0; else solto=1; fi
      elif [ "$tipo" = 1 ] && [ "$cod" = 330 ]; then       # BTN_TOUCH (telas sem tracking id)
        if [ "$val" = 1 ]; then novo=1; fx=0; fy=0; else solto=1; fi
      elif [ "$tipo" = 3 ]; then                           # posição: guarda a primeira do toque
        { [ "$cod" = 53 ] || [ "$cod" = 0 ]; } && [ $fx = 0 ] && { x=$val; fx=1; }
        { [ "$cod" = 54 ] || [ "$cod" = 1 ]; } && [ $fy = 0 ] && { y=$val; fy=1; }
      fi
      if [ $solto = 1 ] && [ "$novo" = 1 ] && [ $x -ge 0 ] && [ $y -ge 0 ]; then
        novo=0                                             # o sensor só manda o eixo que mudou: x ou y podem vir do toque anterior
        log "toque em $x,$y"
        tocar "$(zona_de $x $y)"
      elif [ $solto = 1 ]; then novo=0
      fi
    done < /tmp/painel_ev
  done
}

# --- preparar o aparelho ---
lipc-set-prop com.lab126.powerd preventScreenSaver 1
if [ -n "$LUZ" ]; then   # guarda a luz atual para restaurar ao sair
  lipc-get-prop com.lab126.powerd flIntensity > /tmp/painel_luz_antes 2>/dev/null
  lipc-set-prop com.lab126.powerd flIntensity "$LUZ" 2>/dev/null \
    || for b in /sys/class/backlight/*/brightness; do echo "$LUZ" > "$b"; done 2>/dev/null
fi
stop lab126_gui 2>/dev/null || stop framework 2>/dev/null
sleep 2
log "painel iniciado (fbink: $FBINK, servidor: $SERVIDOR)"
escutar_toque &
echo $! > /tmp/painel_toque.pid
"$FBINK" -q -c -m -y 10 "Painel: conectando..."

echo "0 normal 0" > $ESTADO; rm -f /tmp/painel_aviso /tmp/painel_zonas; rmdir /tmp/painel.trava 2>/dev/null
ultimo_dl=0; ultima_limpeza=0; n=0
atualizar_tela; mostrar_painel -f; mostrar_hora
while true; do
  # página/vista temporária expirou: volta ao normal
  set -- $(estado)
  if [ "$3" != 0 ] && [ $(date +%s) -ge "$3" ]; then echo "0 normal 0" > $ESTADO; atualizar_tela rapido; fi
  if [ $((n - ultimo_dl)) -ge "$INTERVALO_PAINEL" ]; then
    atualizar_tela; ultimo_dl=$n
  fi
  if [ $((n - ultima_limpeza)) -ge "$LIMPEZA_TOTAL" ]; then
    mostrar_painel -f; ultima_limpeza=$n
  fi
  mostrar_hora
  aviso_desatualizado
  # dorme até a virada do próximo minuto
  s=$(date +%S); sleep $((60 - ${s#0}))
  n=$((n + 1))
done
