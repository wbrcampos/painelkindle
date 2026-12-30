# Ajuste aqui ------------------------------------------------------------
SERVIDOR="http://SEU-VPS:8090"     # endereço do server.js
TOKEN=""                           # o mesmo PAINEL_TOKEN do servidor (ou vazio)
INTERVALO_PAINEL=5                 # minutos entre downloads; com 5, compromissos e VPS se alternam
LIMPEZA_TOTAL=60                   # minutos entre refresh completo (tira o fantasma)
LUZ=0                              # luz de fundo com o painel rodando: 0 = apagada (até 24); vazio = não mexe
LUZ_ACESA=12                       # intensidade ao tocar no botão LUZ (1 a 24)

# Botão LUZ na tela (área de toque, em pixels; generosa de propósito)
BOTAO_X1=800
BOTAO_X2=1072
BOTAO_Y1=460
BOTAO_Y2=640

# Área do relógio — igual a CLOCK_BOX do server.js (pixels da tela 1072x1448)
RELOGIO_TOP=20                     # layout lista (no layout calendário: 100)
RELOGIO_LEFT=64
RELOGIO_ALTURA=400
RELOGIO_LIMPA_TOP=138              # faixa apagada a cada minuto (lista: 138 / calendário: 200)
RELOGIO_LIMPA_ALTURA=274           # (lista: 274 / calendário: 300) — vai até logo acima da data
RELOGIO_LARGURA=944
RELOGIO_PX=420                     # tamanho da fonte do FBInk (aumente/diminua a gosto)
