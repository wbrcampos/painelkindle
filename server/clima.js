// Leituras da estação de clima (NodeMCU + DHT22 + sensor de chuva).
// POST autentica com X-Device-Token; GET usa o PAINEL_TOKEN do restante do painel.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { avisarChuva, RAW_CHUVA } from './aviso-chuva.js';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const LIMITE_CORPO = 1024;
const LIMITE_TAXA = 60;
const JANELA_TAXA_MS = 60_000;
const DESATUALIZADO_MS = 15 * 60_000;
const QUEDA_MS = 30 * 60_000;
const QUEDA_CHUVA = 100;   // água nova derruba o chuva_raw bem mais que o ruído (~60) de uma placa já molhada
const RAW_MOLHADO = 900;   // placa seca fica acima de 950
const TZ = process.env.TZ_PAINEL || 'America/Fortaleza';

let db;

// ISO no fuso do painel, com offset explícito (ex.: 2026-12-25T20:23:54.108-03:00).
export function isoNoFuso(date = new Date(), tz = TZ) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date).map(x => [x.type, x.value]));
  const hora = p.hour === '24' ? '00' : p.hour;
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  const paredeUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +hora, +p.minute, +p.second, date.getMilliseconds());
  const offsetMin = Math.round((paredeUtc - date.getTime()) / 60_000);
  const sinal = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const oh = String(Math.floor(abs / 60)).padStart(2, '0');
  const om = String(abs % 60).padStart(2, '0');
  return `${p.year}-${p.month}-${p.day}T${hora}:${p.minute}:${p.second}.${ms}${sinal}${oh}:${om}`;
}

function migrarHorariosUtc(banco) {
  const rows = banco.prepare(`
    SELECT id, medido_em, recebido_em FROM clima_leituras
    WHERE medido_em LIKE '%Z' OR recebido_em LIKE '%Z'
  `).all();
  if (!rows.length) return;
  const upd = banco.prepare('UPDATE clima_leituras SET medido_em = ?, recebido_em = ? WHERE id = ?');
  for (const row of rows) {
    const medido = row.medido_em.endsWith('Z') ? isoNoFuso(new Date(row.medido_em)) : row.medido_em;
    const recebido = row.recebido_em.endsWith('Z') ? isoNoFuso(new Date(row.recebido_em)) : row.recebido_em;
    upd.run(medido, recebido, row.id);
  }
}

export function caminhoDb() {
  return process.env.CLIMA_DB || path.join(__dir, 'clima.sqlite');
}

export function abrirDb(arquivo = caminhoDb()) {
  if (db) {
    try { db.close(); } catch { /* já fechado */ }
    db = null;
  }
  if (arquivo !== ':memory:') fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  db = new DatabaseSync(arquivo);
  db.exec(`
    CREATE TABLE IF NOT EXISTS clima_leituras (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dispositivo TEXT NOT NULL,
      temp REAL,
      umid REAL,
      chuva INTEGER NOT NULL,
      chuva_raw INTEGER,
      medido_em TEXT NOT NULL,
      recebido_em TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_clima_leituras_disp_medido
      ON clima_leituras (dispositivo, medido_em);
    CREATE TABLE IF NOT EXISTS clima_avisos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dispositivo TEXT NOT NULL,
      enviado_em INTEGER NOT NULL
    );
  `);
  migrarHorariosUtc(db);
  return db;
}

function banco() {
  if (!db) abrirDb();
  return db;
}

function json(res, status, corpo) {
  const buf = Buffer.from(JSON.stringify(corpo));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length });
  res.end(buf);
}

