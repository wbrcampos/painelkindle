// Falas do robô de mesa geradas por IA.
// GET /api/robo/fala com X-Robo-Token devolve { fala, cara }.
// Usa o Gemini por padrão ou qualquer API compatível com o formato chat/completions da OpenAI.
import crypto from 'node:crypto';
import { historicoLeituras, ultimaLeitura } from './clima.js';

export const MAX_FALA = 40;
// Nomes iguais aos de MOOD_NOME no firmware do robô.
export const CARAS = ['feliz', 'quente', 'frio', 'chuva', 'sono', 'olhando', 'surpreso', 'piscadela',
  'curioso', 'apaixonado', 'risada', 'bocejo', 'desconfiado', 'tedio'];

const INTERVALO_MIN_MS = 2 * 60_000;   // mínimo entre duas consultas à IA
const LIMITE_DIA = 120;                // consultas à IA por dia
const LEMBRADAS = 8;                   // falas recentes que a IA deve evitar repetir
const PREVISAO_CACHE_MS = 15 * 60_000;
const TZ = process.env.TZ_PAINEL || 'America/Fortaleza';
const DIAS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

const fmtData = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function local(ms) {
  const p = Object.fromEntries(fmtData.formatToParts(ms).map(x => [x.type, x.value]));
  const hora = +p.hour % 24;
  return { dia: `${p.year}-${p.month}-${p.day}`, hora, hhmm: `${String(hora).padStart(2, '0')}:${p.minute}`,
    semana: DIAS[new Date(Date.UTC(+p.year, +p.month - 1, +p.day)).getUTCDay()] };
}
const r1 = n => Math.round(n * 10) / 10;

// ---------- contexto ----------
function resumoDia(leituras) {
  const temps = leituras.map(l => l.temp).filter(Number.isFinite);
  if (!temps.length) return null;
  let chuvaMs = 0;
  for (let i = 1; i < leituras.length; i++) {
    const a = leituras[i - 1];
    if (a.chuva) chuvaMs += Math.min(Date.parse(leituras[i].medido_em) - Date.parse(a.medido_em), 15 * 60_000);
  }
  return { max: r1(Math.max(...temps)), min: r1(Math.min(...temps)), chuva_min: Math.round(chuvaMs / 60_000) };
}

function contextoEstacao(dispositivo, agora) {
  const atual = ultimaLeitura(dispositivo);
  if (!atual || atual.desatualizado || !Number.isFinite(atual.temp)) return null;
  const hoje = local(agora).dia, ontem = local(agora - 86400_000).dia;
  const todas = historicoLeituras(dispositivo, 48);
  const deHoje = [], deOntem = [];
  for (const l of todas) {
    const d = l.medido_em.slice(0, 10);   // gravado no fuso do painel
    if (d === hoje) deHoje.push(l); else if (d === ontem) deOntem.push(l);
  }
  const antes = todas.findLast(l => agora - Date.parse(l.medido_em) >= 30 * 60_000);
  const recente = antes && agora - Date.parse(antes.medido_em) <= 45 * 60_000 && Number.isFinite(antes.temp);
  return {
    temp: r1(atual.temp),
    umid: Number.isFinite(atual.umid) ? Math.round(atual.umid) : null,
    chovendo: atual.chuva,
    hoje: resumoDia(deHoje),
    ontem: resumoDia(deOntem),
    variacao_30min: recente ? {
      temp: r1(atual.temp - antes.temp),
      umid: Number.isFinite(atual.umid) && Number.isFinite(antes.umid) ? Math.round(atual.umid - antes.umid) : null,
    } : null,
  };
}

