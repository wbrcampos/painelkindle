#!/bin/sh
[ -f /tmp/painel.pid ] && kill "$(cat /tmp/painel.pid)" 2>/dev/null
rm -f /tmp/painel.pid
lipc-set-prop com.lab126.powerd preventScreenSaver 0
start lab126_gui 2>/dev/null || start framework 2>/dev/null
