import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clima-'));
process.env.CLIMA_DB = path.join(dir, 'clima.sqlite');
process.env.CLIMA_DEVICE_TOKEN = 'token-de-teste-clima';
process.env.PAINEL_TOKEN = 'painel-teste';
process.env.MOCK_CLIMA = '1';
delete process.env.VOICEMONKEY_TOKEN;      // os testes nunca acionam a Alexa de verdade

const { criarServidor } = await import('./server.js');
const { abrirDb } = await import('./clima.js');

let servidor, base;

before(async () => {
  abrirDb(process.env.CLIMA_DB);
  servidor = criarServidor();
  await new Promise(resolve => servidor.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${servidor.address().port}`;
});

after(async () => {
  await new Promise(resolve => servidor.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

const leitura = (extra = {}) => ({
  dispositivo: 'quintal', temp: 28.4, umid: 74.0, chuva: true, chuva_raw: 300, idade_s: 0, ...extra,
});

async function post(corpo, token = process.env.CLIMA_DEVICE_TOKEN) {
  const headers = { 'Content-Type': 'application/json' };
  if (token !== undefined) headers['X-Device-Token'] = token;
  return fetch(base + '/api/clima/leituras', { method: 'POST', headers, body: JSON.stringify(corpo) });
}

test('POST grava leitura e GET atual devolve com desatualizado', async () => {
  const r = await post(leitura());
  assert.equal(r.status, 201);
  assert.deepEqual(await r.json(), { ok: true });

  const atual = await fetch(base + '/api/clima/atual?dispositivo=quintal&t=painel-teste');
  assert.equal(atual.status, 200);
  const j = await atual.json();
  assert.equal(j.dispositivo, 'quintal');
  assert.equal(j.temp, 28.4);
  assert.equal(j.umid, 74);
  assert.equal(j.chuva, true);
  assert.equal(j.chuva_raw, 300);
  assert.equal(j.desatualizado, false);
  assert.match(j.medido_em, /-03:00$/);
  assert.ok(Math.abs(Date.now() - Date.parse(j.medido_em)) < 5000);
  const horaLocal = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Fortaleza', hour: '2-digit', hourCycle: 'h23',
  }).format(new Date(j.medido_em));
  assert.equal(j.medido_em.slice(11, 13), horaLocal);
});

test('POST recusa token inválido ou ausente', async () => {
  const ruim = await post(leitura(), 'token-errado');
  assert.equal(ruim.status, 401);
  const sem = await fetch(base + '/api/clima/leituras', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(leitura()),
  });
  assert.equal(sem.status, 401);
});

test('POST recusa tudo se CLIMA_DEVICE_TOKEN não estiver definido', async () => {
  const anterior = process.env.CLIMA_DEVICE_TOKEN;
  delete process.env.CLIMA_DEVICE_TOKEN;
  try {
    const r = await post(leitura(), anterior);
    assert.equal(r.status, 401);
  } finally {
    process.env.CLIMA_DEVICE_TOKEN = anterior;
  }
});

test('POST recusa temp e umid fora da faixa', async () => {
  assert.equal((await post(leitura({ temp: 80.1 }))).status, 400);
  assert.equal((await post(leitura({ temp: -40.1 }))).status, 400);
  assert.equal((await post(leitura({ umid: -0.1 }))).status, 400);
  assert.equal((await post(leitura({ umid: 100.1 }))).status, 400);
});

test('POST aceita temp e umid null quando o DHT22 falha', async () => {
  const r = await post(leitura({ dispositivo: 'varanda', temp: null, umid: null, chuva: false, chuva_raw: 1023 }));
  assert.equal(r.status, 201);
  const atual = await fetch(base + '/api/clima/atual?dispositivo=varanda&t=painel-teste');
  assert.equal(atual.status, 200);
  const j = await atual.json();
  assert.equal(j.temp, null);
  assert.equal(j.umid, null);
  assert.equal(j.chuva, false);
});

test('POST não exige PAINEL_TOKEN; GET exige; /hora continua protegida', async () => {
  const semPainel = await fetch(base + '/api/clima/atual?dispositivo=quintal');
  assert.equal(semPainel.status, 403);
  const hora = await fetch(base + '/hora');
  assert.equal(hora.status, 403);
  const horaOk = await fetch(base + '/hora?t=painel-teste');
  assert.equal(horaOk.status, 200);
});

test('idade_s atrasa medido_em e GET historico ordena crescente', async () => {
  const r = await post(leitura({ dispositivo: 'jardim', idade_s: 120, temp: 21 }));
  assert.equal(r.status, 201);
  await post(leitura({ dispositivo: 'jardim', idade_s: 10, temp: 22 }));
  const hist = await fetch(base + '/api/clima/historico?dispositivo=jardim&horas=24&t=painel-teste');
  assert.equal(hist.status, 200);
  const j = await hist.json();
  assert.equal(j.leituras.length, 2);
  assert.ok(j.leituras[0].medido_em < j.leituras[1].medido_em);
  const atual = await (await fetch(base + '/api/clima/atual?dispositivo=jardim&t=painel-teste')).json();
  assert.equal(atual.temp, 22);
});

test('chuva no endpoint segue chuva_raw abaixo de 590, mesmo se a estação marcar chuva', async () => {
  assert.equal((await post(leitura({ dispositivo: 'limiar', chuva: true, chuva_raw: 590 }))).status, 201);
  const acima = await (await fetch(base + '/api/clima/atual?dispositivo=limiar&t=painel-teste')).json();
  assert.equal(acima.chuva, false);
  assert.equal(acima.chuva_raw, 590);
  assert.equal((await post(leitura({ dispositivo: 'limiar', chuva: true, chuva_raw: 589 }))).status, 201);
  const abaixo = await (await fetch(base + '/api/clima/atual?dispositivo=limiar&t=painel-teste')).json();
  assert.equal(abaixo.chuva, true);
  assert.equal(abaixo.chuva_raw, 589);
});

test('endpoint informa situacao sem mudar o campo chuva', async () => {
  const atual = async () => (await fetch(base + '/api/clima/atual?dispositivo=placa&t=painel-teste')).json();
  assert.equal((await post(leitura({ dispositivo: 'placa', chuva_raw: 1020, idade_s: 2400 }))).status, 201);
  assert.equal((await atual()).situacao, 'seco');
  assert.equal((await post(leitura({ dispositivo: 'placa', chuva_raw: 400, idade_s: 2100 }))).status, 201);
  const chuva = await atual();
  assert.equal(chuva.situacao, 'chovendo');
  assert.equal(chuva.chuva, true);
  assert.equal((await post(leitura({ dispositivo: 'placa', chuva_raw: 390, idade_s: 0 }))).status, 201);
  const molhado = await atual();
  assert.equal(molhado.situacao, 'molhado');
  assert.equal(molhado.chuva, true);
  const hist = await (await fetch(base + '/api/clima/historico?dispositivo=placa&horas=1&t=painel-teste')).json();
  assert.deepEqual(hist.leituras.map(l => l.situacao), ['seco', 'chovendo', 'molhado']);
});

test('GET atual devolve 404 sem leitura', async () => {
  const r = await fetch(base + '/api/clima/atual?dispositivo=inexistente&t=painel-teste');
  assert.equal(r.status, 404);
});

test('ultimaLeitura devolve a leitura mais recente do dispositivo', async () => {
  const { ultimaLeitura } = await import('./clima.js');
  assert.equal((await post(leitura({ dispositivo: 'painel', temp: 27.5, umid: 61 }))).status, 201);
  const atual = ultimaLeitura('painel');
  assert.equal(atual.dispositivo, 'painel');
  assert.equal(atual.temp, 27.5);
  assert.equal(atual.umid, 61);
  assert.equal(atual.desatualizado, false);
  assert.equal(ultimaLeitura('inexistente'), null);
});

test('situacaoChuva separa chuva nova de placa ainda molhada', async () => {
  const { abrirDb, isoNoFuso, situacaoChuva, ultimaLeitura } = await import('./clima.js');
  const db = abrirDb(':memory:'), t0 = Date.now() - 6 * 3600_000;
  const ler = (min, raw, chuva = raw < 590) => {
    const em = isoNoFuso(new Date(t0 + min * 60_000));
    db.prepare('INSERT INTO clima_leituras (dispositivo, chuva, chuva_raw, medido_em, recebido_em) VALUES (?, ?, ?, ?, ?)')
      .run('placa', chuva ? 1 : 0, raw, em, em);
    return situacaoChuva(ultimaLeitura('placa'));
  };
  assert.equal(ler(0, 1020), 'seco');
  assert.equal(ler(5, 460), 'chovendo');
  assert.equal(ler(30, 300), 'chovendo');
  assert.equal(ler(65, 290), 'molhado');
  assert.equal(ler(70, 150), 'chovendo');
  assert.equal(ler(110, 560), 'molhado');
  assert.equal(ler(111, 640), 'molhado');
  assert.equal(ler(112, 575), 'molhado');
  assert.equal(ler(150, 951), 'seco');
  assert.equal(ler(270, 400), 'chovendo');
  assert.equal(ler(275, null, true), 'chovendo');
  assert.equal(ler(280, null, false), 'seco');
});
