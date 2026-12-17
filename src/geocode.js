// Posição de cada anúncio no mapa (colunas lat, lon e geo_precision):
//   exact  – o portal informou o ponto do imóvel (QuintoAndar, ou VivaReal com o endereço liberado);
//   street – o VivaReal escondeu o endereço: o CEP (ViaCEP) dá a rua, o OpenStreetMap
//            (Nominatim) dá o traçado dela, e o pino vai para o ponto da rua mais perto do
//            ponto embaralhado do portal (ou para o meio da rua, quando não há ponto);
//   approx – não deu para achar a rua: fica o ponto embaralhado do portal (~250 m);
//   none   – sem localização nenhuma.
import { db } from './db.js';
import { fetchWithRetry } from './providers/http.js';
import { placeKey } from './providers/place.js';

// Política do Nominatim: no máximo 1 requisição por segundo e um User-Agent próprio.
const USER_AGENT = 'apartment-hunter/1.0 (self-hosted)';
const NOMINATIM_GAP_MS = 1100;
// Rua do CEP mais longe que isso do ponto do portal: a busca achou a rua errada.
const MAX_STREET_DISTANCE_M = 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

const cacheGet = db.prepare('SELECT value FROM geocache WHERE key = ?');
const cacheSet = db.prepare('INSERT OR REPLACE INTO geocache (key, value) VALUES (?, ?)');

// Erros (rede, HTTP) não vão para o cache: a próxima rodada tenta de novo.
async function cached(key, fn) {
  const row = cacheGet.get(key);
  if (row) return JSON.parse(row.value);
  const value = (await fn()) ?? null;
  cacheSet.run(key, JSON.stringify(value));
  return value;
}

async function getJson(url, headers = {}) {
  const res = await fetchWithRetry(globalThis, url, { headers: { 'User-Agent': USER_AGENT, ...headers } });
  if (!res.ok) throw new Error(`${new URL(url).host} respondeu HTTP ${res.status}`);
  return res.json();
}

function viaCep(cep) {
  return cached(`viacep:${cep}`, async () => {
    const d = await getJson(`https://viacep.com.br/ws/${cep}/json/`);
    // CEP geral da cidade (ex.: 13465-000) não tem logradouro.
    if (d.erro || !d.logradouro) return null;
    return { street: d.logradouro, city: d.localidade, state: d.uf };
  });
}

let lastNominatim = 0;
// Traçado da rua: lista de linhas, cada uma uma lista de [lon, lat].
function streetLines(street, city, state) {
  return cached(`osm-street:${norm(street)}|${norm(city)}|${norm(state)}`, async () => {
    const wait = lastNominatim + NOMINATIM_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastNominatim = Date.now();
    const params = new URLSearchParams({
      format: 'jsonv2', street, city, state, country: 'Brasil', countrycodes: 'br',
      limit: '10', polygon_geojson: '1', polygon_threshold: '0.00005',
    });
    const results = await getJson(`https://nominatim.openstreetmap.org/search?${params}`, { 'Accept-Language': 'pt-BR' });
    // Uma rua longa vem em vários trechos; pontos soltos (sem traçado) também servem.
    const lines = [];
    for (const r of results) {
      if (r.category !== 'highway') continue;
      const g = r.geojson;
      if (g?.type === 'LineString') lines.push(g.coordinates);
      else if (g?.type === 'MultiLineString') lines.push(...g.coordinates);
      else lines.push([[Number(r.lon), Number(r.lat)]]);
    }
    return lines.length ? lines : null;
  });
}

