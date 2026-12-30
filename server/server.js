// Painel do Kindle — gera um PNG em tons de cinza com data, clima e agenda.
// O relógio NÃO é desenhado aqui: o Kindle escreve a hora por cima a cada minuto
// (área reservada em CLOCK_BOX, que o script do Kindle também usa).
import http from 'node:http';
import dns from 'node:dns';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import satori from 'satori';
import { html } from 'satori-html';
import { Resvg } from '@resvg/resvg-js';
import sharp from 'sharp';
import ical from 'node-ical';
import { abrirDb, rotaClimaPublica, tratarClima, ultimaLeitura } from './clima.js';
import { criarRobo, rotaRobo, tratarRobo } from './robo.js';
import { listarSites, listarVps, monitorarVps, rotaVps, tratarVps, vezDaVps } from './vps.js';

// Muitos VPS não têm rota IPv6: força IPv4 primeiro, senão o fetch trava ("fetch failed"/timeout)
dns.setDefaultResultOrder('ipv4first');
if (net.setDefaultAutoSelectFamily) net.setDefaultAutoSelectFamily(true);

const __dir = path.dirname(fileURLToPath(import.meta.url));
const CFG = {
  port: +(process.env.PORT || 8090),
  token: process.env.PAINEL_TOKEN || '',          // opcional: exige ?t=TOKEN
  lat: +(process.env.LAT || -7.1195),             // João Pessoa
  lon: +(process.env.LON || -34.845),
  cidade: process.env.CIDADE || 'João Pessoa · PB',
  tz: process.env.TZ_PAINEL || 'America/Fortaleza',
  icsUrls: (process.env.CAL_ICS_URL || '').split(',').map(s => s.trim()).filter(Boolean),
  width: 1072, height: 1448,                       // Kindle Paperwhite 4 (300 ppi)
};
export const CLOCK_BOX = { top: 100, left: 64, width: 944, height: 400 };
// layout 'lista': topo com uma linha só e hora menor → tudo abaixo da hora sobe SOBE px
const SOBE = 86;    // 30px a menos que antes: folga entre a hora e a data
const desloc = layout => (layout === 'lista' ? SOBE : 0);

const font = (pkg, f) => fs.readFileSync(path.join(__dir, 'node_modules/@fontsource', pkg, 'files', f));
const FONTS = [
  { name: 'Literata', weight: 400, data: font('literata', 'literata-latin-400-normal.woff') },
  { name: 'Literata', weight: 600, data: font('literata', 'literata-latin-600-normal.woff') },
  { name: 'Literata', weight: 700, data: font('literata', 'literata-latin-700-normal.woff') },
  { name: 'Inter', weight: 400, data: font('inter', 'inter-latin-400-normal.woff') },
  { name: 'Inter', weight: 500, data: font('inter', 'inter-latin-500-normal.woff') },
  { name: 'Inter', weight: 600, data: font('inter', 'inter-latin-600-normal.woff') },
  { name: 'Inter', weight: 700, data: font('inter', 'inter-latin-700-normal.woff') },
];

// ---------- datas no fuso local ----------
function agora() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: CFG.tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, hh: p.hour.replace('24', '00'), mm: p.minute };
}
const DIAS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
const DIAS3 = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const dow = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();
const diasNoMes = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const chave = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
function dataLocal(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: CFG.tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(date).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day };
}

