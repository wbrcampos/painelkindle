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

baixar_painel() {
  bat=$(lipc-get-prop com.lab126.powerd battLevel 2>/dev/null)
  wifi_ok || { aviso "Sem Wi-Fi (desligue o modo aviao)"; return 1; }
  err=$(curl -fsS -m 30 -o "$PNG.novo" "$SERVIDOR/painel.png?$(q)bat=$bat" 2>&1) \
    || { aviso "Servidor inacessivel: $SERVIDOR"; log "curl: $err"; return 1; }
  mv "$PNG.novo" "$PNG"; acertar_hora; return 0
}

mostrar_painel() {   # $1 = "-f" para refresh completo
  [ -f "$PNG" ] && "$FBINK" -q -c $1 -g file="$PNG"
}

mostrar_hora() {
  hora=$(date +%H:%M)
  # limpa só a área do relógio (refresh parcial, sem piscar a tela) e escreve a hora
  "$FBINK" -q -k top=$RELOGIO_TOP,left=$RELOGIO_LEFT,width=$RELOGIO_LARGURA,height=$RELOGIO_ALTURA
  "$FBINK" -q -O -t regular="$FONTE",px=$RELOGIO_PX,top=$RELOGIO_TOP,left=$RELOGIO_LEFT "$hora" 2>/dev/null \
    || "$FBINK" -q -S 16 -y 3 -x 1 "$hora"          # reserva: fonte interna, se a TTF falhar
}

alterna_luz() {
  atual=$(lipc-get-prop com.lab126.powerd flIntensity 2>/dev/null)
  if [ "${atual:-0}" -gt 0 ]; then novo=0; else novo=${LUZ_ACESA:-12}; fi
  lipc-set-prop com.lab126.powerd flIntensity "$novo" 2>/dev/null
  log "luz: $atual -> $novo"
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
  x=-1; y=-1; ultimo=0; brutos=0
  while true; do
    # lê um bloco (múltiplo de 16 e de 24 bytes: serve para os dois formatos de evento)
    raw=$(dd if="$DEV" bs=96 count=1 2>/dev/null | od -An -v -tu2 | tr -s ' \n' '  ')
    if [ $brutos -lt 3 ]; then log "bruto: $raw"; brutos=$((brutos + 1)); fi
    [ -n "${raw# }" ] || { sleep 1; continue; }
    # cada evento vira "tipo codigo valor" (detecta 16 ou 24 bytes pelo campo de segundos)
    echo "$raw" | awk '{ for (i = 1; i <= NF; i++) w[n++] = $i }
      END { if (n < 8) exit; sz = (w[2] == 0 && w[3] == 0 && n % 12 == 0) ? 12 : 8
            for (i = 0; i + sz <= n; i += sz) { v = w[i+sz-2] + w[i+sz-1] * 65536; if (v >= 2147483648) v -= 4294967296
              print w[i+sz-4], w[i+sz-3], v } }' > /tmp/painel_ev
    while read tipo cod val; do
      if [ "$tipo" = 3 ]; then
        { [ "$cod" = 53 ] || [ "$cod" = 0 ]; } && [ $x -lt 0 ] && x=$val
        { [ "$cod" = 54 ] || [ "$cod" = 1 ]; } && [ $y -lt 0 ] && y=$val
      elif [ "$tipo" = 0 ] && [ $x -ge 0 ] && [ $y -ge 0 ]; then
        agora=$(date +%s)
        if [ $((agora - ultimo)) -ge 2 ]; then
          log "toque em $x,$y"
          if [ $x -ge $BOTAO_X1 ] && [ $x -le $BOTAO_X2 ] && [ $y -ge $BOTAO_Y1 ] && [ $y -le $BOTAO_Y2 ]; then
            alterna_luz
          fi
          ultimo=$agora
        fi
      elif [ "$tipo" = 1 ] && [ "$cod" = 330 ] && [ "$val" = 0 ]; then
        x=-1; y=-1                                 # dedo levantado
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

ultimo_dl=-999; ultima_limpeza=-999; n=0
baixar_painel && ultimo_dl=0
mostrar_painel -f; ultima_limpeza=0
while true; do
  if [ $((n - ultimo_dl)) -ge "$INTERVALO_PAINEL" ]; then
    baixar_painel && { ultimo_dl=$n; mostrar_painel; }
  fi
  if [ $((n - ultima_limpeza)) -ge "$LIMPEZA_TOTAL" ]; then
    mostrar_painel -f; ultima_limpeza=$n
  fi
  mostrar_hora
  # dorme até a virada do próximo minuto
  s=$(date +%S); sleep $((60 - ${s#0}))
  n=$((n + 1))
done
