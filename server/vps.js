// Estado da VPS para o painel: processos do pm2, disco, memória e CPU.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const CHECAGEM_MS = 60_000;
const FALHAS_SEGUIDAS = 2;        // uma checagem ruim pode ser só um restart manual
const DISCO_MAX = 90;             // %
const ALTERNA_MS = 5 * 60_000;    // igual a INTERVALO_PAINEL no config.sh do Kindle
const FASE_MS = 30_000;           // o Kindle baixa na virada do minuto: a troca fica longe dela

// `pm2 jlist` pode imprimir avisos antes do JSON e inclui as variáveis de ambiente: só saem daqui os campos usados
export function lerPm2(saida) {
  const linha = saida.split('\n').find(l => /^\[(\{|\])/.test(l.trim()));
  if (!linha) throw new Error('resposta inesperada do pm2');
  const ignorar = new Set((process.env.VPS_IGNORAR || '').split(',').map(s => s.trim()).filter(Boolean));
  return JSON.parse(linha)
    .filter(p => !p.pm2_env?.pmx_module && !ignorar.has(p.name))
    .map(p => ({
      id: p.pm_id, nome: String(p.name), status: p.pm2_env?.status, reinicios: p.pm2_env?.restart_time || 0,
      agendado: p.pm2_env?.autorestart === false || !!p.pm2_env?.cron_restart,
    }));
}

function listarPm2() {
  // o pm2 costuma estar ao lado do node (nvm), fora do PATH padrão
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}` };
  return new Promise((ok, falha) => {
    execFile('pm2', ['jlist'], { env, timeout: 20_000, maxBuffer: 32 << 20 }, (e, saida) => {
      if (e) return falha(new Error(`pm2 jlist: ${e.code ?? e.signal}`));   // e.message traria a saída inteira
      try { ok(lerPm2(saida)); } catch { falha(new Error('pm2 jlist: resposta inesperada')); }
    });
  });
}

async function coletar() {
  const [procs, d] = await Promise.all([
    listarPm2().catch(e => (console.error('vps falhou:', e.message), null)),
    fs.statfs('/').catch(() => null),
  ]);
  const usado = d && d.blocks - d.bfree;
  return {
    em: Date.now(), procs,
    disco: d && Math.ceil(usado / (usado + d.bavail) * 100),   // mesma conta do `df`
    memoria: Math.round((1 - os.freemem() / os.totalmem()) * 100),
    cpu: Math.round(os.loadavg()[1] / os.cpus().length * 100),
    ligada_s: os.uptime(),
  };
}

const TEXTO = { stopped: 'parado', errored: 'com erro', 'waiting restart': 'reiniciando', launching: 'reiniciando' };
function situacao(p, antes) {
  if (p.status === 'stopped' && p.agendado) return { ok: true, texto: 'agendado' };
  if (p.status !== 'online') return { ok: false, texto: TEXTO[p.status] || 'fora do ar' };
  // caindo e voltando: o pm2 diz "online", mas o contador sobe a cada checagem
  if (antes && !p.agendado && p.reinicios > antes.reinicios) return { ok: false, texto: 'reiniciando' };
  return { ok: true, texto: 'no ar' };
}

// Junta a coleta com o estado anterior; `falhas` só tem o que falhou em checagens seguidas.
export function avaliar(anterior, coleta) {
  const lidos = coleta.procs?.map(p => ({ ...p, ...situacao(p, anterior?.servicos.find(a => a.id === p.id && a.nome === p.nome)) }));
  const servicos = lidos || anterior?.servicos || [];
  const problemas = servicos.filter(s => !s.ok).map(s => ({ chave: `pm2:${s.id}`, nome: s.nome, texto: s.texto }));
  if (!lidos) problemas.push({ chave: 'pm2', nome: 'pm2', texto: 'não responde' });
  if (coleta.disco >= DISCO_MAX) problemas.push({ chave: 'disco', nome: 'Disco', texto: `em ${coleta.disco}%` });
  const suspeitas = problemas.map(p => {
    const antes = anterior?.suspeitas.find(a => a.chave === p.chave);
    return { ...p, vezes: (antes?.vezes || 0) + 1, desde: antes?.desde || coleta.em };
  });
  const { procs, ...medidas } = coleta;
  return { ...medidas, servicos, suspeitas, falhas: suspeitas.filter(s => s.vezes >= FALHAS_SEGUIDAS) };
}

// Mostrar a VPS agora? Com falha, sempre; sem falha, alterna com os compromissos.
export function vezDaVps(estado, agora = Date.now()) {
  if (!estado) return false;
  return estado.falhas.length > 0 || Math.floor((agora - FASE_MS) / ALTERNA_MS) % 2 === 1;
}

let atual = null;
export const estadoVps = () => atual;

export async function monitorarVps() {
  if (process.env.pm_id === undefined) return;   // só quando o próprio painel roda no pm2
  const primeira = !atual;
  try {
    atual = avaliar(atual, await coletar());
    if (primeira) console.log('vps: acompanhando', atual.servicos.length, 'processos do pm2');
  }
  catch (e) { console.error('vps falhou:', e.message); }
  setTimeout(monitorarVps, CHECAGEM_MS).unref();
}
