#!/bin/sh
DIR=/mnt/us/extensions/painel
LOG="$DIR/painel.log"
echo "$(date) KUAL chamou iniciar.sh" >> "$LOG"
[ -f /tmp/painel.pid ] && kill "$(cat /tmp/painel.pid)" 2>/dev/null
# remove CR (\r) caso algum arquivo tenha sido salvo com quebra de linha do Windows
tr -d '\r' < "$DIR/bin/painel.sh" > /tmp/painel_run.sh
# roda desligado do KUAL; qualquer erro do script vai para o log
if command -v setsid >/dev/null 2>&1; then
  setsid /bin/sh /tmp/painel_run.sh >> "$LOG" 2>&1 < /dev/null &
elif command -v nohup >/dev/null 2>&1; then
  nohup /bin/sh /tmp/painel_run.sh >> "$LOG" 2>&1 < /dev/null &
else
  /bin/sh /tmp/painel_run.sh >> "$LOG" 2>&1 < /dev/null &
fi
echo $! > /tmp/painel.pid
echo "$(date) painel.sh disparado (pid $!)" >> "$LOG"

# saída pelo botão liga/desliga: um toque no botão encerra o painel e volta ao Kindle normal
tr -d '\r' < "$DIR/bin/parar.sh" > /tmp/painel_parar.sh
(
  lipc-wait-event com.lab126.powerd goingToScreenSaver,suspending >/dev/null 2>&1
  echo "$(date) botao liga/desliga: saindo do painel" >> "$LOG"
  /bin/sh /tmp/painel_parar.sh
) >/dev/null 2>&1 < /dev/null &
echo $! > /tmp/painel_saida.pid
