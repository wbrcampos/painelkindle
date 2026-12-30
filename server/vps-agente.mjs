// Lê o estado desta VPS (processos do pm2, disco, memória e CPU) e envia ao painel a cada minuto.
// Nas outras VPS basta este arquivo: não tem dependências e pede Node 18.15 ou mais novo.
//   PAINEL_URL=http://VPS-DO-PAINEL:8090 VPS_TOKEN=... VPS_NOME=site pm2 start vps-agente.mjs --name vps-agente
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CHECAGEM_MS = 60_000;

// `pm2 jlist` pode imprimir avisos antes do JSON e inclui as variáveis de ambiente: só saem daqui os campos usados
export function lerPm2(saida) {
  const linha = saida.split('\n').find(l => /^\[(\{|\])/.test(l.trim()));
  if (!linha) throw new Error('resposta inesperada do pm2');
  const ignorar = new Set((process.env.VPS_IGNORAR || '').split(',').map(s => s.trim()).filter(Boolean));
  return JSON.parse(linha)
    .filter(p => !p.pm2_env?.pmx_module && !ignorar.has(p.name))
    .map(p => ({
      id: p.pm_id, nome: String(p.name).slice(0, 60), status: String(p.pm2_env?.status), reinicios: p.pm2_env?.restart_time || 0,
      agendado: p.pm2_env?.autorestart === false || !!p.pm2_env?.cron_restart,
    }));
}

function listarPm2() {
  // o pm2 costuma estar ao lado do node (nvm), fora do PATH padrão
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}` };
  return new Promise((ok, falha) => {
    execFile('pm2', ['jlist'], { env, timeout: 20_000, maxBuffer: 32 << 20 }, (e, saida) => {
      if (e?.code === 'ENOENT' && process.env.pm_id === undefined) return ok([]);   // VPS sem pm2
      if (e) return falha(new Error(`pm2 jlist: ${e.code ?? e.signal}`));   // e.message traria a saída inteira
      try { ok(lerPm2(saida)); } catch { falha(new Error('pm2 jlist: resposta inesperada')); }
    });
  });
}

// procs = null: o pm2 não respondeu
export async function coletar() {
  const [procs, d] = await Promise.all([
    listarPm2().catch(e => (console.error('vps falhou:', e.message), null)),
    fs.statfs('/').catch(() => null),
  ]);
  const usado = d && d.blocks - d.bfree;
  return {
    procs,
    disco: d && Math.ceil(usado / (usado + d.bavail) * 100),   // mesma conta do `df`
    memoria: Math.round((1 - os.freemem() / os.totalmem()) * 100),
    cpu: Math.round(os.loadavg()[1] / os.cpus().length * 100),
  };
}

let ultimo = '';
async function enviar(url, token, nome) {
  let situacao = `enviando como "${nome}"`;
  try {
    const r = await fetch(new URL('/api/vps', url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vps-Token': token },
      body: JSON.stringify({ nome, ...await coletar() }),
      signal: AbortSignal.timeout(20_000),
    });
    if (r.status === 401) situacao = 'recusado: VPS_TOKEN diferente do painel';
    else if (r.status === 403) situacao = `recusado: "${nome}" não está em VPS_REMOTAS no painel`;
    else if (!r.ok) situacao = `recusado: HTTP ${r.status}`;
  } catch (e) { situacao = `sem conexão com o painel: ${e.cause?.code || e.message}`; }
  if (situacao !== ultimo) console.log(new Date().toISOString(), situacao);
  ultimo = situacao;
  setTimeout(enviar, CHECAGEM_MS, url, token, nome);
}

const entradas = [process.argv[1], process.env.pm_exec_path].filter(Boolean).map(p => path.resolve(p));
if (entradas.includes(fileURLToPath(import.meta.url))) {
  const { PAINEL_URL, VPS_TOKEN, VPS_NOME = os.hostname() } = process.env;
  if (!PAINEL_URL || !VPS_TOKEN) { console.error('defina PAINEL_URL e VPS_TOKEN'); process.exit(1); }
  enviar(PAINEL_URL, VPS_TOKEN, VPS_NOME);
}
