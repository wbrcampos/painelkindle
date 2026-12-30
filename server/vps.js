// Estado das VPS e dos sites para o painel: esta VPS é lida aqui; as outras enviam o delas (vps-agente.mjs)
// em POST /api/vps; os sites são abertos daqui, pelo endereço público.
import crypto from 'node:crypto';
import { json, lerCorpo, taxaOk } from './clima.js';
import { CHECAGEM_MS, coletar } from './vps-agente.mjs';

const FALHAS_SEGUIDAS = 2;        // uma checagem ruim pode ser só um restart manual
const SEM_RESPOSTA_MS = 3 * 60_000;
const DISCO_MAX = 90;             // %
const ALTERNA_MS = 5 * 60_000;    // igual a INTERVALO_PAINEL no config.sh do Kindle
const FASE_MS = 30_000;           // o Kindle baixa na virada do minuto: a troca fica longe dela
const LIMITE_CORPO = 32 * 1024;

const TEXTO = { stopped: 'parado', errored: 'com erro', 'waiting restart': 'reiniciando', launching: 'reiniciando' };
function problema(p, antes) {
  if (p.status === 'stopped' && p.agendado) return '';
  if (p.status !== 'online') return TEXTO[p.status] || 'fora do ar';
  // caindo e voltando: o pm2 diz "online", mas o contador sobe a cada checagem
  return antes && !p.agendado && p.reinicios > antes.reinicios ? 'reiniciando' : '';
}

// Junta a coleta com o estado anterior da mesma VPS; `falhas` só tem o que falhou em checagens seguidas.
export function avaliar(anterior, coleta) {
  const lidos = coleta.procs?.map(p => ({ ...p, problema: problema(p, anterior?.servicos.find(a => a.id === p.id && a.nome === p.nome)) }));
  const servicos = lidos || anterior?.servicos || [];
  const problemas = servicos.filter(s => s.problema).map(s => ({ chave: `pm2:${s.id}`, nome: s.nome, texto: s.problema }));
  if (!lidos) problemas.push({ chave: 'pm2', nome: 'pm2', texto: 'não responde' });
  if (coleta.disco >= DISCO_MAX) problemas.push({ chave: 'disco', nome: 'disco', texto: `em ${coleta.disco}%` });
  const suspeitas = problemas.map(p => {
    const antes = anterior?.suspeitas.find(a => a.chave === p.chave);
    return { ...p, vezes: (antes?.vezes || 0) + 1, desde: antes?.desde || coleta.em };
  });
  const { procs, ...medidas } = coleta;
  return { ...medidas, servicos, suspeitas, falhas: suspeitas.filter(s => s.vezes >= FALHAS_SEGUIDAS) };
}

const remotas = () => (process.env.VPS_REMOTAS || '').split(',').map(s => s.trim()).filter(Boolean);
const estados = new Map();   // nome → estado
let inicio = null;           // quando o painel começou a acompanhar

const nomeLocal = () => process.env.VPS_NOME || 'principal';
function registrar(nome, coleta, agora = Date.now()) {
  const procs = coleta.procs && coleta.procs.filter(p => p.nome !== 'vps-agente');   // o agente não é uma aplicação
  estados.set(nome, avaliar(estados.get(nome), { ...coleta, procs, em: agora }));
}

// Uma linha por VPS, na ordem: esta e depois as de VPS_REMOTAS. Vazio enquanto não há o que mostrar.
export function listarVps(agora = Date.now()) {
  if (inicio === null) return [];
  return [nomeLocal(), ...remotas()].map(nome => {
    const e = estados.get(nome), visto = e?.em ?? inicio;
    if (agora - visto > SEM_RESPOSTA_MS) return { nome, em: visto, muda: true, servicos: [], falhas: [{ nome: '', texto: 'sem resposta', desde: visto }] };
    return e ? { nome, ...e } : { nome, em: visto, servicos: [], falhas: [], aguardando: true };
  });
}

// SITES="Loja=https://loja.com.br, https://api.exemplo.com/saude"; sem nome, vale o domínio
export function lerSites(texto = process.env.SITES || '') {
  return texto.split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const [, nome, url] = s.match(/^(?:([^=]*?)\s*=\s*)?(https?:\/\/.*)$/i) || [];
    if (!url || !URL.canParse(url)) return { nome: s.split('=')[0].trim(), url: null };
    return { nome: nome || new URL(url).hostname.replace(/^www\./, ''), url };
  });
}