function tokenDispositivoOk(recebido) {
  const esperado = process.env.CLIMA_DEVICE_TOKEN || '';
  if (!esperado) return false;
  const a = Buffer.from(String(recebido ?? ''), 'utf8');
  const b = Buffer.from(esperado, 'utf8');
  if (a.length !== b.length) {
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

const hits = new Map();
function taxaOk(ip) {
  const agora = Date.now();
  const recentes = (hits.get(ip) || []).filter(t => agora - t < JANELA_TAXA_MS);
  if (recentes.length >= LIMITE_TAXA) {
    hits.set(ip, recentes);
    return false;
  }
  recentes.push(agora);
  hits.set(ip, recentes);
  return true;
}

function lerCorpo(req, limite) {
  return new Promise((resolve, reject) => {
    const declarado = Number(req.headers['content-length']);
    if (Number.isFinite(declarado) && declarado > limite) {
      reject(Object.assign(new Error('corpo grande'), { status: 413 }));
      return;
    }
    const partes = [];
    let n = 0;
    req.on('data', parte => {
      n += parte.length;
      if (n > limite) {
        reject(Object.assign(new Error('corpo grande'), { status: 413 }));
        req.destroy();
        return;
      }
      partes.push(parte);
    });
    req.on('end', () => resolve(Buffer.concat(partes)));
    req.on('error', reject);
  });
}

function numeroOuNulo(v, min, max) {
  if (v === null) return { ok: true, valor: null };
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) return { ok: false };
  return { ok: true, valor: v };
}

export function validarLeitura(corpo) {
  if (!corpo || typeof corpo !== 'object' || Array.isArray(corpo)) return null;
  const dispositivo = corpo.dispositivo;
  if (typeof dispositivo !== 'string' || dispositivo.length < 1 || dispositivo.length > 50) return null;
  if (!('temp' in corpo) || !('umid' in corpo)) return null;
  const temp = numeroOuNulo(corpo.temp, -40, 80);
  const umid = numeroOuNulo(corpo.umid, 0, 100);
  if (!temp.ok || !umid.ok) return null;
  if (typeof corpo.chuva !== 'boolean') return null;
  let chuvaRaw = null;
  if ('chuva_raw' in corpo && corpo.chuva_raw !== undefined) {
    if (!Number.isInteger(corpo.chuva_raw) || corpo.chuva_raw < 0 || corpo.chuva_raw > 1023) return null;
    chuvaRaw = corpo.chuva_raw;
  }
  let idade = 0;
  if ('idade_s' in corpo && corpo.idade_s !== undefined) {
    if (!Number.isInteger(corpo.idade_s) || corpo.idade_s < 0) return null;
    idade = corpo.idade_s;
  }
  // Com chuva_raw, o limiar do servidor manda: abaixo de 590 é chuva. Sem o valor, vale o que a estação disse.
  const chuva = chuvaRaw == null ? corpo.chuva : chuvaRaw < RAW_CHUVA;
  return { dispositivo, temp: temp.valor, umid: umid.valor, chuva, chuva_raw: chuvaRaw, idade_s: idade };
}

function chuvaPadrao(row) {
  if (row.chuva_raw == null) return !!row.chuva;
  return row.chuva_raw < RAW_CHUVA;
}

function linhaPublica(row) {
  if (!row) return null;
  return {
    id: row.id,
    dispositivo: row.dispositivo,
    temp: row.temp,
    umid: row.umid,
    chuva: chuvaPadrao(row),
    chuva_raw: row.chuva_raw,
    medido_em: row.medido_em,
    recebido_em: row.recebido_em,
  };
}

async function postLeitura(req, res) {
  const ip = req.socket.remoteAddress || 'desconhecido';
  if (!taxaOk(ip)) { json(res, 429, { ok: false }); return; }
  if (!tokenDispositivoOk(req.headers['x-device-token'])) { json(res, 401, { ok: false }); return; }
  let bruto;
  try { bruto = await lerCorpo(req, LIMITE_CORPO); }
  catch (e) { json(res, e.status || 400, { ok: false }); return; }
  let parsed;
  try { parsed = JSON.parse(bruto.toString('utf8') || 'null'); }
  catch { json(res, 400, { ok: false }); return; }
  const leitura = validarLeitura(parsed);
  if (!leitura) { json(res, 400, { ok: false }); return; }
  const agora = Date.now();
  const recebido = isoNoFuso(new Date(agora));
  const medido = isoNoFuso(new Date(agora - leitura.idade_s * 1000));
  banco().prepare(`
    INSERT INTO clima_leituras (dispositivo, temp, umid, chuva, chuva_raw, medido_em, recebido_em)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(leitura.dispositivo, leitura.temp, leitura.umid, leitura.chuva ? 1 : 0, leitura.chuva_raw, medido, recebido);
  json(res, 201, { ok: true });
  avisarChuva(banco(), leitura);
}

function dispositivoQuery(u) {
  const d = u.searchParams.get('dispositivo');
  if (typeof d !== 'string' || d.length < 1 || d.length > 50) return null;
  return d;
}

export function ultimaLeitura(dispositivo) {
  if (typeof dispositivo !== 'string' || dispositivo.length < 1 || dispositivo.length > 50) return null;
  const row = banco().prepare(`
    SELECT id, dispositivo, temp, umid, chuva, chuva_raw, medido_em, recebido_em
    FROM clima_leituras WHERE dispositivo = ? ORDER BY medido_em DESC, id DESC LIMIT 1
  `).get(dispositivo);
  if (!row) return null;
  const leitura = linhaPublica(row);
  leitura.situacao = situacaoChuva(leitura);
  leitura.chuva = leitura.situacao === 'chovendo';
  leitura.desatualizado = Date.now() - Date.parse(leitura.medido_em) > DESATUALIZADO_MS;
  return leitura;
}

// 'chovendo', 'molhado' ou 'seco'. O sensor mede água na placa, que demora horas para secar:
// só é chuva enquanto houver queda recente do chuva_raw.
export function situacaoChuva(leitura) {
  const raw = leitura.chuva_raw;
  if (raw == null) return leitura.chuva ? 'chovendo' : 'seco';
  if (raw >= RAW_MOLHADO) return 'seco';
  if (raw >= RAW_CHUVA) return 'molhado';
  const antes = banco().prepare(`
    SELECT chuva_raw, medido_em FROM clima_leituras
    WHERE dispositivo = ? AND chuva_raw IS NOT NULL AND (medido_em < ? OR (medido_em = ? AND id < ?))
    ORDER BY medido_em DESC, id DESC LIMIT 1000
  `).all(leitura.dispositivo, leitura.medido_em, leitura.medido_em, leitura.id);
  if (!antes.length) return 'chovendo';
  const desde = Date.parse(leitura.medido_em) - QUEDA_MS;
  const recentes = antes.filter(r => Date.parse(r.medido_em) >= desde);
  // depois de um tempo sem leituras, compara com a última que chegou
  const maior = Math.max(...(recentes.length ? recentes : antes.slice(0, 1)).map(r => r.chuva_raw));
  return maior - raw >= QUEDA_CHUVA ? 'chovendo' : 'molhado';
}

function getAtual(res, u) {
  const dispositivo = dispositivoQuery(u);
  if (!dispositivo) { json(res, 400, { ok: false }); return; }
  const leitura = ultimaLeitura(dispositivo);
  if (!leitura) { json(res, 404, { ok: false }); return; }
  json(res, 200, leitura);
}

export function historicoLeituras(dispositivo, horas) {
  const desde = isoNoFuso(new Date(Date.now() - horas * 3600_000));
  return banco().prepare(`
    SELECT id, dispositivo, temp, umid, chuva, chuva_raw, medido_em, recebido_em
    FROM clima_leituras
    WHERE dispositivo = ? AND medido_em >= ?
    ORDER BY medido_em ASC, id ASC
  `).all(dispositivo, desde).map(l => {
    const leitura = linhaPublica(l);
    leitura.situacao = situacaoChuva(leitura);
    leitura.chuva = leitura.situacao === 'chovendo';
    return leitura;
  });
}

function getHistorico(res, u) {
  const dispositivo = dispositivoQuery(u);
  if (!dispositivo) { json(res, 400, { ok: false }); return; }
  const bruto = u.searchParams.get('horas');
  const horas = bruto == null || bruto === '' ? 24 : Number(bruto);
  if (!Number.isInteger(horas) || horas < 1 || horas > 720) { json(res, 400, { ok: false }); return; }
  json(res, 200, { dispositivo, horas, leituras: historicoLeituras(dispositivo, horas) });
}

// Devolve true se a rota era de clima e já respondeu.
export async function tratarClima(req, res, u) {
  if (u.pathname === '/api/clima/leituras') {
    if (req.method !== 'POST') { json(res, 404, { ok: false }); return true; }
    await postLeitura(req, res);
    return true;
  }
  if (u.pathname === '/api/clima/atual' || u.pathname === '/api/clima/historico') {
    if (req.method !== 'GET') { json(res, 404, { ok: false }); return true; }
    if (u.pathname === '/api/clima/atual') getAtual(res, u);
    else getHistorico(res, u);
    return true;
  }
  return false;
}

export function rotaClimaPublica(req, u) {
  return req.method === 'POST' && u.pathname === '/api/clima/leituras';
}
