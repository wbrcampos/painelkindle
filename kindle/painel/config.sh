# Ajuste aqui ------------------------------------------------------------
SERVIDOR="http://SEU-VPS:8090"     # endereço do server.js
TOKEN=""                           # o mesmo PAINEL_TOKEN do servidor (ou vazio)
INTERVALO_PAINEL=30                # minutos entre downloads do painel
LIMPEZA_TOTAL=60
LUZ=0                              # luz de fundo enquanto o painel roda (0 = apagada, até 24); vazio = não mexe                   # minutos entre refresh completo (tira o fantasma)

# Área do relógio — igual a CLOCK_BOX do server.js (pixels da tela 1072x1448)
RELOGIO_TOP=100
RELOGIO_LEFT=64
RELOGIO_ALTURA=400
RELOGIO_LARGURA=944
RELOGIO_PX=480                     # tamanho da fonte do FBInk (aumente/diminua a gosto)
