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
async function clima() {
  if (process.env.MOCK_CLIMA) return { temp: 28, umid: 72, vento: 18, icone: 'parcial', txt: 'Parcialmente nublado', max: 31, min: 24, chuva: 20,
    proximos: [['Dom','sol',32,24],['Seg','chuva',29,23],['Ter','nuvem',30,24],['Qua','sol',31,25]].map(([nome, icone, max, min]) => ({ nome, icone, max, min })) };
  const u = new URL('https://api.open-meteo.com/v1/forecast');
  u.search = new URLSearchParams({
    latitude: CFG.lat, longitude: CFG.lon, timezone: CFG.tz, forecast_days: '5',
    current: 'temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
  });
  const r = await fetch(u, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('open-meteo ' + r.status);
  const j = await r.json();
  const dias = j.daily.time.map((t, i) => {
    const [y, m, d] = t.split('-').map(Number);
    return { nome: DIAS3[dow(y, m, d)], max: Math.round(j.daily.temperature_2m_max[i]), min: Math.round(j.daily.temperature_2m_min[i]),
      chuva: j.daily.precipitation_probability_max[i], ...tipoTempo(j.daily.weather_code[i]) };
  });
  return {
    temp: Math.round(j.current.temperature_2m), umid: j.current.relative_humidity_2m,
    vento: Math.round(j.current.wind_speed_10m), ...tipoTempo(j.current.weather_code),
    max: dias[0].max, min: dias[0].min, chuva: dias[0].chuva, proximos: dias.slice(1, 5),
  };
}

// ---------- agenda (links .ics secretos do Google Agenda + eventos.json opcional) ----------
async function agenda(hoje) {
  const eventos = [];
  const inicio = new Date(Date.UTC(hoje.y, hoje.m - 1, hoje.d) - 3 * 3600e3);
  const fim = new Date(inicio.getTime() + 45 * 86400e3);
  for (const url of CFG.icsUrls) {
    try {
      const data = await ical.async.fromURL(url);
      for (const ev of Object.values(data)) {
        if (ev.type !== 'VEVENT') continue;
        const ocorr = ev.rrule ? ev.rrule.between(inicio, fim, true) : [ev.start];
        for (const s of ocorr) {
          if (s < inicio || s > fim) continue;
          const allDay = ev.datetype === 'date';
          const l = allDay ? { y: s.getUTCFullYear(), m: s.getUTCMonth() + 1, d: s.getUTCDate() } : dataLocal(s);
          const hora = allDay ? '' : new Intl.DateTimeFormat('pt-BR', { timeZone: CFG.tz, hour: '2-digit', minute: '2-digit' }).format(s);
          eventos.push({ ...l, titulo: semEmoji(ev.summary || 'Evento') || 'Evento', detalhe: hora || (ev.location ? semEmoji(ev.location) : '') });
        }
      }
    } catch (e) { console.error('ics falhou:', e.message); }
  }
  const extra = path.join(__dir, 'eventos.json');   // [{"data":"2026-12-19","titulo":"Prova 7,5 km","detalhe":"Solon de Lucena"}]
  if (fs.existsSync(extra)) {
    for (const e of JSON.parse(fs.readFileSync(extra, 'utf8'))) {
      const [y, m, d] = e.data.split('-').map(Number);
      eventos.push({ y, m, d, titulo: e.titulo, detalhe: e.detalhe || '' });
    }
  }
  const hojeK = chave(hoje.y, hoje.m, hoje.d);
  return eventos.filter(e => chave(e.y, e.m, e.d) >= hojeK)
    .sort((a, b) => chave(a.y, a.m, a.d).localeCompare(chave(b.y, b.m, b.d)));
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

// ---------- layout ----------
function markup({ hoje, c, evs, bat }) {
  const ink = '#000', mid = '#444', line = '#888';
  const lbl = `font-family: Inter; font-size: 22px; font-weight: 600; letter-spacing: 2px; color: ${ink}`;
  const nomeDia = DIAS[dow(hoje.y, hoje.m, hoje.d)];

  const comEvento = new Set(evs.filter(e => e.y === hoje.y && e.m === hoje.m).map(e => e.d));
  const primeiro = dow(hoje.y, hoje.m, 1), total = diasNoMes(hoje.y, hoje.m);
  const cells = [...Array(primeiro).fill(0), ...Array.from({ length: total }, (_, i) => i + 1)];
  while (cells.length % 7) cells.push(0);
  const cell = n => {
    const base = 'width: 64px; height: 50px; display: flex; align-items: center; justify-content: center; font-family: Inter; font-size: 26px;';
    if (!n) return `<div style="${base}"></div>`;
    if (n === hoje.d) return `<div style="${base} background: #000; color: #fff; border-radius: 10px; font-weight: 700">${n}</div>`;
    if (comEvento.has(n)) return `<div style="${base} font-weight: 700; text-decoration: underline">${n}</div>`;
    return `<div style="${base} color: ${n < hoje.d ? '#777' : ink}">${n}</div>`;
  };
  const semanas = [];
  for (let i = 0; i < cells.length; i += 7) semanas.push(`<div style="display: flex">${cells.slice(i, i + 7).map(cell).join('')}</div>`);

  const prox = evs.slice(0, 4).map(e => `
    <div style="display: flex; align-items: center; gap: 20px">
      <div style="display: flex; width: 56px; font-family: Literata; font-weight: 700; font-size: 40px">${e.d}</div>
      <div style="display: flex; flex-direction: column; width: 360px">
        <div style="display: flex; font-family: Inter; font-weight: 600; font-size: 26px">${esc(e.titulo).slice(0, 26)}</div>
        <div style="display: flex; font-family: Inter; font-size: 22px; color: ${mid}">${DIAS3[dow(e.y, e.m, e.d)]}${e.m !== hoje.m ? '/' + String(e.m).padStart(2, '0') : ''}${e.detalhe ? ' · ' + esc(e.detalhe).slice(0, 22) : ''}</div>
      </div>
    </div>`).join('') || `<div style="display: flex; font-family: Inter; font-size: 24px; color: ${mid}">Sem compromissos</div>`;

  const clima = c ? `
    <div style="display: flex; align-items: center; gap: 32px; height: 150px">
      ${icone(c.icone, 140)}
      <div style="display: flex; flex-direction: column">
        <div style="display: flex; font-family: Literata; font-weight: 600; font-size: 110px; line-height: 1">${c.temp}°</div>
        <div style="display: flex; font-family: Inter; font-weight: 500; font-size: 28px">${c.txt}</div>
      </div>
      <div style="display: flex; flex-direction: column; gap: 8px; margin-left: auto; font-family: Inter; font-size: 26px">
        ${[['Máx / mín', `${c.max}° / ${c.min}°`], ['Chuva', `${c.chuva ?? '–'}%`], ['Vento', `${c.vento} km/h`], ['Umidade', `${c.umid}%`]]
          .map(([k, v]) => `<div style="display: flex; gap: 18px"><div style="display: flex; width: 140px; color: ${mid}">${k}</div><div style="display: flex; font-weight: 700">${v}</div></div>`).join('')}
      </div>
    </div>
    <div style="display: flex; border: 3px solid #000; border-radius: 16px; padding: 12px 0">
      ${c.proximos.map((d, i) => `
        <div style="display: flex; flex: 1; flex-direction: column; align-items: center; gap: 6px; ${i ? `border-left: 2px solid ${line};` : ''}">
          <div style="display: flex; ${lbl}">${d.nome.toUpperCase()}</div>
          ${icone(d.icone, 56)}
          <div style="display: flex; gap: 10px; font-family: Inter; font-size: 26px"><span style="font-weight: 700">${d.max}°</span><span>${d.min}°</span></div>
        </div>`).join('')}
    </div>` : `<div style="display: flex; height: 150px; align-items: center; font-family: Inter; font-size: 28px">Clima indisponível</div>`;

  return `
  <div style="width: ${CFG.width}px; height: ${CFG.height}px; display: flex; flex-direction: column; background: #fff; color: ${ink}; padding: 56px 64px; box-sizing: border-box">
    <div style="display: flex; justify-content: space-between; height: 30px; ${lbl}">
      <div style="display: flex">${esc(CFG.cidade).toUpperCase()}</div>
      <div style="display: flex; font-weight: 500">ATUALIZADO ${hoje.hh}:${hoje.mm}${bat ? ' · BATERIA ' + bat + '%' : ''}</div>
    </div>
    <div style="display: flex; height: ${CLOCK_BOX.height}px; margin-top: ${CLOCK_BOX.top - 56 - 30}px"></div>
    <div style="display: flex; align-items: center; justify-content: space-between; height: 84px; margin-top: 4px">
      <div style="display: flex; font-family: Literata; font-size: 48px">${nomeDia}, ${hoje.d} de ${MESES[hoje.m - 1]}</div>
      <div style="display: flex; align-items: center; gap: 12px; height: 76px; padding: 0 26px; border: 3px solid #000; border-radius: 38px; font-family: Inter; font-weight: 600; font-size: 24px; letter-spacing: 2px">
        <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.7.7 1 1.5 1 2.5h6c0-1 .3-1.8 1-2.5A6 6 0 0 0 12 3z"/></svg>
        LUZ
      </div>
    </div>
    <div style="display: flex; height: 5px; background: #000; margin: 20px 0"></div>
    <div style="display: flex; flex-direction: column; gap: 28px">${clima}</div>
    <div style="display: flex; height: 5px; background: #000; margin: 22px 0"></div>
    <div style="display: flex; gap: 40px">
      <div style="display: flex; flex-direction: column; gap: 12px; width: 448px">
        <div style="display: flex; ${lbl}">${MESES[hoje.m - 1].toUpperCase()} ${hoje.y}</div>
        <div style="display: flex">${['D', 'S', 'T', 'Q', 'Q', 'S', 'S'].map(x => `<div style="display: flex; width: 64px; justify-content: center; ${lbl}">${x}</div>`).join('')}</div>
        ${semanas.join('')}
      </div>
      <div style="display: flex; flex-direction: column; gap: 22px; border-left: 2px solid ${line}; padding-left: 36px; flex: 1">
        <div style="display: flex; ${lbl}">PRÓXIMOS</div>
        ${prox}
      </div>
    </div>
  </div>`;
}

export async function renderPainel({ bat } = {}) {
  const hoje = agora();
  const [c, evs] = await Promise.all([
    clima().catch(e => (console.error('clima falhou:', e.message), null)),
    agenda(hoje),
  ]);
  const svg = await satori(html(markup({ hoje, c, evs, bat })), { width: CFG.width, height: CFG.height, fonts: FONTS });
  const png = new Resvg(svg, { background: '#fff' }).render().asPng();
  // 8 bits em tons de cinza: o formato que o e-ink e o FBInk mostram direto
  return sharp(png).flatten({ background: '#fff' }).grayscale().toColourspace('b-w').png({ compressionLevel: 9 }).toBuffer();
}

// ---------- servidor ----------
let cache = { at: 0, buf: null };
if (process.argv[2] === 'render') {
  fs.writeFileSync(process.argv[3] || 'painel.png', await renderPainel({ bat: 82 }));
  console.log('ok');
} else {
  http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (CFG.token && u.searchParams.get('t') !== CFG.token) { res.writeHead(403).end(); return; }
    try {
      if (u.pathname === '/painel.png') {
        const bat = (u.searchParams.get('bat') || '').replace(/\D/g, '').slice(0, 3);
        if (!cache.buf || Date.now() - cache.at > 60e3 || bat) cache = { at: Date.now(), buf: await renderPainel({ bat }) };
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }).end(cache.buf);
      } else if (u.pathname === '/hora') {          // o Kindle acerta o relógio por aqui (UTC)
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end(new Date().toISOString().slice(0, 19).replace('T', ' '));
      } else if (u.pathname === '/relogio.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(CLOCK_BOX));
      } else if (u.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          .end(`<h1>Painel do Kindle: ok</h1><img src="/painel.png${CFG.token ? '?t=' + CFG.token : ''}" style="max-width:100%;border:1px solid #ccc">`);
      } else res.writeHead(404).end();
    } catch (e) { console.error(e); res.writeHead(500).end(String(e.message)); }
  }).listen(CFG.port, () => console.log('painel na porta', CFG.port));
}