// Devolve o problema, ou '' se o site responde. 401 e 403 contam como resposta: a página só pede login.
export async function testarSite(url, espera = 15_000) {
  if (!url) return 'endereço inválido';
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'painel-kindle' }, signal: AbortSignal.timeout(espera) });
    r.body?.cancel().catch(() => {});
    return r.status < 400 || r.status === 401 || r.status === 403 ? '' : `erro ${r.status}`;
  } catch (e) { return /CERT|SELF_SIGNED/.test(e.cause?.code || '') ? 'certificado' : 'sem resposta'; }
}

export function avaliarSite(anterior, nome, problema, em) {
  if (!problema) return { nome, em, vezes: 0, falhas: [] };
  const vezes = (anterior?.vezes || 0) + 1, desde = anterior?.vezes ? anterior.desde : em;
  return { nome, em, vezes, desde, falhas: vezes >= FALHAS_SEGUIDAS ? [{ nome: '', texto: problema, desde }] : [] };
}

let sites = [];
export const listarSites = () => sites;
async function verificarSites() {
  sites = await Promise.all(lerSites().map(async ({ nome, url }, i) => avaliarSite(sites[i], nome, await testarSite(url), Date.now())));
}

// Mostrar as VPS agora? Com falha, sempre; sem falha, alterna com os compromissos.
export function vezDaVps(lista, agora = Date.now()) {
  if (!lista.length) return false;
  return lista.some(v => v.falhas.length) || Math.floor((agora - FASE_MS) / ALTERNA_MS) % 2 === 1;
}

export async function monitorarVps() {
  if (process.env.pm_id === undefined && !remotas().length && !lerSites().length) return;   // fora do pm2 e nada configurado
  if (inicio === null) {
    inicio = Date.now();
    console.log('vps: acompanhando', [nomeLocal(), ...remotas()].join(', '));
    if (lerSites().length) console.log('sites: acompanhando', lerSites().map(s => s.nome).join(', '));
    if (remotas().length && !process.env.VPS_TOKEN) console.error('vps: falta VPS_TOKEN; as outras VPS serão recusadas');
  }
  try { await Promise.all([coletar().then(c => registrar(nomeLocal(), c)), verificarSites()]); }
  catch (e) { console.error('vps falhou:', e.message); }
  setTimeout(monitorarVps, CHECAGEM_MS).unref();
}

function tokenOk(recebido) {
  const esperado = process.env.VPS_TOKEN || '';
  const hash = s => crypto.createHash('sha256').update(String(s ?? '')).digest();
  return !!esperado && crypto.timingSafeEqual(hash(recebido), hash(esperado));
}

const pct = v => v === null || (Number.isFinite(v) && v >= 0 && v <= 10_000);
export function validarColeta(c) {
  if (!c || typeof c !== 'object' || typeof c.nome !== 'string') return null;
  if (![c.disco, c.memoria, c.cpu].every(pct)) return null;
  if (c.procs !== null && !(Array.isArray(c.procs) && c.procs.length <= 200)) return null;
  const procOk = p => p && Number.isInteger(p.id) && typeof p.nome === 'string' && typeof p.status === 'string' && Number.isInteger(p.reinicios);
  if (c.procs && !c.procs.every(procOk)) return null;
  return {
    nome: c.nome, disco: c.disco, memoria: c.memoria, cpu: c.cpu,
    procs: c.procs && c.procs.map(p => ({ id: p.id, nome: p.nome.slice(0, 60), status: p.status, reinicios: p.reinicios, agendado: p.agendado === true })),
  };
}

export const rotaVps = (req, u) => req.method === 'POST' && u.pathname === '/api/vps';

export async function tratarVps(req, res) {
  if (!taxaOk(req.socket.remoteAddress || 'desconhecido')) return json(res, 429, { ok: false });
  if (!tokenOk(req.headers['x-vps-token'])) return json(res, 401, { ok: false });
  let c;
  try { c = validarColeta(JSON.parse((await lerCorpo(req, LIMITE_CORPO)).toString('utf8'))); }
  catch (e) { return json(res, e.status || 400, { ok: false }); }
  if (!c) return json(res, 400, { ok: false });
  if (!remotas().includes(c.nome)) return json(res, 403, { ok: false });
  const { nome, ...coleta } = c;
  registrar(nome, coleta);
  json(res, 201, { ok: true });
}