function contextoPrevisao(c, agora) {
  if (!c) return null;
  const t = local(agora);
  const proximas = (c.horas || []).filter(h => {
    const d = `${h.y}-${String(h.m).padStart(2, '0')}-${String(h.d).padStart(2, '0')}`;
    return d > t.dia || (d === t.dia && h.h >= t.hora);
  }).slice(0, 12);
  const chuva = proximas.find(h => h.prob >= 50 && h.mm >= 0.2);
  const amanha = c.proximos?.[0];
  return {
    agora: c.txt, temp: c.temp, max_hoje: c.max, min_hoje: c.min, chance_chuva_hoje: c.chuva,
    vento_kmh: c.vento, por_do_sol: c.por,
    chuva_prevista: chuva ? { hora: `${chuva.h}h`, chance: chuva.prob, mm: chuva.mm } : null,
    amanha: amanha ? { tempo: amanha.txt, max: amanha.max, min: amanha.min } : null,
  };
}

function inteiro(q, nome, min, max) {
  const v = q.get(nome);
  if (v == null || !/^-?\d{1,5}$/.test(v)) return undefined;
  return Math.min(max, Math.max(min, +v));
}
const sim = (q, nome) => q.get(nome) === '1';

// Estado interno do robô, enviado na URL.
export function estadoRobo(q) {
  const cara = q.get('cara');
  return {
    cara_atual: CARAS.includes(cara) ? cara : undefined,
    energia_pct: inteiro(q, 'energia', 0, 100),
    rabugice_pct: inteiro(q, 'rabugice', 0, 100),
    entediado: sim(q, 'tedio'),
    desconfia_de_chuva: sim(q, 'desconfia'),
    dias_seguidos_de_calor: inteiro(q, 'calor', 0, 100),
    dias_sem_chuva: inteiro(q, 'seco', 0, 100),
  };
}

// ---------- prompt ----------
const SISTEMA = `Você é um robozinho de mesa fofo e bem-humorado que acompanha o clima do quintal de uma casa no Brasil.
Escreva UMA fala espontânea sobre o momento, em português do Brasil informal, como um bichinho de estimação comentaria.
Regras:
- A fala tem no máximo ${MAX_FALA} caracteres, contando espaços. Prefira frases curtas.
- Uma única ideia. Não liste vários números; use no máximo um ou dois.
- Use só os dados recebidos. Não invente medições, previsões ou acontecimentos.
- Combine com a energia e o humor do robô: cansado fica sonolento, rabugento reclama do calor.
- Para o robô, acima de 31°C é calor e abaixo de 25°C é frio.
- Varie o assunto: clima agora, previsão, comparação com ontem, horário, dia da semana ou o próprio humor.
- Não repita o assunto nem as palavras das falas recentes.
- Sem emojis, aspas ou quebras de linha. Use vírgula nos decimais (27,4°C).
- Escolha a cara que combina com a fala.
Responda somente com JSON: {"fala":"...","cara":"..."}`;

// ---------- resposta ----------
const TROCAS = { '…': '...', '–': '-', '—': '-', '‘': "'", '’': "'", '“': '', '”': '', '"': '', '℃': '°C', '\u00a0': ' ' };

