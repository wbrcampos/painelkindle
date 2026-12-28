import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.CLIMA_DB = ':memory:';
process.env.CLIMA_DEVICE_TOKEN = 'token-de-teste-clima';
process.env.VOICEMONKEY_TOKEN = 'token-falso';
process.env.VOICEMONKEY_DEVICE = 'rotina-teste';
delete process.env.CLIMA_DISPOSITIVO;

const { criarServidor } = await import('./server.js');
const { abrirDb } = await import('./clima.js');
const { comecouChuva, dispararAlexa } = await import('./aviso-chuva.js');

let servidor, alexa, base, pedidos = [], respostas = [];
const ouvir = s => new Promise(ok => s.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${s.address().port}`)));

before(async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T12:00:00-03:00') });
  alexa = http.createServer(async (req, res) => {
    let corpo = '';
    for await (const p of req) corpo += p;
    pedidos.push({ auth: req.headers.authorization, corpo: JSON.parse(corpo) });
    res.writeHead(respostas.shift() || 200).end('{"success":true}');
  });
  process.env.VOICEMONKEY_URL = await ouvir(alexa);
  servidor = criarServidor();
  base = await ouvir(servidor);
});
after(() => { servidor.close(); alexa.close(); mock.timers.reset(); });
beforeEach(() => { abrirDb(':memory:'); pedidos = []; respostas = []; });

async function post(extra) {
  const r = await fetch(base + '/api/clima/leituras', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Token': 'token-de-teste-clima' },
    body: JSON.stringify({ dispositivo: 'quintal', temp: 25, umid: 80, chuva: true, ...extra }),
  });
  assert.equal(r.status, 201);
}
const assentar = () => new Promise(ok => setTimeout(ok, 100));

test('avisa uma vez quando começa a chover, mesmo com o sensor oscilando', async () => {
  await post({ chuva: false });
  await post({});
  await post({ chuva: false });
  await post({});
  await assentar();
  assert.deepEqual(pedidos, [{ auth: 'Bearer token-falso', corpo: { device: 'rotina-teste' } }]);
});

test('não avisa em leitura seca, leitura atrasada ou outro dispositivo', async () => {
  await post({ chuva: false });
  await post({ idade_s: 600 });
  await post({ dispositivo: 'varanda' });
  await assentar();
  assert.equal(pedidos.length, 0);
});

test('chuva reenviada com atraso não impede o aviso da chuva atual', async () => {
  await post({ idade_s: 600 });
  await post({});
  await assentar();
  assert.equal(pedidos.length, 1);
});

test('chuva nova só depois de 30 min sem chuva, em UTC ou com fuso -03:00', () => {
  const agora = Date.parse('2026-12-28T12:00:00Z'), atual = { chuva: true, idade_s: 0 };
  const em = t => [{ medido_em: t, recebido_em: t }];
  assert.equal(comecouChuva(atual, em('2026-12-28T11:31:00.000Z'), agora), false);
  assert.equal(comecouChuva(atual, em('2026-12-28T08:31:00.000-03:00'), agora), false);
  assert.equal(comecouChuva(atual, em('2026-12-28T11:29:00.000Z'), agora), true);
  assert.equal(comecouChuva(atual, em('2026-12-28T08:29:00.000-03:00'), agora), true);
});

test('avisa só das 8h às 20h de Fortaleza', () => {
  const as = h => comecouChuva({ chuva: true, idade_s: 0 }, [], Date.parse(`2026-12-28T${h}-03:00`));
  assert.equal(as('07:59:59'), false);
  assert.equal(as('08:00:00'), true);
  assert.equal(as('19:59:59'), true);
  assert.equal(as('20:00:00'), false);
  assert.equal(as('02:20:00'), false);
  assert.equal(as('00:10:00'), false);
});

test('chuva que começou antes das 8h é avisada uma vez a partir das 8h', () => {
  const atual = { chuva: true, idade_s: 0 }, r = t => ({ medido_em: t, recebido_em: t });
  const antes = [r('2026-12-28T07:40:00-03:00'), r('2026-12-28T07:58:00-03:00')];
  assert.equal(comecouChuva(atual, antes, Date.parse('2026-12-28T08:03:00-03:00')), true);
  assert.equal(comecouChuva(atual, [...antes, r('2026-12-28T08:03:00-03:00')], Date.parse('2026-12-28T08:08:00-03:00')), false);
});

test('repete em erro 5xx, desiste em 4xx e fica desligado sem token', async () => {
  respostas = [500, 200];
  assert.equal(await dispararAlexa([1, 1]), true);
  assert.equal(pedidos.length, 2);
  respostas = [401];
  assert.equal(await dispararAlexa([1, 1]), false);
  assert.equal(pedidos.length, 3);
  delete process.env.VOICEMONKEY_TOKEN;
  assert.equal(await dispararAlexa([1, 1]), false);
  assert.equal(pedidos.length, 3);
  process.env.VOICEMONKEY_TOKEN = 'token-falso';
});
