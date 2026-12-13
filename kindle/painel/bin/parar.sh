#!/bin/sh
for f in /tmp/painel_toque.pid /tmp/painel.pid; do
  [ -f "$f" ] && { kill -- -"$(cat "$f")" 2>/dev/null; kill "$(cat "$f")" 2>/dev/null; }
done
rm -f /tmp/painel_toque.pid
killall -q dd 2>/dev/null
rm -f /tmp/painel.pid
[ -f /tmp/painel_saida.pid ] && [ "$(cat /tmp/painel_saida.pid)" != "$PPID" ] && kill "$(cat /tmp/painel_saida.pid)" 2>/dev/null
rm -f /tmp/painel_saida.pid
lipc-set-prop com.lab126.powerd preventScreenSaver 0
[ -s /tmp/painel_luz_antes ] && lipc-set-prop com.lab126.powerd flIntensity "$(cat /tmp/painel_luz_antes)" 2>/dev/null
start lab126_gui 2>/dev/null || start framework 2>/dev/null