// Deixa só o que a fonte do OLED desenha (ASCII e Latin-1).
export function limparFala(texto) {
  if (typeof texto !== 'string') return '';
  let s = texto.normalize('NFC').replace(/[…–—‘’“”"℃\u00a0]/g, c => TROCAS[c]);
  s = s.replace(/\s+/g, ' ').replace(/[^\x20-\x7e\xa1-\xff]/g, '').replace(/\s+/g, ' ').trim();
  return s.replace(/^'+|'+$/g, '').trim();
}

export function lerResposta(conteudo, caras) {
  const m = String(conteudo ?? '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j;
  try { j = JSON.parse(m[0]); } catch { return null; }
  const fala = limparFala(j?.fala);
  if (!fala) return null;
  const cara = typeof j.cara === 'string' ? j.cara.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim() : '';
  return { fala, cara: caras.includes(cara) ? cara : null };
}

async function consultarIa(mensagens, timeoutMs) {
  const r = await fetch(process.env.IA_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.IA_API_KEY}` },
    body: JSON.stringify({ model: process.env.IA_MODELO || 'gemini-3.5-flash-lite', messages: mensagens }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`IA ${r.status} ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  return j?.choices?.[0]?.message?.content;
}

// ---------- serviço ----------
export function criarRobo({ previsao, consultar = consultarIa, agora = Date.now } = {}) {
  let ultimaConsulta = -Infinity, emAndamento = false, diaConta = '', consultasDia = 0;
  let cachePrevisao = null;
  const recentes = [];

  async function obterPrevisao() {
    const t = agora();
    if (cachePrevisao && t < cachePrevisao.ate) return cachePrevisao.c;
    try {
      const c = await Promise.race([
        previsao(),
        new Promise((_, falha) => setTimeout(() => falha(new Error('previsão demorou')), 4000).unref()),
      ]);
      cachePrevisao = { ate: t + PREVISAO_CACHE_MS, c };
      return c;
    } catch (e) {
      console.error('robô: previsão indisponível:', e.message);
      cachePrevisao = { ate: t + 5 * 60_000, c: null };
      return null;
    }
  }

  return async function gerar(q) {
    const t = agora(), quando = local(t);
    if (diaConta !== quando.dia) { diaConta = quando.dia; consultasDia = 0; }
    if (emAndamento || t - ultimaConsulta < INTERVALO_MIN_MS || consultasDia >= LIMITE_DIA) return { status: 429 };
    const estacao = contextoEstacao(process.env.CLIMA_DISPOSITIVO || 'quintal', t);
    if (!estacao) return { status: 503 };

    emAndamento = true;
    ultimaConsulta = t;
    consultasDia++;
    try {
      const robo = estadoRobo(q);
      const caras = CARAS.filter(c => c !== 'chuva' || estacao.chovendo);
      const contexto = {
        momento: `${quando.semana}, ${quando.dia}, ${quando.hhmm}`,
        quintal: estacao,
        previsao_da_cidade: contextoPrevisao(await obterPrevisao(), t),
        robo,
        falas_recentes: recentes,
        caras_disponiveis: caras,
      };
      const mensagens = [
        { role: 'system', content: SISTEMA },
        { role: 'user', content: JSON.stringify(contexto) },
      ];
      const bruto = await consultar(mensagens, 8000);
      let resp = lerResposta(bruto, caras);
      if (!resp || resp.fala.length > MAX_FALA) {
        mensagens.push(
          { role: 'assistant', content: String(bruto ?? '').slice(0, 500) },
          { role: 'user', content: `Reescreva em JSON válido, com a fala em até ${MAX_FALA} caracteres.` },
        );
        resp = lerResposta(await consultar(mensagens, 6000), caras);
      }
      if (!resp || resp.fala.length > MAX_FALA) throw new Error('resposta da IA inválida ou longa demais');
      if (recentes.includes(resp.fala)) throw new Error('IA repetiu uma fala recente');
      recentes.push(resp.fala);
      if (recentes.length > LEMBRADAS) recentes.shift();
      const cara = resp.cara || (caras.includes(robo.cara_atual) ? robo.cara_atual : 'feliz');
      console.log(`robô: ${resp.fala} (${cara})`);
      return { status: 200, corpo: { fala: resp.fala, cara } };
    } catch (e) {
      console.error('robô: IA falhou:', e.message);
      return { status: 502 };
    } finally {
      emAndamento = false;
    }
  };
}

function tokenOk(recebido) {
  const a = Buffer.from(String(recebido ?? ''), 'utf8');
  const b = Buffer.from(process.env.ROBO_TOKEN || '', 'utf8');
  if (!b.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function json(res, status, corpo) {
  const buf = Buffer.from(JSON.stringify(corpo));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}

export const rotaRobo = (req, u) => req.method === 'GET' && u.pathname === '/api/robo/fala';

export async function tratarRobo(req, res, u, gerar) {
  if (!process.env.IA_API_KEY || !process.env.ROBO_TOKEN) return json(res, 503, { ok: false });
  if (!tokenOk(req.headers['x-robo-token'])) return json(res, 401, { ok: false });
  const { status, corpo } = await gerar(u.searchParams);
  json(res, status, corpo || { ok: false });
}
