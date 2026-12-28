// Avisa na Alexa quando começa a chover, disparando uma rotina do Voice Monkey.
// https://voicemonkey.io/docs/api/trigger
const SECO_MS = 30 * 60_000;     // o sensor oscila perto do limiar: só é chuva nova após 30 min sem chuva
const ATRASO_MAX_MS = 5 * 60_000; // leitura reenviada depois de queda do Wi-Fi não vira aviso
const ESPERAS_MS = [5_000, 20_000];
const HORA_INICIO = 8, HORA_FIM = 20;   // avisa das 8h às 19h59, no fuso do painel
const TZ = process.env.TZ_PAINEL || 'America/Fortaleza';

const fmtHora = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' });
function noHorario(ms) {
  const h = +fmtHora.format(ms);
  return h >= HORA_INICIO && h < HORA_FIM;
}

const atrasada = r => Date.parse(r.recebido_em) - Date.parse(r.medido_em) > ATRASO_MAX_MS;

// `anteriores`: leituras com chuva já gravadas, sem a atual
export function comecouChuva(leitura, anteriores, agora = Date.now()) {
  if (!leitura.chuva || leitura.idade_s * 1000 > ATRASO_MAX_MS) return false;
  if (!noHorario(agora)) return false;
  // chuva fora do horário não foi avisada: se continuar às 8h, o aviso sai nessa hora
  return !anteriores.some(r => !atrasada(r) && noHorario(Date.parse(r.recebido_em)) && agora - Date.parse(r.medido_em) < SECO_MS);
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

// Chamar logo depois de gravar a leitura. Nunca lança: a resposta à estação já foi enviada.
export function avisarChuva(db, leitura) {
  try {
    if (!leitura.chuva || leitura.dispositivo !== (process.env.CLIMA_DISPOSITIVO || 'quintal')) return;
    const anteriores = db.prepare(`
      SELECT medido_em, recebido_em FROM clima_leituras
      WHERE dispositivo = ? AND chuva = 1 ORDER BY id DESC LIMIT 200 OFFSET 1
    `).all(leitura.dispositivo);
    if (comecouChuva(leitura, anteriores)) dispararAlexa();
  } catch (e) { console.error('aviso de chuva falhou:', e.message); }
}
