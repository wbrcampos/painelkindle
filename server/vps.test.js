import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.CLIMA_DB = ':memory:';
process.env.VPS_TOKEN = 'token-vps';
process.env.VPS_NOME = 'casa';
process.env.VPS_REMOTAS = 'site, banco';
const { lerPm2 } = await import('./vps-agente.mjs');
const { avaliar, avaliarSite, lerSites, listarSites, listarVps, monitorarVps, testarSite, tratarVps, vezDaVps } = await import('./vps.js');

let n = 0;
const ids = {};
const proc = (nome, status = 'online', extra = {}) => ({ id: ids[nome] ??= n++, nome, status, reinicios: 0, agendado: false, ...extra });
const coleta = (procs, extra = {}) => ({ em: 1000, procs, disco: 40, memoria: 50, cpu: 10, ...extra });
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
  assert.deepEqual(nomes(seguidas(cheio, cheio)), ['disco em 90%']);
  const e = seguidas(coleta([proc('api')]), coleta(null), coleta(null));
  assert.deepEqual(nomes(e), ['pm2 não responde']);
  assert.deepEqual(e.servicos.map(s => s.nome), ['api']);
});

test('alterna a cada 5 min mesmo com o relógio do Kindle uns segundos fora; com falha fica fixa', () => {
  const ok = [seguidas(coleta([proc('api')]))], t0 = Date.parse('2026-12-30T10:00:00-03:00');
  for (const desvio of [-20_000, 0, 20_000]) {
    const v = [0, 5, 10, 15].map(m => vezDaVps(ok, t0 + m * 60_000 + desvio));
    assert.deepEqual(v, [v[0], !v[0], v[0], !v[0]]);
    assert.equal(v[0], vezDaVps(ok, t0));
  }
  const ruim = coleta([proc('api', 'stopped')]), falha = [...ok, seguidas(ruim, ruim)];
  assert.ok([0, 5, 10, 15].every(m => vezDaVps(falha, t0 + m * 60_000)));
  assert.equal(vezDaVps([], t0), false);
});

let servidor, base, alvo, sites;
before(async () => {
  servidor = http.createServer(tratarVps);
  await new Promise(ok => servidor.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${servidor.address().port}/api/vps`;
});
before(async () => {
  alvo = http.createServer((req, res) => {
    if (req.url === '/lento') return;
    if (req.url === '/redir') return res.writeHead(302, { Location: '/ok' }).end();
    res.writeHead(+req.url.slice(1) || 200).end('oi');
  });
  await new Promise(ok => alvo.listen(0, '127.0.0.1', ok));
  sites = `http://127.0.0.1:${alvo.address().port}`;
});
after(() => { servidor.close(); alvo.closeAllConnections(); alvo.close(); });

test('lê a lista de sites com e sem nome', () => {
  assert.deepEqual(lerSites('Loja=https://loja.com.br/?a=1, https://www.api.com/saude ,Torto=loja.com'), [
    { nome: 'Loja', url: 'https://loja.com.br/?a=1' }, { nome: 'api.com', url: 'https://www.api.com/saude' }, { nome: 'Torto', url: null }]);
  assert.deepEqual(lerSites(''), []);
});

test('site no ar, com login, com erro, travado e fora do ar', async () => {
  assert.equal(await testarSite(`${sites}/ok`), '');
  assert.equal(await testarSite(`${sites}/redir`), '');
  assert.equal(await testarSite(`${sites}/401`), '');
  assert.equal(await testarSite(`${sites}/404`), 'erro 404');
  assert.equal(await testarSite(`${sites}/502`), 'erro 502');
  assert.equal(await testarSite(`${sites}/lento`, 100), 'sem resposta');
  assert.equal(await testarSite('http://127.0.0.1:1/'), 'sem resposta');
  assert.equal(await testarSite(null), 'endereço inválido');
});

test('site só vira falha na segunda checagem ruim seguida', () => {
  const a = avaliarSite(undefined, 'x', 'erro 502', 1), b = avaliarSite(a, 'x', 'erro 502', 2);
  assert.deepEqual([a.falhas.length, b.falhas], [0, [{ nome: '', texto: 'erro 502', desde: 1 }]]);
  assert.equal(avaliarSite(avaliarSite(b, 'x', '', 3), 'x', 'erro 502', 4).falhas.length, 0);
});

const enviar = async (corpo, token = 'token-vps') =>
  (await fetch(base, { method: 'POST', headers: { 'X-Vps-Token': token }, body: JSON.stringify(corpo) })).status;

test('recebe só de VPS conhecida, com token e corpo válidos', async () => {
  const c = { nome: 'site', ...coleta([proc('api')]) };
  assert.equal(await enviar(c), 201);
  assert.equal(await enviar(c, 'errado'), 401);
  assert.equal(await enviar({ ...c, nome: 'intrusa' }), 403);
  assert.equal(await enviar({ ...c, disco: 'cheio' }), 400);
  assert.equal(await enviar({ ...c, procs: [{ nome: 'x' }] }), 400);
  assert.equal(await enviar({ ...c, lixo: 'x'.repeat(40_000) }), 413);
});

test('VPS que para de enviar, ou nunca enviou, vira falha depois de 3 min', async () => {
  assert.deepEqual(listarVps(), []);
  process.env.SITES = `Vivo=${sites}/ok, Quebrado=${sites}/500`;
  await monitorarVps();
  assert.deepEqual(listarSites().map(s => [s.nome, s.vezes, s.falhas.length]), [['Vivo', 0, 0], ['Quebrado', 1, 0]]);
  await enviar({ nome: 'site', ...coleta([proc('api'), proc('vps-agente')]) });
  assert.deepEqual(listarVps().find(v => v.nome === 'site').servicos.map(s => s.nome), ['api']);
  const agora = Date.now(), ver = min => listarVps(agora + min * 60_000).map(v => [v.nome, v.falhas.map(f => f.texto).join()]);
  assert.deepEqual(ver(2), [['casa', ''], ['site', ''], ['banco', '']]);
  assert.deepEqual(ver(4), [['casa', 'sem resposta'], ['site', 'sem resposta'], ['banco', 'sem resposta']]);
});
