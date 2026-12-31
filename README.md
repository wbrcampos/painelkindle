# Painel do Kindle (Paperwhite 4)

## Servidor (VPS)
```
cd server && npm install && npm start          # porta 8090
```
Variáveis opcionais:
- `PORT`: porta do servidor
- `PAINEL_TOKEN`: senha simples na URL
- `CLIMA_DEVICE_TOKEN`: token da estação (obrigatório para gravar leituras; sem ele o POST recusa tudo)
- `CLIMA_DB`: caminho do SQLite (padrão `server/clima.sqlite`)
- `CLIMA_DISPOSITIVO`: estação mostrada no painel e usada no aviso de chuva (padrão `quintal`)
- `VOICEMONKEY_TOKEN`, `VOICEMONKEY_DEVICE`: token e ID da rotina do Voice Monkey que avisa a chuva na Alexa (sem os dois, o aviso fica desligado)
- `IA_API_KEY`, `ROBO_TOKEN`: chave da API de IA (por padrão, do Google AI Studio) e senha do robô de mesa para as falas geradas por IA (sem os dois, fica desligado)
- `IA_URL`, `IA_MODELO`: endpoint compatível com chat/completions e modelo (padrão Gemini, `gemini-3.5-flash-lite`, disponível no plano gratuito do Google AI Studio)
- `LAT`, `LON`, `CIDADE`: local do clima
- `CAL_ICS_URL`: um ou mais links do "Endereço secreto no formato iCal" do Google Agenda, separados por vírgula

Gere um token forte para a estação:
```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Coloque o valor em `CLIMA_DEVICE_TOKEN` (veja `.env.example`). O processo precisa dessa variável no ambiente; o servidor não carrega `.env` sozinho.

Testes do módulo de clima: `cd server && npm test`

Eventos fixos ficam em `server/eventos.json`.

Teste: `MOCK_CLIMA=1 node server.js render teste.png`

Rotas:
- `/painel.png?bat=82`: o painel
- `/hora`: hora UTC, que o Kindle usa para acertar o relógio
- `/relogio.json`: a área reservada para o relógio
- `POST /api/clima/leituras`: a estação grava uma leitura (`X-Device-Token`; sem `PAINEL_TOKEN`)
- `GET /api/clima/atual?dispositivo=quintal`: última leitura (`desatualizado` se tiver mais de 15 min). Cada leitura traz `situacao` (`chovendo`, `molhado` ou `seco`) e `chuva`, verdadeiro só em `chovendo`
- `GET /api/clima/historico?dispositivo=quintal&horas=24`: leituras em ordem crescente (`horas` de 1 a 720)
- `GET /api/robo/fala`: fala de até 40 caracteres e cara para o robô de mesa (`X-Robo-Token`; sem `PAINEL_TOKEN`)

A fala do robô usa a leitura e o histórico da estação, a previsão do Open-Meteo e o estado que o robô envia na URL (`cara`, `energia`, `rabugice`, `tedio`, `desconfia`, `calor`, `seco`). A agenda não é enviada à IA. O servidor consulta a IA no máximo uma vez a cada 2 min e 120 vezes por dia; fora disso, ou se a IA falhar, responde com erro e o robô usa as frases dele. Gere o `ROBO_TOKEN` como o token da estação e coloque o mesmo valor no firmware do robô.

O painel mostra a temperatura da previsão e, ao lado, a última leitura de `CLIMA_DISPOSITIVO` com chuva e umidade da estação. Máxima, mínima, vento e umidade da cidade continuam vindo do Open-Meteo.

O sensor mede água na placa, que pode demorar horas para secar. Por isso o painel mostra "chovendo" só quando `chuva_raw` está abaixo de 590 e caiu 100 ou mais em 30 min; sem essa queda, ou entre 590 e 899, mostra "molhado"; a partir de 900, "seco". Uma chuva longa e constante também vira "molhado". A mesma regra vale para a API e o robô. A Alexa continua usando só o limiar de 590, com a confirmação de 2 min.

Quando a estação informa chuva com `chuva_raw` abaixo de 590 (quanto menor, mais molhada a placa) e isso não se desfaz em 2 min, o servidor dispara a rotina do Voice Monkey. O aviso só sai das 8h às 21h, no fuso do painel; se a chuva começou antes das 8h e continua, ele sai pouco depois das 8h. O aviso sai uma vez por chuva: o próximo exige 30 min de intervalo e que a placa tenha secado por completo (`chuva_raw` de 1000 ou mais). Leituras reenviadas com mais de 5 min de atraso são ignoradas no aviso.

Na subida, o servidor cria as tabelas `clima_leituras` e `clima_avisos` se ainda não existirem. Não há migração separada.

Exemplos (troque o host, o token da estação e o `PAINEL_TOKEN`):
```
curl -sS -X POST "https://SEU-HOST/api/clima/leituras" \
  -H "Content-Type: application/json" \
  -H "X-Device-Token: $CLIMA_DEVICE_TOKEN" \
  -d '{"dispositivo":"quintal","temp":28.4,"umid":74.0,"chuva":true,"chuva_raw":412,"idade_s":0}'

curl -sS "https://SEU-HOST/api/clima/atual?dispositivo=quintal&t=$PAINEL_TOKEN"

curl -sS "https://SEU-HOST/api/clima/historico?dispositivo=quintal&horas=24&t=$PAINEL_TOKEN"
```

HTTPS: o `server.js` escuta HTTP na porta 8090. HTTPS só existe se um proxy (nginx, Caddy etc.) terminar TLS na frente. Encaminhe `/api/clima/` para `http://127.0.0.1:8090`, preserve o header `X-Device-Token` e não limite o corpo abaixo de 1 KB. O firmware da estação precisa falar HTTPS com esse host.

Para deixar rodando: pm2 (`pm2 start server.js --name painel`) ou systemd.

## Kindle (precisa de jailbreak + KUAL + MRPI/hotfix)
1. Edite `kindle/painel/config.sh` e coloque o endereço do VPS em `SERVIDOR`. Use `http://`, porque o curl do Kindle é antigo.
2. Copie a pasta `kindle/painel` para `extensions/` na raiz do Kindle, pelo USB.
3. No KUAL, abra **Painel → Iniciar painel**. Para voltar ao Kindle normal, use **Parar painel**.

O painel é baixado a cada 10 min (`INTERVALO_PAINEL`) e a hora é escrita a cada minuto, só na área do relógio (refresh parcial). A cada 60 min ele faz um refresh completo para limpar o fantasma do e-ink.

O log fica em `extensions/painel/painel.log`.
