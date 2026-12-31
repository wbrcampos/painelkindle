import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.CLIMA_DB = ':memory:';
delete process.env.CLIMA_DISPOSITIVO;

const { abrirDb, isoNoFuso } = await import('./clima.js');
const { criarRobo, estadoRobo, lerResposta, limparFala, tratarRobo, CARAS, MAX_FALA } = await import('./robo.js');

let db, relogio, pedidos, respostas, gerar;

function ler(minAtras, temp, umid = 70, raw = 1023) {
  const em = isoNoFuso(new Date(Date.now() - minAtras * 60_000));
  db.prepare('INSERT INTO clima_leituras (dispositivo, temp, umid, chuva, chuva_raw, medido_em, recebido_em) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('quintal', temp, umid, raw < 590 ? 1 : 0, raw, em, em);
}
const resposta = (fala, cara = 'feliz') => JSON.stringify({ fala, cara });
const q = (s = '') => new URLSearchParams(s);
const contexto = (i = 0) => JSON.parse(pedidos[i][1].content);

beforeEach(() => {
  db = abrirDb(':memory:');
  relogio = Date.now();
  pedidos = [];
  respostas = [];
  gerar = criarRobo({
    previsao: async () => ({ txt: 'Nublado', temp: 28, max: 31, min: 24, chuva: 60, vento: 12, por: '17:20', horas: [], proximos: [] }),
    consultar: async m => {
      pedidos.push([...m]);
      const r = respostas.shift();
      if (r instanceof Error) throw r;
      return r;
    },
    agora: () => relogio,
  });
});

test('gera fala e cara com o contexto do quintal e do robô', async () => {
  ler(31, 26, 60);
  ler(0, 28.5, 72);
  respostas.push(resposta('Esquentou um pouco, hein?', 'curioso'));
  const r = await gerar(q('energia=40&tedio=1&cara=quente&calor=3'));
  assert.deepEqual(r, { status: 200, corpo: { fala: 'Esquentou um pouco, hein?', cara: 'curioso' } });
  const c = contexto();
  assert.equal(c.quintal.temp, 28.5);
  assert.deepEqual(c.quintal.variacao_30min, { temp: 2.5, umid: 12 });
  assert.equal(c.previsao_da_cidade.max_hoje, 31);
  assert.equal(c.robo.energia_pct, 40);
  assert.equal(c.robo.entediado, true);
  assert.equal(c.robo.dias_seguidos_de_calor, 3);
  assert.ok(!c.caras_disponiveis.includes('chuva'));
});

test('pede para encurtar fala longa e desiste se continuar longa', async () => {
  ler(0, 27);
  const longa = 'a'.repeat(MAX_FALA + 1);
  respostas.push(resposta(longa), resposta('Dia gostoso!'));
  assert.equal((await gerar(q())).corpo.fala, 'Dia gostoso!');
  assert.equal(pedidos[1].length, 4);

  relogio += 3 * 60_000;
  respostas.push(resposta(longa), resposta(longa));
  assert.equal((await gerar(q())).status, 502);
});

test('limita a frequência e lembra as falas recentes', async () => {
  ler(0, 27);
  respostas.push(resposta('Primeira fala'), resposta('Segunda fala'), resposta('Primeira fala'));
  assert.equal((await gerar(q())).status, 200);
  assert.equal((await gerar(q())).status, 429);
  relogio += 3 * 60_000;
  assert.equal((await gerar(q())).status, 200);
  assert.deepEqual(contexto(1).falas_recentes, ['Primeira fala']);
  relogio += 3 * 60_000;
  assert.equal((await gerar(q())).status, 502);
});

test('sem leitura recente não consulta a IA; falha da IA vira 502', async () => {
  ler(20, 27);
  assert.equal((await gerar(q())).status, 503);
  assert.equal(pedidos.length, 0);
  ler(0, 27);
  respostas.push(new Error('fora do ar'));
  assert.equal((await gerar(q())).status, 502);
});

test('cara desconhecida usa a cara atual do robô', async () => {
  ler(0, 27);
  respostas.push(resposta('Hmm', 'erro'));
  assert.equal((await gerar(q('cara=curioso'))).corpo.cara, 'curioso');
});

test('limpa caracteres que o display não mostra', () => {
  assert.equal(limparFala('“Que calor…” 🥵\n— 32℃'), 'Que calor... - 32°C');
  assert.deepEqual(lerResposta('```json\n{"fala":"Oi","cara":"Tédio"}\n```', CARAS), { fala: 'Oi', cara: 'tedio' });
  assert.equal(lerResposta('sem json', CARAS), null);
});

test('ignora estado inválido do robô', () => {
  const e = estadoRobo(q('energia=500&cara=hack&seco=abc'));
  assert.equal(e.energia_pct, 100);
  assert.equal(e.cara_atual, undefined);
  assert.equal(e.dias_sem_chuva, undefined);
});

let servidor, base;
before(async () => {
  servidor = http.createServer((req, res) =>
    tratarRobo(req, res, new URL(req.url, 'http://x'), async () => ({ status: 200, corpo: { fala: 'Oi', cara: 'feliz' } })));
  await new Promise(ok => servidor.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${servidor.address().port}/api/robo/fala`;
});
after(() => servidor.close());

test('a rota exige chave da IA e token do robô', async () => {
  delete process.env.IA_API_KEY;
  delete process.env.ROBO_TOKEN;
  assert.equal((await fetch(base)).status, 503);
  process.env.IA_API_KEY = 'chave-falsa';
  process.env.ROBO_TOKEN = 'robo-falso';
  assert.equal((await fetch(base)).status, 401);
  assert.equal((await fetch(base, { headers: { 'X-Robo-Token': 'errado' } })).status, 401);
  const r = await fetch(base, { headers: { 'X-Robo-Token': 'robo-falso' } });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { fala: 'Oi', cara: 'feliz' });
});