// ---------- clima (Open-Meteo, sem chave) ----------
function tipoTempo(code) {
  if (code === 0 || code === 1) return { icone: 'sol', txt: code ? 'Predomínio de sol' : 'Céu limpo' };
  if (code === 2) return { icone: 'parcial', txt: 'Parcialmente nublado' };
  if (code === 3) return { icone: 'nuvem', txt: 'Nublado' };
  if (code === 45 || code === 48) return { icone: 'nuvem', txt: 'Neblina' };
  if (code >= 51 && code <= 57) return { icone: 'chuva', txt: 'Garoa' };
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return { icone: 'chuva', txt: code >= 80 ? 'Pancadas de chuva' : 'Chuva' };
  if (code >= 95) return { icone: 'raio', txt: 'Trovoadas' };
  return { icone: 'nuvem', txt: 'Instável' };
}
function climaFalso() {            // MOCK_CLIMA=1: dados de exemplo para testar o layout
  const base = Date.now(), horas = [];
  for (let i = 0; i < 48; i++) {
    const t = new Date(base + i * 3600e3), l = dataLocal(t), h = +new Intl.DateTimeFormat('en-GB', { timeZone: CFG.tz, hour: '2-digit', hour12: false }).format(t) % 24;
    const prob = [5, 5, 10, 10, 20, 30, 60, 80, 70, 40, 20, 10][i % 12], mm = prob >= 60 ? (prob >= 80 ? 4.2 : 1.1) : 0;
    horas.push({ ...l, h, temp: 24 + Math.round(4 * Math.sin((h - 9) / 24 * 2 * Math.PI)), prob, mm, vento: 12 + (i % 5), ...tipoTempo(mm ? 61 : 2) });
  }
  return { temp: 28, umid: 72, vento: 18, icone: 'parcial', txt: 'Parcialmente nublado', max: 31, min: 24, chuva: 80,
    nascer: '05:06', por: '17:24', horas,
    proximos: [['Ter', 'sol', 32, 24], ['Qua', 'chuva', 29, 23], ['Qui', 'nuvem', 30, 24], ['Sex', 'sol', 31, 25]].map(([nome, icone, max, min]) => ({ nome, icone, max, min })) };
}
async function clima() {
  if (process.env.MOCK_CLIMA) return climaFalso();
  const u = new URL('https://api.open-meteo.com/v1/forecast');
  u.search = new URLSearchParams({
    latitude: CFG.lat, longitude: CFG.lon, timezone: CFG.tz, forecast_days: '5',
    current: 'temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m',
    hourly: 'temperature_2m,precipitation_probability,precipitation,weather_code,wind_speed_10m',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset',
  });
  const r = await fetch(u, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('open-meteo ' + r.status);
  const j = await r.json();
  const dias = j.daily.time.map((t, i) => {
    const [y, m, d] = t.split('-').map(Number);
    return { nome: DIAS3[dow(y, m, d)], max: Math.round(j.daily.temperature_2m_max[i]), min: Math.round(j.daily.temperature_2m_min[i]),
      chuva: j.daily.precipitation_probability_max[i], ...tipoTempo(j.daily.weather_code[i]) };
  });
  const h = j.hourly;
  const horas = h.time.map((t, i) => {           // "2026-12-14T15:00" já no fuso local
    const [dt, hm] = t.split('T'); const [y, m, d] = dt.split('-').map(Number);
    return { y, m, d, h: +hm.slice(0, 2), temp: Math.round(h.temperature_2m[i]), prob: h.precipitation_probability[i] ?? 0,
      mm: h.precipitation[i] ?? 0, vento: Math.round(h.wind_speed_10m[i]), ...tipoTempo(h.weather_code[i]) };
  });
  const hoje = agora(), hk = chave(hoje.y, hoje.m, hoje.d);
  return {
    temp: Math.round(j.current.temperature_2m), umid: j.current.relative_humidity_2m,
    vento: Math.round(j.current.wind_speed_10m), ...tipoTempo(j.current.weather_code),
    max: dias[0].max, min: dias[0].min, chuva: dias[0].chuva, proximos: dias.slice(1, 5),
    nascer: j.daily.sunrise[0].slice(11, 16), por: j.daily.sunset[0].slice(11, 16),
    horas: horas.filter(x => chave(x.y, x.m, x.d) > hk || (chave(x.y, x.m, x.d) === hk && x.h >= +hoje.hh)),
  };
}

// ---------- agenda (links .ics secretos do Google Agenda + eventos.json opcional) ----------
// Cada evento: { y, m, d, ts (início), fimTs, diaTodo, hora, titulo, local, recorrente, contagem }
async function agenda(hoje) {
  const eventos = [];
  const inicio = new Date(Date.UTC(hoje.y, hoje.m - 1, hoje.d) - 3 * 3600e3);
  const fim = new Date(inicio.getTime() + 45 * 86400e3);
  const fmtHora = d => new Intl.DateTimeFormat('pt-BR', { timeZone: CFG.tz, hour: '2-digit', minute: '2-digit' }).format(d);
  for (const url of CFG.icsUrls) {
    try {
      const data = await ical.async.fromURL(url);
      for (const ev of Object.values(data)) {
        if (ev.type !== 'VEVENT') continue;
        const dur = ev.end ? ev.end - ev.start : 0;
        const ocorr = ev.rrule ? ev.rrule.between(inicio, fim, true) : [ev.start];
        for (const s of ocorr) {
          if (s < inicio || s > fim) continue;
          const diaTodo = ev.datetype === 'date';
          const l = diaTodo ? { y: s.getUTCFullYear(), m: s.getUTCMonth() + 1, d: s.getUTCDate() } : dataLocal(s);
          eventos.push({ ...l, ts: +s, fimTs: +s + dur, diaTodo, hora: diaTodo ? '' : fmtHora(s),
            titulo: semEmoji(ev.summary || 'Evento') || 'Evento', local: ev.location ? semEmoji(ev.location) : '',
            recorrente: !!ev.rrule });
        }
      }
    } catch (e) { console.error('ics falhou:', e.message); }
  }
  // eventos.json: [{"data":"2026-12-19","titulo":"Prova 7,5 km","detalhe":"Solon de Lucena","contagem":true}]
  const extra = path.join(__dir, 'eventos.json');
  if (fs.existsSync(extra)) {
    for (const e of JSON.parse(fs.readFileSync(extra, 'utf8'))) {
      const [y, m, d] = e.data.split('-').map(Number);
      const ts = Date.UTC(y, m - 1, d, 3);
      eventos.push({ y, m, d, ts, fimTs: ts + 86400e3, diaTodo: true, hora: '', titulo: e.titulo, local: e.detalhe || '',
        recorrente: false, contagem: !!e.contagem });
    }
  }
  const agoraMs = Date.now(), hojeK = chave(hoje.y, hoje.m, hoje.d);
  // some o que já acabou hoje; dia todo fica até o fim do dia
  const vistos = new Set();
  return eventos
    .filter(e => chave(e.y, e.m, e.d) >= hojeK && (e.diaTodo || e.fimTs > agoraMs || e.ts > agoraMs))
    .sort((a, b) => chave(a.y, a.m, a.d).localeCompare(chave(b.y, b.m, b.d)) || (a.diaTodo ? -1 : b.diaTodo ? 1 : a.ts - b.ts))
    .filter(e => { const k = chave(e.y, e.m, e.d) + e.hora + e.titulo; if (vistos.has(k)) return false; vistos.add(k); return true; });
}

// ---------- ícones (traço preto) ----------
const ICONES = {
  sol: '<circle cx="24" cy="24" r="9"/><path d="M24 5v5M24 38v5M5 24h5M38 24h5M11 11l3 3M34 34l3 3M37 11l-3 3M14 34l-3 3"/>',
  parcial: '<circle cx="18" cy="17" r="7"/><path d="M18 4v3M7 8l2 2M4 17h3M29 8l-2 2"/><path d="M15 38h22a7 7 0 0 0 0-14 10 10 0 0 0-19 3 6 6 0 0 0-3 11z" fill="#fff"/>',
  nuvem: '<path d="M11 34h26a8 8 0 0 0 0-16 11 11 0 0 0-21 3 7 7 0 0 0-5 13z"/>',
  chuva: '<path d="M13 32h24a7 7 0 0 0 0-14 10 10 0 0 0-19 3 6 6 0 0 0-5 11z"/><path d="M18 37l-2 5M26 37l-2 5M34 37l-2 5"/>',
  raio: '<path d="M13 30h24a7 7 0 0 0 0-14 10 10 0 0 0-19 3 6 6 0 0 0-5 11z"/><path d="M26 32l-5 7h6l-4 7"/>',
};
const icone = (k, s) => `<svg width="${s}" height="${s}" viewBox="0 0 48 48" fill="none" stroke="#000" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">${ICONES[k]}</svg>`;
const semEmoji = s => String(s).replace(/[\p{Extended_Pictographic}\u200D\uFE0F\u20E3\u{1F1E6}-\u{1F1FF}]/gu, '').replace(/\s+/g, ' ').trim();
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- textos auxiliares ----------
const TREINO_DIAS = (process.env.TREINO_DIAS ?? '2,4,6').split(',').filter(Boolean).map(Number); // 0=dom … 6=sáb
const TREINO_HORA = +(process.env.TREINO_HORA ?? 5);
const POR_PAGINA = 4;
const LAYOUT = process.env.LAYOUT_AGENDA || 'calendario';   // 'calendario' ou 'lista' (só os eventos, sem o mês)
const CLIMA_DISPOSITIVO = process.env.CLIMA_DISPOSITIVO || 'quintal';

function leituraEstacao() {
  try { return ultimaLeitura(CLIMA_DISPOSITIVO); }
  catch (e) { console.error('estação falhou:', e.message); return null; }
}
function numPainel(n) {
  if (n == null || !Number.isFinite(n)) return '–';
  const x = Math.round(n * 10) / 10;
  return Number.isInteger(x) ? String(x) : x.toFixed(1).replace('.', ',');
}
function textoEstacao(est) {
  if (!est) return '';
  const nome = est.dispositivo.charAt(0).toUpperCase() + est.dispositivo.slice(1);
  const chuva = est.chuva ? 'chovendo' : 'seco';
  if (!est.desatualizado) return `${nome} · ${chuva}`;
  const min = Math.max(1, Math.round((Date.now() - Date.parse(est.medido_em)) / 60000));
  return `${nome} · há ${min} min`;
}

function rotuloDia(e, hoje) {
  const diff = Math.round((Date.UTC(e.y, e.m - 1, e.d) - Date.UTC(hoje.y, hoje.m - 1, hoje.d)) / 86400e3);
  if (diff === 0) return 'Hoje';
  if (diff === 1) return 'Amanhã';
  return `${DIAS3[dow(e.y, e.m, e.d)]} ${e.d}${e.m !== hoje.m ? '/' + String(e.m).padStart(2, '0') : ''}`;
}
function emQuanto(ms) {
  const min = Math.round(ms / 60e3);
  if (min < 60) return `em ${min} min`;
  const h = Math.floor(min / 60), r = min % 60;
  return h < 24 ? `em ${h}h${r ? String(r).padStart(2, '0') : ''}` : '';
}
function proximoCompromisso(evs, hoje) {
  const e = evs.find(x => !x.diaTodo && x.ts > Date.now());
  if (!e) return '';
  const quando = emQuanto(e.ts - Date.now()) || `${rotuloDia(e, hoje).toLowerCase()} ${e.hora}`;
  return { titulo: e.titulo, quando, hora: e.hora };
}
function avisoChuva(horas) {
  const prox = horas.slice(0, 12);
  if (!prox.length) return '';
  const forte = prox.find(x => x.mm >= 4 || (x.prob >= 70 && x.mm >= 2));
  if (forte) return `Chuva forte às ${forte.h}h`;
  const prov = prox.find(x => x.prob >= 60 && x.mm >= 0.3);
  if (prov) return `Chuva provável às ${prov.h}h`;
  const max = Math.max(...prox.map(x => x.prob));
  return max < 30 ? 'Sem chuva prevista' : 'Chance baixa de chuva';
}
function treino(c, hoje) {
  if (!c || !TREINO_DIAS.length) return '';
  const h = +hoje.hh, hojeDow = dow(hoje.y, hoje.m, hoje.d);
  let alvo = null, quando = '';
  if (TREINO_DIAS.includes(hojeDow) && h < TREINO_HORA) { alvo = hoje; quando = 'hoje'; }
  else if (h >= 12 && TREINO_DIAS.includes((hojeDow + 1) % 7)) {
    const t = new Date(Date.UTC(hoje.y, hoje.m - 1, hoje.d + 1)); alvo = { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }; quando = 'amanhã';
  }
  if (!alvo) return '';
  const x = c.horas.find(k => k.y === alvo.y && k.m === alvo.m && k.d === alvo.d && k.h === TREINO_HORA);
  return x ? `Treino ${quando} ${TREINO_HORA}h: ${x.temp}° · chuva ${x.prob}% · vento ${x.vento} km/h` : '';
}
function contagens(evs, hoje) {
  return evs.filter(e => e.contagem).slice(0, 1).map(e => {
    const dias = Math.round((Date.UTC(e.y, e.m - 1, e.d) - Date.UTC(hoje.y, hoje.m - 1, hoje.d)) / 86400e3);
    return dias === 0 ? `${e.titulo} é hoje!` : `${e.titulo} em ${dias} dia${dias > 1 ? 's' : ''}`;
  })[0] || '';
}

// ---------- layout (posições fixas: as zonas de toque do Kindle dependem delas) ----------
// y:   0–100 cabeçalho | 104–184 faixa de info | 200–500 relógio (desenhado pelo Kindle)
//      504–588 data + botão LUZ | 625–945 clima | 985–1392 calendário + agenda / hora a hora
export const ZONAS = {
  luz: [760, 1072, 430, 690],      // generosa: o toque costuma vir um pouco abaixo do desenho
  clima: [0, 1072, 691, 965],
  agenda: [520, 1072, 975, 1448],
  inferior: [0, 1072, 975, 1448],
};

const SOL = '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18a5 5 0 0 1 10 0M2 18h20M12 2v6M9 5l3-3 3 3M4.9 10.9l1.4 1.4M19.1 10.9l-1.4 1.4"/></svg>';
const LUA = '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18a5 5 0 0 1 10 0M2 18h20M12 8V2M9 5l3 3 3-3M4.9 10.9l1.4 1.4M19.1 10.9l-1.4 1.4"/></svg>';

function markup({ hoje, c, evs, bat, pag = 0, vista = '', layout = LAYOUT, est = null, vps = null, sites = [] }) {
  const ink = '#000', mid = '#444', line = '#888';
  const lbl = `font-family: Inter; font-size: 22px; font-weight: 600; letter-spacing: 2px; color: ${ink}`;
  const nomeDia = DIAS[dow(hoje.y, hoje.m, hoje.d)];

  // --- faixa de info (acima do relógio) ---
  // layout 'lista': o próximo compromisso já aparece na lista (com "em 2h20"), então a faixa fica só com sol, treino e prova
  const prox = layout === 'lista' ? '' : proximoCompromisso(evs, hoje);
  const treinoTxt = treino(c, hoje), provaTxt = contagens(evs, hoje);
  // layout 'lista': nada de eventos no topo (eles ficam na lista), só o sol
  const ladoDireito1 = layout === 'lista' ? ''
    : prox ? `<span style="color: ${mid}">Próximo:</span><span style="font-weight: 600">${esc(prox.titulo).slice(0, 22)}</span><span style="color: ${mid}">${prox.quando}</span>`
    : provaTxt ? `<span style="font-weight: 700">${esc(provaTxt)}</span>` : '';
  const linha2 = layout === 'lista' ? ['', ''] : prox ? [treinoTxt, provaTxt] : [treinoTxt, ''];
  const faixa = `
    <div style="display: flex; flex-direction: column; gap: 10px; height: ${layout === 'lista' ? 36 : 84}px; margin-top: ${layout === 'lista' ? 14 : 18}px">
      <div style="display: flex; justify-content: space-between; align-items: center; font-family: Inter; font-size: 26px">
        <div style="display: flex; align-items: center; gap: 10px">${c ? `${SOL}<span style="font-weight: 600">${c.nascer}</span><span style="width: 18px"></span>${LUA}<span style="font-weight: 600">${c.por}</span>` : ''}</div>
        <div style="display: flex; gap: 10px">${ladoDireito1}</div>
      </div>
      ${layout === 'lista' ? '' : `<div style="display: flex; justify-content: space-between; font-family: Inter; font-size: 22px; color: ${mid}">
        <span>${esc(linha2[0] || '')}</span><span style="font-weight: 600; color: ${ink}">${esc(linha2[1] || '')}</span>
      </div>`}
    </div>`;

  // --- clima: previsão da cidade e leitura do quintal lado a lado ---
  const barras = c ? c.horas.slice(0, 12) : [];
  const nomeEst = est ? est.dispositivo.charAt(0).toUpperCase() + est.dispositivo.slice(1) : '';
  const detalheEst = !est ? '' : est.desatualizado
    ? textoEstacao(est).split(' · ')[1]
    : [est.chuva ? 'chovendo' : 'seco', est.umid == null ? '' : `${numPainel(est.umid)}%`].filter(Boolean).join(' · ');
  const blocoCidade = c ? `
      <div style="display: flex; flex-direction: column">
        <div style="display: flex; font-family: Literata; font-weight: 600; font-size: 92px; line-height: 1">${c.temp}°</div>
        <div style="display: flex; font-family: Inter; font-weight: 500; font-size: ${est ? 22 : 26}px">${esc(c.txt)}</div>
      </div>` : '';
  const blocoEstacao = est ? `
      <div style="display: flex; flex-direction: column; ${c ? 'margin-left: 8px; padding-left: 22px; border-left: 2px solid #888;' : ''}">
        <div style="display: flex; font-family: Inter; font-size: 20px; font-weight: 600; letter-spacing: 1px; color: ${mid}">${esc(nomeEst.toUpperCase())}</div>
        <div style="display: flex; font-family: Literata; font-weight: 600; font-size: ${c ? 64 : 92}px; line-height: 1">${est.temp == null ? '–' : numPainel(est.temp) + '°'}</div>
        <div style="display: flex; font-family: Inter; font-weight: 500; font-size: 22px">${esc(detalheEst)}</div>
      </div>` : '';
  const climaAtual = (c || est) ? `
    <div style="display: flex; align-items: center; gap: 22px; height: 118px">
      ${icone(c?.icone || (est?.chuva ? 'chuva' : 'nuvem'), 112)}
      ${blocoCidade}
      ${blocoEstacao}
      <div style="display: flex; flex-direction: column; gap: 4px; margin-left: auto; font-family: Inter; font-size: 24px; flex-shrink: 0">
        ${[
          ['Máx / mín', c ? `${c.max}° / ${c.min}°` : '–'],
          ['Chuva', c ? `${c.chuva ?? '–'}%` : '–'],
          ['Vento', c ? `${c.vento} km/h` : '–'],
          ['Umidade', c?.umid == null ? '–' : `${c.umid}%`],
        ].map(([k, v]) => `<div style="display: flex; gap: 16px"><div style="display: flex; width: 130px; color: ${mid}">${k}</div><div style="display: flex; font-weight: 700; white-space: nowrap">${v}</div></div>`).join('')}
      </div>
    </div>` : '';
  const clima = c ? `${climaAtual}
    <div style="display: flex; flex-direction: column; gap: 6px">
      <div style="display: flex; justify-content: space-between; align-items: baseline">
        <div style="display: flex; ${lbl}">CHUVA · PRÓXIMAS 12H</div>
        <div style="display: flex; font-family: Inter; font-size: 24px; font-weight: 700">${avisoChuva(c.horas)}</div>
      </div>
      <div style="display: flex; align-items: flex-end; gap: 6px; height: 52px; border-bottom: 2px solid #000">
        ${barras.map(x => `<div style="display: flex; flex: 1; height: ${Math.max(3, Math.round(x.prob / 100 * 52))}px; background: ${x.mm >= 2 ? '#000' : x.prob >= 50 ? '#555' : '#aaa'}"></div>`).join('')}
      </div>
      <div style="display: flex; gap: 6px; font-family: Inter; font-size: 18px; color: ${mid}">
        ${barras.map((x, i) => `<div style="display: flex; flex: 1; justify-content: center">${i % 3 === 0 ? x.h + 'h' : ''}</div>`).join('')}
      </div>
    </div>
    <div style="display: flex; border: 3px solid #000; border-radius: 14px; padding: 8px 0">
      ${c.proximos.map((d, i) => `
        <div style="display: flex; flex: 1; align-items: center; justify-content: center; gap: 10px; ${i ? `border-left: 2px solid ${line};` : ''}">
          <div style="display: flex; ${lbl}">${d.nome.toUpperCase()}</div>
          ${icone(d.icone, 40)}
          <div style="display: flex; gap: 6px; font-family: Inter; font-size: 22px"><span style="font-weight: 700">${d.max}°</span><span>${d.min}°</span></div>
        </div>`).join('')}
    </div>` : est ? climaAtual : `<div style="display: flex; height: 320px; align-items: center; font-family: Inter; font-size: 28px">Clima indisponível</div>`;

  // --- calendário: marca só eventos que não se repetem ---
  const comEvento = new Set(evs.filter(e => e.y === hoje.y && e.m === hoje.m && !e.recorrente).map(e => e.d));
  const primeiro = dow(hoje.y, hoje.m, 1), total = diasNoMes(hoje.y, hoje.m);
  const cells = [...Array(primeiro).fill(0), ...Array.from({ length: total }, (_, i) => i + 1)];
  while (cells.length % 7) cells.push(0);
  const cell = n => {
    const base = 'width: 64px; height: 44px; display: flex; align-items: center; justify-content: center; font-family: Inter; font-size: 25px;';
    if (!n) return `<div style="${base}"></div>`;
    if (n === hoje.d) return `<div style="${base} background: #000; color: #fff; border-radius: 10px; font-weight: 700">${n}</div>`;
    if (comEvento.has(n)) return `<div style="${base} font-weight: 700; text-decoration: underline">${n}</div>`;
    return `<div style="${base} color: ${n < hoje.d ? '#777' : ink}">${n}</div>`;
  };
  const semanas = [];
  for (let i = 0; i < cells.length; i += 7) semanas.push(`<div style="display: flex">${cells.slice(i, i + 7).map(cell).join('')}</div>`);

  // --- agenda paginada ---
  const paginas = Math.max(1, Math.ceil(evs.length / POR_PAGINA));
  const p = ((pag % paginas) + paginas) % paginas;
  const lista = evs.slice(p * POR_PAGINA, p * POR_PAGINA + POR_PAGINA).map(e => `
    <div style="display: flex; align-items: center; gap: 18px; height: 66px">
      <div style="display: flex; flex-direction: column; width: 104px">
        <div style="display: flex; font-family: Literata; font-weight: 700; font-size: ${e.diaTodo ? 24 : 32}px; line-height: 1.1">${e.diaTodo ? 'dia todo' : e.hora}</div>
        <div style="display: flex; font-family: Inter; font-size: 20px; font-weight: 600; color: ${mid}">${rotuloDia(e, hoje)}</div>
      </div>
      <div style="display: flex; flex-direction: column; width: 290px">
        <div style="display: flex; font-family: Inter; font-weight: 600; font-size: 25px">${esc(e.titulo).slice(0, 22)}</div>
        ${e.local ? `<div style="display: flex; font-family: Inter; font-size: 20px; color: ${mid}">${esc(e.local).slice(0, 26)}</div>` : ''}
      </div>
    </div>`).join('') || `<div style="display: flex; font-family: Inter; font-size: 24px; color: ${mid}">Sem compromissos</div>`;

  const inferiorNormal = `
    <div style="display: flex; gap: 36px">
      <div style="display: flex; flex-direction: column; gap: 10px; width: 448px">
        <div style="display: flex; ${lbl}">${MESES[hoje.m - 1].toUpperCase()} ${hoje.y}</div>
        <div style="display: flex">${['D', 'S', 'T', 'Q', 'Q', 'S', 'S'].map(x => `<div style="display: flex; width: 64px; justify-content: center; ${lbl}">${x}</div>`).join('')}</div>
        ${semanas.join('')}
      </div>
      <div style="display: flex; flex-direction: column; gap: 12px; border-left: 2px solid ${line}; padding-left: 30px; flex: 1">
        <div style="display: flex; justify-content: space-between; ${lbl}"><span>PRÓXIMOS</span><span style="font-weight: 500">${paginas > 1 ? `${p + 1}/${paginas}  ›` : ''}</span></div>
        ${lista}
      </div>
    </div>`;

  // --- layout 'lista': só os eventos, agrupados por dia, largura total ---
  const ALT_TITULO = 46, ALT_LINHA = 50, ORCAMENTO = 350 + SOBE;   // cabe na área de baixo (≈ y 870–1390)
  const paginasLista = [];
  { let atual = [], usado = 0, diaAnt = '';
    for (const e of evs) {
      const dk = chave(e.y, e.m, e.d), custo = ALT_LINHA + (dk !== diaAnt ? ALT_TITULO : 0);
      if (usado + custo > ORCAMENTO && atual.length) { paginasLista.push(atual); atual = []; usado = 0; diaAnt = ''; }
      const novoDia = dk !== diaAnt;
      atual.push({ e, novoDia }); usado += ALT_LINHA + (novoDia ? ALT_TITULO : 0); diaAnt = dk;
    }
    if (atual.length) paginasLista.push(atual); }
  const pl = paginasLista.length ? ((pag % paginasLista.length) + paginasLista.length) % paginasLista.length : 0;
  const rotuloGrupo = e => {
    const r = rotuloDia(e, hoje);
    return r === 'Hoje' || r === 'Amanhã' ? `${r.toUpperCase()} · ${DIAS[dow(e.y, e.m, e.d)].toUpperCase()} ${e.d}` : `${DIAS[dow(e.y, e.m, e.d)].toUpperCase()} ${e.d}${e.m !== hoje.m ? ' DE ' + MESES[e.m - 1].toUpperCase() : ''}`;
  };
  const proxEv = evs.find(x => !x.diaTodo && x.ts > Date.now());
  // previsão na hora do compromisso (dia todo: meio-dia); some se estiver além da previsão disponível
  const climaEv = e => {
    if (!c) return '';
    const h = e.diaTodo ? 12 : +e.hora.slice(0, 2);
    const x = c.horas.find(k => k.y === e.y && k.m === e.m && k.d === e.d && k.h === h);
    if (!x) return '';
    return `<div style="display: flex; align-items: center; gap: 8px; width: 150px; justify-content: flex-end; font-family: Inter; font-size: 22px">
      ${icone(x.icone, 32)}<span style="font-weight: 700">${x.temp}°</span><span style="color: ${x.prob >= 50 ? ink : mid}; font-weight: ${x.prob >= 50 ? 700 : 400}">${x.prob}%</span></div>`;
  };
  const inferiorLista = `
    <div style="display: flex; flex-direction: column">
      <div style="display: flex; justify-content: space-between; height: 30px; ${lbl}"><span>PRÓXIMOS COMPROMISSOS</span><span style="font-weight: 500">${paginasLista.length > 1 ? `${pl + 1}/${paginasLista.length}  ›` : ''}</span></div>
      ${(paginasLista[pl] || []).map(({ e, novoDia }) => `
        ${novoDia ? `<div style="display: flex; align-items: flex-end; height: ${ALT_TITULO}px; padding-bottom: 6px; border-bottom: 2px solid #000; font-family: Inter; font-size: 22px; font-weight: 700; letter-spacing: 2px">${rotuloGrupo(e)}</div>` : ''}
        <div style="display: flex; align-items: center; gap: 24px; height: ${ALT_LINHA}px; border-bottom: 1px solid #ccc">
          <div style="display: flex; width: 120px; font-family: Literata; font-weight: 700; font-size: ${e.diaTodo ? 22 : 30}px">${e.diaTodo ? 'dia todo' : e.hora}</div>
          <div style="display: flex; flex: 1; align-items: baseline; gap: 14px; overflow: hidden">
            <span style="font-family: Inter; font-weight: 600; font-size: 27px">${esc(e.titulo).slice(0, 28)}</span>
            ${e.local ? `<span style="font-family: Inter; font-size: 22px; color: ${mid}">${esc(e.local).slice(0, 18)}</span>` : ''}
          </div>
          ${e === proxEv && emQuanto(e.ts - Date.now()) ? `<div style="display: flex; padding: 4px 14px; background: #000; color: #fff; border-radius: 18px; font-family: Inter; font-weight: 700; font-size: 22px">${emQuanto(e.ts - Date.now())}</div>` : ''}
          ${climaEv(e)}
        </div>`).join('') || `<div style="display: flex; padding-top: 20px; font-family: Inter; font-size: 26px; color: ${mid}">Nenhum compromisso nos próximos dias</div>`}
    </div>`;

  // --- vista hora a hora (toque no clima) ---
  const hh = c ? c.horas.slice(0, 12) : [];
  const linhaHora = x => `
    <div style="display: flex; align-items: center; gap: 16px; height: 54px; font-family: Inter; font-size: 26px">
      <div style="display: flex; width: 70px; font-weight: 700">${x.h}h</div>
      ${icone(x.icone, 40)}
      <div style="display: flex; width: 70px; font-weight: 600">${x.temp}°</div>
      <div style="display: flex; width: 150px; color: ${x.prob >= 50 ? ink : mid}; font-weight: ${x.prob >= 50 ? 700 : 400}">${x.prob}%${x.mm >= 0.1 ? ` · ${x.mm.toFixed(1).replace('.', ',')}` : ''}</div>
    </div>`;
  const inferiorHoras = `
    <div style="display: flex; flex-direction: column; gap: 10px">
      <div style="display: flex; justify-content: space-between; ${lbl}"><span>PREVISÃO HORA A HORA</span><span style="font-weight: 500">TOQUE PARA VOLTAR</span></div>
      <div style="display: flex; gap: 40px">
        <div style="display: flex; flex-direction: column; flex: 1">${hh.slice(0, 6).map(linhaHora).join('')}</div>
        <div style="display: flex; flex-direction: column; flex: 1; border-left: 2px solid ${line}; padding-left: 30px">${hh.slice(6, 12).map(linhaHora).join('')}</div>
      </div>
      <div style="display: flex; font-family: Inter; font-size: 20px; color: ${mid}">Chuva: chance % · milímetros na hora</div>
    </div>`;

  // --- estado das VPS (alterna com os compromissos; fixa quando há falha) ---
  const corta = (t, n) => { const x = semEmoji(t); return esc(x.length > n ? x.slice(0, n - 1).trimEnd() + '…' : x); };
  const textoFalhas = fs => fs.length === 1 ? `${fs[0].nome} ${fs[0].texto}`.trim() : fs.map(f => f.nome).join(', ');
  const inferiorVps = !vps ? '' : (() => {
    const comFalha = [...vps, ...sites].filter(v => v.falhas.length), falhas = comFalha.flatMap(v => v.falhas);
    const altura = sites.length ? (layout === 'lista' ? 50 : 43) : layout === 'lista' ? 72 : 54, cabem = layout === 'lista' ? 4 : 5;
    const falhaPrimeiro = l => [...l.filter(v => v.falhas.length), ...l.filter(v => !v.falhas.length)];
    const linhas = vps.length > cabem ? falhaPrimeiro(vps).slice(0, cabem) : vps;
    // sites em duas colunas no espaço que sobra
    const ALT_SITE = 42, livre = (layout === 'lista' ? 460 : 400) - 42 - 24 - linhas.length * altura - (falhas.length ? 80 : 0) - 12;
    const vagas = Math.max(1, Math.floor(livre / ALT_SITE)) * 2;
    const sitesVistos = sites.length > vagas ? falhaPrimeiro(sites).slice(0, vagas - 1) : sites, sitesFora = sites.length - sitesVistos.length;
    const desde = falhas.length && new Intl.DateTimeFormat('pt-BR', { timeZone: CFG.tz, hour: '2-digit', minute: '2-digit' }).format(Math.min(...falhas.map(f => f.desde)));
    const resumo = comFalha.length === 1 ? `${comFalha[0].nome}: ${textoFalhas(falhas)}` : `Falha em ${comFalha.map(v => v.nome).join(', ')}`;
    const situacao = v => {
      const ok = v.servicos.filter(s => !s.problema).length, total = v.servicos.length;
      return v.aguardando ? 'aguardando' : !total ? 'ligada' : ok === total ? `${total} no ar` : `${ok} de ${total} no ar`;
    };
    const medida = n => `
      <div style="display: flex; flex-direction: column; width: 120px; gap: 4px">
        <div style="display: flex; justify-content: flex-end; font-weight: 700; font-size: 26px; line-height: 1.1">${n == null ? '–' : n + '%'}</div>
        <div style="display: flex; height: 8px; border: 1px solid #000; border-radius: 4px"><div style="display: flex; width: ${Math.min(100, n || 0)}%; background: #000"></div></div>
      </div>`;
    return `
    <div style="display: flex; flex-direction: column; gap: 12px">
      <div style="display: flex; justify-content: space-between; height: 30px; ${lbl}"><span>SERVIDORES${vps.length > cabem ? ` · ${cabem} DE ${vps.length}` : ''}</span><span style="font-weight: 500">COMPROMISSOS  ›</span></div>
      ${falhas.length ? `<div style="display: flex; align-items: center; justify-content: space-between; height: 68px; padding: 0 24px; background: #000; color: #fff; border-radius: 14px; font-family: Inter">
        <span style="font-weight: 700; font-size: 34px">${corta(resumo, 36)}</span><span style="font-size: 24px">desde ${desde}</span></div>` : ''}
      <div style="display: flex; flex-direction: column; font-family: Inter">
        <div style="display: flex; justify-content: flex-end; gap: 28px; font-size: 20px; color: ${mid}">${['Disco', 'Memória', 'CPU'].map(x => `<div style="display: flex; justify-content: flex-end; width: 120px">${x}</div>`).join('')}</div>
        ${linhas.map(v => `
        <div style="display: flex; align-items: center; height: ${altura}px; border-bottom: 1px solid #ccc">
          <div style="display: flex; width: 224px; white-space: nowrap; font-weight: 700; font-size: 28px">${corta(v.nome, 13)}</div>
          <div style="display: flex; flex: 1">${v.falhas.length
            ? `<div style="display: flex; padding: 3px 14px; background: #000; color: #fff; border-radius: 16px; font-weight: 700; font-size: 21px">${corta(textoFalhas(v.falhas), 20)}</div>`
            : `<span style="font-size: 23px; color: ${mid}">${situacao(v)}</span>`}</div>
          <div style="display: flex; gap: 28px">${medida(v.disco)}${medida(v.memoria)}${medida(v.cpu)}</div>
        </div>`).join('')}
      </div>
      ${sites.length ? `<div style="display: flex; flex-wrap: wrap; column-gap: 32px; font-family: Inter">
        ${sitesVistos.map(s => `
        <div style="display: flex; align-items: center; justify-content: space-between; width: 456px; height: ${ALT_SITE}px; border-bottom: 1px solid #ccc">
          <span style="white-space: nowrap; font-weight: ${s.falhas.length ? 700 : 500}; font-size: 24px">${corta(s.nome, 20)}</span>
          ${s.falhas.length ? `<div style="display: flex; padding: 2px 12px; background: #000; color: #fff; border-radius: 16px; font-weight: 700; font-size: 20px">${s.falhas[0].texto}</div>`
            : `<span style="font-size: 21px; color: ${mid}">no ar</span>`}
        </div>`).join('')}
        ${sitesFora ? `<div style="display: flex; align-items: center; width: 456px; height: ${ALT_SITE}px; font-size: 21px; color: ${mid}">+ ${sitesFora} ${comFalha.filter(v => sites.includes(v)).length >= vagas ? 'outros' : 'no ar'}</div>` : ''}
      </div>` : ''}
    </div>`;
  })();

  return `
  <div style="width: ${CFG.width}px; height: ${CFG.height}px; display: flex; flex-direction: column; background: #fff; color: ${ink}; padding: 56px 64px 0; box-sizing: border-box">
    <div style="display: flex; justify-content: space-between; height: 30px; ${lbl}">
      <div style="display: flex">${esc(CFG.cidade).toUpperCase()}</div>
      <div style="display: flex; font-weight: 500">ATUALIZADO ${hoje.hh}:${hoje.mm}${bat ? ' · BATERIA ' + bat + '%' : ''}</div>
    </div>
    ${faixa}
    <div style="display: flex; height: ${layout === 'lista' ? CLOCK_BOX.top + CLOCK_BOX.height - 136 - SOBE : CLOCK_BOX.top + CLOCK_BOX.height - 188}px"></div>
    <div style="display: flex; align-items: center; justify-content: space-between; height: 84px; margin-top: 4px">
      <div style="display: flex; font-family: Literata; font-size: 48px">${nomeDia}, ${hoje.d} de ${MESES[hoje.m - 1]}</div>
      <div style="display: flex; align-items: center; gap: 12px; height: 76px; padding: 0 26px; border: 3px solid #000; border-radius: 38px; font-family: Inter; font-weight: 600; font-size: 24px; letter-spacing: 2px">
        <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.7.7 1 1.5 1 2.5h6c0-1 .3-1.8 1-2.5A6 6 0 0 0 12 3z"/></svg>
        LUZ
      </div>
    </div>
    <div style="display: flex; height: 5px; background: #000; margin: 16px 0"></div>
    <div style="display: flex; flex-direction: column; gap: 16px">${clima}</div>
    <div style="display: flex; height: 5px; background: #000; margin: 18px 0"></div>
    ${vista === 'horas' ? inferiorHoras : vps ? inferiorVps : layout === 'lista' ? inferiorLista : inferiorNormal}
  </div>`;
}

export async function renderPainel({ bat, pag = 0, vista = '', layout = LAYOUT, vps = null, sites = [] } = {}) {
  const hoje = agora();
  const [c, evs] = await Promise.all([
    clima().catch(e => (console.error('clima falhou:', e.message), null)),
    agenda(hoje),
  ]);
  const est = leituraEstacao();
  const svg = await satori(html(markup({ hoje, c, evs, bat, pag, vista, layout, est, vps, sites })), { width: CFG.width, height: CFG.height, fonts: FONTS });
  const png = new Resvg(svg, { background: '#fff' }).render().asPng();
  // 8 bits em tons de cinza: o formato que o e-ink e o FBInk mostram direto
  return sharp(png).flatten({ background: '#fff' }).grayscale().toColourspace('b-w').png({ compressionLevel: 9 }).toBuffer();
}

// ---------- servidor ----------
const cache = new Map();
let kindleNaVps = false;   // o que o Kindle mostrava antes do toque
const gerarFalaRobo = criarRobo({ previsao: clima });
export function criarServidor() {
  return http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    // POST da estação usa só X-Device-Token e o robô só X-Robo-Token e as outras VPS só X-Vps-Token; as demais rotas seguem o PAINEL_TOKEN.
    if (!rotaClimaPublica(req, u) && !rotaRobo(req, u) && !rotaVps(req, u) && CFG.token && u.searchParams.get('t') !== CFG.token) { res.writeHead(403).end(); return; }
    try {
      if (await tratarClima(req, res, u)) return;
      if (rotaVps(req, u)) { await tratarVps(req, res); return; }
      if (rotaRobo(req, u)) { await tratarRobo(req, res, u, gerarFalaRobo); return; }
      if (u.pathname === '/painel.png') {
        const bat = (u.searchParams.get('bat') || '').replace(/\D/g, '').slice(0, 3);
        let pag = +(u.searchParams.get('pag') || 0) || 0;
        const vista = u.searchParams.get('vista') === 'horas' ? 'horas' : '';
        const lista = listarVps(), sites = listarSites(), vps = !vista && !pag && vezDaVps([...lista, ...sites]) ? lista : null;
        // o toque sempre soma uma página: saindo da VPS, a primeira a mostrar é a 1
        if (pag > 0) pag -= kindleNaVps ? 1 : 0;
        else if (bat && !vista) kindleNaVps = !!vps;
        const est = leituraEstacao();
        const k = `${bat}|${pag}|${vista}|${vps && [...vps, ...sites].map(v => `${v.em}:${v.falhas.length}`) || ''}|${est?.medido_em || ''}`, hit = cache.get(k);
        let buf = hit && Date.now() - hit.at < 60e3 ? hit.buf : null;
        if (!buf) { buf = await renderPainel({ bat, pag, vista, vps, sites }); cache.clear(); cache.set(k, { at: Date.now(), buf }); }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }).end(buf);
      } else if (u.pathname === '/zonas.txt') {     // áreas de toque: nome x1 x2 y1 y2
        const d = desloc(LAYOUT);
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end(Object.entries(ZONAS)
          .map(([n, [x1, x2, y1, y2]]) => `${n} ${x1} ${x2} ${y1 - d} ${n === 'agenda' || n === 'inferior' ? y2 : y2 - d}`).join('\n') + '\n');
      } else if (u.pathname === '/hora') {          // o Kindle acerta o relógio por aqui (UTC)
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end(new Date().toISOString().slice(0, 19).replace('T', ' '));
      } else if (u.pathname === '/relogio.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(CLOCK_BOX));
      } else if (u.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          .end(`<h1>Painel do Kindle: ok</h1><img src="/painel.png${CFG.token ? '?t=' + CFG.token : ''}" style="max-width:100%;border:1px solid #ccc">`);
      } else res.writeHead(404).end();
    } catch (e) { console.error(e); res.writeHead(500).end(String(e.message)); }
  });
}

if (process.argv[2] === 'render') {
  fs.writeFileSync(process.argv[3] || 'painel.png', await renderPainel({ bat: 82, pag: +(process.argv[5] || 0), vista: process.argv[4] || '', layout: process.argv[6] || LAYOUT }));
  console.log('ok');
} else {
  abrirDb();
  // no pm2, argv[1] é o script do próprio pm2 e o caminho real vem em pm_exec_path
  const entradas = [process.argv[1], process.env.pm_exec_path].filter(Boolean).map(p => path.resolve(p));
  if (entradas.includes(fileURLToPath(import.meta.url))) {
    monitorarVps();
    criarServidor().listen(CFG.port, () => console.log('painel na porta', CFG.port));
  }
}
