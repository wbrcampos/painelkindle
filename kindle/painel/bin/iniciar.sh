#!/bin/sh
DIR=/mnt/us/extensions/painel
[ -f /tmp/painel.pid ] && kill "$(cat /tmp/painel.pid)" 2>/dev/null
echo "$(date) KUAL chamou iniciar.sh" >> "$DIR/painel.log"
nohup /bin/sh "$DIR/bin/painel.sh" >/dev/null 2>&1 &
echo $! > /tmp/painel.pid
