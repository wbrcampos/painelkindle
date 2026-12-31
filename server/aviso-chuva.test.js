import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.CLIMA_DB = ':memory:';
process.env.VOICEMONKEY_TOKEN = 'token-falso';
process.env.VOICEMONKEY_DEVICE = 'rotina-teste';
delete process.env.CLIMA_DISPOSITIVO;

const { abrirDb } = await import('./clima.js');
const { avisarChuva, dispararAlexa } = await import('./aviso-chuva.js');

let alexa, db, pedidos = [], respostas = [], avisos = 0, falhar = false;

before(async () => {
  alexa = http.createServer(async (req, res) => {
    let corpo = '';
    for await (const p of req) corpo += p;
    pedidos.push({ auth: req.headers.authorization, corpo: JSON.parse(corpo) });
    res.writeHead(respostas.shift() || 200).end('{"success":true}');
  });
  await new Promise(ok => alexa.listen(0, '127.0.0.1', ok));
  process.env.VOICEMONKEY_URL = `http://127.0.0.1:${alexa.address().port}`;
});
after(() => alexa.close());
beforeEach(() => { db = abrirDb(':memory:'); pedidos = []; respostas = []; avisos = 0; falhar = false; });
afterEach(async () => { try { await passar(10); } catch { /* teste com relógio real */ } mock.timers.reset(); });

const relogio = h => mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse(`2026-12-28T${h}-03:00`) });
async function passar(min) {
  mock.timers.tick(min * 60_000);
  for (let i = 0; i < 5; i++) await Promise.resolve();
}
function ler(raw, extra = {}) {
  const l = { dispositivo: 'quintal', chuva: raw < 610, chuva_raw: raw, idade_s: 0, ...extra };
  const em = new Date(Date.now() - l.idade_s * 1000).toISOString();
  db.prepare('INSERT INTO clima_leituras (dispositivo, chuva, chuva_raw, medido_em, recebido_em) VALUES (?, ?, ?, ?, ?)')
    .run(l.dispositivo, l.chuva ? 1 : 0, raw, em, new Date().toISOString());
  avisarChuva(db, l, async () => { avisos++; return !falhar; });
}

test('oscilação rápida do sensor não gera aviso', async () => {
  relogio('12:35:21');
  ler(580); await passar(0.03);
  ler(800); await passar(5);
  assert.equal(avisos, 0);
});

test('chuva que continua por 2 min gera um aviso só', async () => {
  relogio('11:10:00');
  ler(175); await passar(1.9);
  assert.equal(avisos, 0);
  await passar(0.2);
  assert.equal(avisos, 1);
  for (let i = 0; i < 12; i++) { ler(500); await passar(5); }
  assert.equal(avisos, 1);
});

test('só avisa com chuva_raw abaixo de 590; sem chuva_raw vale o que a estação diz', async () => {
  relogio('12:00:00');
  ler(590); await passar(5);
  ler(595); await passar(5);
  assert.equal(avisos, 0);
  ler(589); await passar(1); ler(600); await passar(5);
  assert.equal(avisos, 0);
  ler(589); await passar(3);
  assert.equal(avisos, 1);
  db = abrirDb(':memory:');
  ler(null, { chuva: true }); await passar(3);
  assert.equal(avisos, 2);
});

test('oscilação não impede o aviso da chuva que vem logo depois', async () => {
  relogio('12:00:00');
  ler(597); ler(800); await passar(1);
  ler(300); await passar(3);
  assert.equal(avisos, 1);
});

test('depois de um aviso, só avisa de novo se a placa secou por completo', async () => {
  relogio('11:10:00');
  ler(175); await passar(3);
  ler(744); await passar(60);
  ler(300); await passar(5);
  assert.equal(avisos, 1);
  ler(1005); await passar(5);
  ler(300); await passar(5);
  assert.equal(avisos, 2);
});

test('avisa só das 8h às 21h; chuva que atravessa as 8h é avisada', async () => {
  relogio('07:50:00');
  ler(300); await passar(5);
  assert.equal(avisos, 0);
  await passar(4); ler(300); await passar(5);
  assert.equal(avisos, 1);
  mock.timers.reset();
  db = abrirDb(':memory:'); relogio('20:55:00');
  ler(300); await passar(3);
  assert.equal(avisos, 2);
  mock.timers.reset();
  db = abrirDb(':memory:'); relogio('20:59:00');
  ler(300); await passar(5);
  assert.equal(avisos, 2);
});

test('ignora leitura atrasada e outro dispositivo', async () => {
  relogio('12:00:00');
  ler(300, { idade_s: 600 });
  ler(300, { dispositivo: 'varanda' });
  await passar(5);
  assert.equal(avisos, 0);
});

test('se o disparo falhar, tenta de novo na próxima leitura com chuva', async () => {
  relogio('12:00:00');
  falhar = true; ler(300); await passar(5);
  falhar = false; ler(300); await passar(5);
  assert.equal(avisos, 2);
  ler(300); await passar(5);
  assert.equal(avisos, 2);
});

test('disparo: repete em erro 5xx, desiste em 4xx e fica desligado sem token', async () => {
  respostas = [500, 200];
  assert.equal(await dispararAlexa([1, 1]), true);
  assert.deepEqual(pedidos[1], { auth: 'Bearer token-falso', corpo: { device: 'rotina-teste' } });
  respostas = [401];
  assert.equal(await dispararAlexa([1, 1]), false);
  assert.equal(pedidos.length, 3);
  delete process.env.VOICEMONKEY_TOKEN;
  assert.equal(await dispararAlexa([1, 1]), false);
  assert.equal(pedidos.length, 3);
  process.env.VOICEMONKEY_TOKEN = 'token-falso';
});