// Ponto das linhas mais perto de (lat, lon), numa projeção plana (basta na escala de uma cidade).
function nearestOnLines(lines, lat, lon) {
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110540;
  const toXY = ([x, y]) => [(x - lon) * kx, (y - lat) * ky];
  let best = null;
  const consider = (px, py) => {
    const d = Math.hypot(px, py);
    if (!best || d < best.d) best = { d, lat: lat + py / ky, lon: lon + px / kx };
  };
  for (const line of lines) {
    const pts = line.map(toXY);
    if (pts.length === 1) consider(...pts[0]);
    for (let i = 0; i + 1 < pts.length; i++) {
      const [ax, ay] = pts[i];
      const [bx, by] = pts[i + 1];
      const len2 = (bx - ax) ** 2 + (by - ay) ** 2;
      const t = len2 ? Math.max(0, Math.min(1, -(ax * (bx - ax) + ay * (by - ay)) / len2)) : 0;
      consider(ax + t * (bx - ax), ay + t * (by - ay));
    }
  }
  return best;
}

async function resolve(l) {
  if (l.portal_exact && l.portal_lat != null) return { lat: l.portal_lat, lon: l.portal_lon, precision: 'exact' };
  if (l.zip_code) {
    const cep = await viaCep(l.zip_code);
    if (cep && placeKey(cep.city) === placeKey(l.city)) {
      const lines = await streetLines(cep.street, cep.city, l.state);
      if (lines && l.portal_lat != null) {
        const p = nearestOnLines(lines, l.portal_lat, l.portal_lon);
        if (p.d <= MAX_STREET_DISTANCE_M) return { lat: p.lat, lon: p.lon, precision: 'street' };
      } else if (lines) {
        // Sem ponto do portal: o meio da rua (ponto do traçado mais perto do centro dela).
        const pts = lines.flat();
        const lon = pts.reduce((a, p) => a + p[0], 0) / pts.length;
        const lat = pts.reduce((a, p) => a + p[1], 0) / pts.length;
        const p = nearestOnLines(lines, lat, lon);
        return { lat: p.lat, lon: p.lon, precision: 'street' };
      }
    }
  }
  if (l.portal_lat != null) return { lat: l.portal_lat, lon: l.portal_lon, precision: 'approx' };
  return { lat: null, lon: null, precision: 'none' };
}

const selectPending = db.prepare(`
  SELECT l.id, l.zip_code, l.portal_lat, l.portal_lon, l.portal_exact, s.city, s.state
  FROM listings l JOIN searches s ON s.id = l.search_id
  WHERE l.active = 1 AND (l.geo_precision IS NULL
    -- 'none' com dado de localização: resolvido antes de o dado chegar; tenta de novo (o cache evita rede).
    OR (l.geo_precision = 'none' AND (l.zip_code IS NOT NULL OR l.portal_lat IS NOT NULL)))`);
// Só grava se a localização do anúncio não mudou enquanto era resolvida (uma busca pode
// ter atualizado o anúncio no meio); se mudou, a próxima volta do laço resolve de novo.
const saveLocation = db.prepare(`
  UPDATE listings SET lat = :lat, lon = :lon, geo_precision = :precision
  WHERE id = :id AND zip_code IS :zip_code AND portal_lat IS :portal_lat
    AND portal_lon IS :portal_lon AND portal_exact IS :portal_exact`);

let running = null;
let again = false;

// Resolve os anúncios ativos sem posição. Uma execução por vez; pedidos no meio
// fazem rodar de novo no fim (pode ter chegado anúncio novo).
export function geocodePending() {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      const pending = selectPending.all();
      if (!pending.length) continue;
      const count = { exact: 0, street: 0, approx: 0, none: 0, failed: 0 };
      for (const l of pending) {
        try {
          const r = await resolve(l);
          const { changes } = saveLocation.run({
            ...r, id: l.id, zip_code: l.zip_code, portal_lat: l.portal_lat, portal_lon: l.portal_lon, portal_exact: l.portal_exact,
          });
          if (changes) count[r.precision]++;
          else again = true;
        } catch (err) {
          count.failed++; // fica NULL e tenta de novo na próxima rodada
          console.error(`[geocode] anúncio ${l.id}: ${err.message}`);
        }
      }
      console.log(`[geocode] ${pending.length} anúncios:`, count);
    } while (again);
  })().finally(() => {
    running = null;
  });
  return running;
}
