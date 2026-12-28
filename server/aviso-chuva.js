// Avisa na Alexa quando começa a chover, disparando uma rotina do Voice Monkey.
// https://voicemonkey.io/docs/api/trigger
const CONFIRMA_MS = 2 * 60_000;   // a estação manda na hora quando muda: 2 min sem voltar a "seco" confirmam a chuva
const INTERVALO_MS = 30 * 60_000; // mínimo entre dois avisos
const RAW_CHUVA = 500;            // só avisa abaixo disto; a estação já marca chuva perto de 600
const RAW_SECO = 1000;            // placa seca de verdade; secando, ela oscila perto do limiar (~600) por horas
const ATRASO_MAX_MS = 5 * 60_000; // leitura reenviada depois de queda do Wi-Fi não vira aviso
const ESPERAS_MS = [5_000, 20_000];
const HORA_INICIO = 8, HORA_FIM = 20;   // avisa das 8h às 19h59, no fuso do painel
const TZ = process.env.TZ_PAINEL || 'America/Fortaleza';

const fmtHora = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' });
function noHorario(ms) {
  const h = +fmtHora.format(ms);
  return h >= HORA_INICIO && h < HORA_FIM;
}

const chovendo = l => l.chuva && (l.chuva_raw == null || l.chuva_raw < RAW_CHUVA);

// Depois de um aviso, só há chuva nova se a placa tiver secado por completo.
export function podeAvisar(db, dispositivo, agora = Date.now()) {
  if (!noHorario(agora)) return false;
  const ultimo = db.prepare('SELECT MAX(enviado_em) AS em FROM clima_avisos WHERE dispositivo = ?').get(dispositivo).em;
  if (ultimo === null) return true;
  if (agora - ultimo < INTERVALO_MS) return false;
  return db.prepare(`
    SELECT medido_em FROM clima_leituras
    WHERE dispositivo = ? AND chuva = 0 AND (chuva_raw IS NULL OR chuva_raw >= ?) ORDER BY id DESC LIMIT 20
  `).all(dispositivo, RAW_SECO).some(r => Date.parse(r.medido_em) > ultimo);
}

export async function dispararAlexa(esperas = ESPERAS_MS) {
  const token = process.env.VOICEMONKEY_TOKEN, device = process.env.VOICEMONKEY_DEVICE;
  if (!token || !device) return false;
  const url = process.env.VOICEMONKEY_URL || 'https://api-v3.voicemonkey.io/trigger';
  for (let i = 0; ; i++) {
    let erro, repetir = true;
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ device }),
        signal: AbortSignal.timeout(10_000),
      });
      if (r.ok) { console.log('alexa: aviso de chuva enviado'); return true; }
      erro = `${r.status} ${(await r.text()).slice(0, 200)}`;
      repetir = r.status >= 500;
    } catch (e) { erro = e.message; }
    console.error('alexa falhou:', erro);
    if (!repetir || i >= esperas.length) return false;
    await new Promise(ok => setTimeout(ok, esperas[i]));
  }
}

const pendentes = new Map();   // dispositivo → chuva aguardando confirmação

async function confirmar(db, dispositivo, disparar) {
  try {
    if (!podeAvisar(db, dispositivo)) return;
    const em = Date.now();
    if (await disparar()) db.prepare('INSERT INTO clima_avisos (dispositivo, enviado_em) VALUES (?, ?)').run(dispositivo, em);
  } catch (e) { console.error('aviso de chuva falhou:', e.message); }
  finally { pendentes.delete(dispositivo); }
}

// Chamar logo depois de gravar cada leitura, com ou sem chuva.
export function avisarChuva(db, leitura, disparar = dispararAlexa) {
  const { dispositivo } = leitura;
  if (dispositivo !== (process.env.CLIMA_DISPOSITIVO || 'quintal') || leitura.idade_s * 1000 > ATRASO_MAX_MS) return;
  const espera = pendentes.get(dispositivo);
  if (!chovendo(leitura)) {
    if (espera?.timer) { clearTimeout(espera.timer); pendentes.delete(dispositivo); }
  } else if (!espera) {
    const p = {};
    p.timer = setTimeout(() => { p.timer = null; confirmar(db, dispositivo, disparar); }, CONFIRMA_MS);
    p.timer.unref();
    pendentes.set(dispositivo, p);
  }
}
