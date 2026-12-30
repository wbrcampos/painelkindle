import { test } from 'node:test';
import assert from 'node:assert/strict';
import { avaliar, lerPm2, vezDaVps } from './vps.js';

const proc = (nome, status = 'online', extra = {}) => ({ id: nome, nome, status, reinicios: 0, agendado: false, ...extra });
const coleta = (procs, extra = {}) => ({ em: 1000, procs, disco: 40, memoria: 50, cpu: 10, ligada_s: 60, ...extra });
const seguidas = (...cs) => cs.reduce(avaliar, null);
const nomes = e => e.falhas.map(f => `${f.nome} ${f.texto}`);

test('lê o pm2 mesmo com aviso antes do JSON, sem expor o ambiente', () => {
  process.env.VPS_IGNORAR = 'antigo, outro';
  const json = JSON.stringify([
    { pm_id: 0, name: 'painel', pm2_env: { status: 'online', restart_time: 3, autorestart: true, SENHA: 'segredo' } },
    { pm_id: 1, name: 'antigo', pm2_env: { status: 'stopped' } },
    { pm_id: 2, name: 'pm2-logrotate', pm2_env: { status: 'online', pmx_module: true } },
  ]);
  assert.deepEqual(lerPm2(`>>>> In-memory PM2 is out-of-date\n${json}\n`),
    [{ id: 0, nome: 'painel', status: 'online', reinicios: 3, agendado: false }]);
  delete process.env.VPS_IGNORAR;
  assert.deepEqual(lerPm2('[]\n'), []);
  assert.throws(() => lerPm2('erro'));
});

test('só vira falha na segunda checagem ruim seguida e some quando volta', () => {
  const ruim = coleta([proc('api', 'errored'), proc('site')]), boa = coleta([proc('api'), proc('site')]);
  assert.deepEqual(nomes(seguidas(ruim)), []);
  assert.deepEqual(nomes(seguidas(ruim, boa, ruim)), []);
  const e = seguidas(boa, ruim, { ...ruim, em: 61_000 });
  assert.deepEqual(nomes(e), ['api com erro']);
  assert.equal(e.falhas[0].desde, 1000);
  assert.deepEqual(nomes(avaliar(e, boa)), []);
});

test('processo que cai e volta é falha; um restart manual não', () => {
  const r = n => coleta([proc('api', 'online', { reinicios: n })]);
  assert.deepEqual(nomes(seguidas(r(5), r(6), r(6))), []);
  assert.deepEqual(nomes(seguidas(r(5), r(6), r(9))), ['api reiniciando']);
});

test('tarefa agendada parada não é falha', () => {
  const c = coleta([proc('backup', 'stopped', { agendado: true })]);
  assert.deepEqual(nomes(seguidas(c, c)), []);
});

test('disco cheio e pm2 sem resposta são falhas; os serviços conhecidos continuam na lista', () => {
  const cheio = coleta([proc('api')], { disco: 90 });
  assert.deepEqual(nomes(seguidas(cheio, cheio)), ['Disco em 90%']);
  const e = seguidas(coleta([proc('api')]), coleta(null), coleta(null));
  assert.deepEqual(nomes(e), ['pm2 não responde']);
  assert.deepEqual(e.servicos.map(s => s.nome), ['api']);
});

test('alterna a cada 5 min mesmo com o relógio do Kindle uns segundos fora; com falha fica fixa', () => {
  const ok = seguidas(coleta([proc('api')])), t0 = Date.parse('2026-12-30T10:00:00-03:00');
  for (const desvio of [-20_000, 0, 20_000]) {
    const v = [0, 5, 10, 15].map(m => vezDaVps(ok, t0 + m * 60_000 + desvio));
    assert.deepEqual(v, [v[0], !v[0], v[0], !v[0]]);
    assert.equal(v[0], vezDaVps(ok, t0));
  }
  const ruim = coleta([proc('api', 'stopped')]), falha = seguidas(ruim, ruim);
  assert.ok([0, 5, 10, 15].every(m => vezDaVps(falha, t0 + m * 60_000)));
  assert.equal(vezDaVps(null, t0), false);
});
