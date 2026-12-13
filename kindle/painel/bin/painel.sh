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
