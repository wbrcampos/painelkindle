# Painel do Kindle (Paperwhite 4)

## Servidor (VPS)
```
cd server && npm install && npm start          # porta 8090
```
Variáveis opcionais:
- `PORT`: porta do servidor
- `PAINEL_TOKEN`: senha simples na URL
- `LAT`, `LON`, `CIDADE`: local do clima
- `CAL_ICS_URL`: um ou mais links do "Endereço secreto no formato iCal" do Google Agenda, separados por vírgula

Eventos fixos ficam em `server/eventos.json`.

Teste: `MOCK_CLIMA=1 node server.js render teste.png`

Rotas:
- `/painel.png?bat=82`: o painel
- `/hora`: hora UTC, que o Kindle usa para acertar o relógio
- `/relogio.json`: a área reservada para o relógio

Para deixar rodando: pm2 (`pm2 start server.js --name painel`) ou systemd.

## Kindle (precisa de jailbreak + KUAL + MRPI/hotfix)
1. Edite `kindle/painel/config.sh` e coloque o endereço do VPS em `SERVIDOR`. Use `http://`, porque o curl do Kindle é antigo.
2. Copie a pasta `kindle/painel` para `extensions/` na raiz do Kindle, pelo USB.
3. No KUAL, abra **Painel → Iniciar painel**. Para voltar ao Kindle normal, use **Parar painel**.

O painel é baixado a cada 30 min e a hora é escrita a cada minuto, só na área do relógio (refresh parcial). A cada 60 min ele faz um refresh completo para limpar o fantasma do e-ink.

O log fica em `extensions/painel/painel.log`.
