import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, effectivePriceExpr, totalExpr, featuresOf, FEATURES, FEATURE_GROUPS } from './db.js';
import { runSearch, runAll, isRunning } from './runner.js';

const PORT = Number(process.env.PORT || 3000);
const INTERVAL_MINUTES = Number(process.env.INTERVAL_MINUTES || 60);
const { BASIC_AUTH_USER, BASIC_AUTH_PASS } = process.env;

const app = express();
app.use(express.json());

// Autenticação básica opcional (recomendado ao expor no servidor).
if (BASIC_AUTH_USER && BASIC_AUTH_PASS) {
  const expected = 'Basic ' + Buffer.from(`${BASIC_AUTH_USER}:${BASIC_AUTH_PASS}`).toString('base64');
  app.use((req, res, next) => {
    if (req.headers.authorization === expected) return next();
    res.set('WWW-Authenticate', 'Basic realm="apartment-hunter"').status(401).send('Auth required');
  });
}

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
app.use(express.static(path.join(ROOT, 'public')));
// Mapa (aba 🗺️): Leaflet servido daqui, sem depender de CDN.
app.use('/vendor/leaflet', express.static(path.join(ROOT, 'node_modules/leaflet/dist')));
app.use('/vendor/markercluster', express.static(path.join(ROOT, 'node_modules/leaflet.markercluster/dist')));

const FIELDS = ['name', 'city', 'state', 'min_price', 'max_price', 'business', 'property_type', 'min_bedrooms', 'enabled', 'use_total', 'required_features'];

function parseSearch(body) {
  const s = {};
  for (const f of FIELDS) if (body[f] !== undefined) s[f] = body[f] === '' ? null : body[f];
  for (const f of ['min_price', 'max_price', 'min_bedrooms']) if (s[f] != null) s[f] = Number(s[f]);
  for (const f of ['enabled', 'use_total']) if (s[f] !== undefined) s[f] = s[f] && s[f] !== '0' ? 1 : 0;
  if (s.business && !['RENTAL', 'SALE'].includes(s.business)) throw new Error('business inválido');
  if (s.property_type && !['APARTMENT', 'HOME', 'ANY'].includes(s.property_type)) throw new Error('property_type inválido');
  if (s.required_features !== undefined) {
    const list = Array.isArray(s.required_features) ? s.required_features : [];
    const unknown = list.filter((f) => !FEATURES[f]);
    if (unknown.length) throw new Error(`característica desconhecida: ${unknown.join(', ')}`);
    s.required_features = list.length ? JSON.stringify([...new Set(list)]) : null;
  }
  return s;
}

// Anúncios que respeitam os filtros ATUAIS da configuração (que pode ter sido
// editada depois que os anúncios foram salvos).
const matchesSearch = (l, s) => `
  ${l}.duplicate_of IS NULL
  AND (${s}.min_price IS NULL OR ${l}.price IS NULL OR ${effectivePriceExpr(l, s)} >= ${s}.min_price)
  AND (${s}.max_price IS NULL OR ${l}.price IS NULL OR ${effectivePriceExpr(l, s)} <= ${s}.max_price)
  AND (${s}.min_bedrooms IS NULL OR COALESCE(${l}.bedrooms, 0) >= ${s}.min_bedrooms)
  AND (${s}.required_features IS NULL OR NOT EXISTS (
    SELECT 1 FROM json_each(${s}.required_features) r
    WHERE r.value NOT IN (SELECT value FROM json_each(${featuresOf(l)}))))`;

const searchWithStats = `
  SELECT s.*,
    (SELECT COUNT(*) FROM listings l WHERE l.search_id = s.id AND l.active = 1 AND l.hidden = 0
       AND ${matchesSearch('l', 's')}) AS total,
    (SELECT COUNT(*) FROM listings l WHERE l.search_id = s.id AND l.active = 1 AND l.hidden = 0 AND l.seen = 0
       AND ${matchesSearch('l', 's')}) AS unseen
  FROM searches s`;

const outSearch = (s) => s && { ...s, required_features: JSON.parse(s.required_features || '[]') };
const withRunning = (s) => s && { ...outSearch(s), running: isRunning(s.id) };

// ---- Configurações de busca ----
app.get('/api/searches', (req, res) => {
  res.json(db.prepare(`${searchWithStats} ORDER BY s.id`).all().map(withRunning));
});

app.get('/api/searches/:id', (req, res) => {
  const s = db.prepare(`${searchWithStats} WHERE s.id = ?`).get(req.params.id);
  s ? res.json(withRunning(s)) : res.status(404).json({ error: 'not found' });
});

app.post('/api/searches', (req, res) => {
  try {
    const s = parseSearch(req.body);
    if (!s.name || !s.city) return res.status(400).json({ error: 'name e city são obrigatórios' });
    const cols = Object.keys(s);
    const { lastInsertRowid } = db
      .prepare(`INSERT INTO searches (${cols.join(',')}) VALUES (${cols.map((c) => ':' + c).join(',')})`)
      .run(s);
    runSearch(Number(lastInsertRowid), 'created').catch(console.error); // primeira busca imediata
    res.status(201).json(outSearch(db.prepare('SELECT * FROM searches WHERE id = ?').get(lastInsertRowid)));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/searches/:id', (req, res) => {
  try {
    const s = parseSearch(req.body);
    const cols = Object.keys(s);
    if (!cols.length) return res.status(400).json({ error: 'nada para atualizar' });
    db.prepare(`UPDATE searches SET ${cols.map((c) => `${c} = :${c}`).join(',')} WHERE id = :id`).run({
      ...s,
      id: Number(req.params.id),
    });
    // Filtros mudaram: busca de novo para trazer o que agora entra na faixa.
    // As características só mudam o que é exibido: não precisa buscar de novo.
    if (cols.some((c) => !['name', 'enabled', 'required_features'].includes(c))) {
      runSearch(Number(req.params.id), 'edited').catch(console.error);
    }
    res.json(outSearch(db.prepare('SELECT * FROM searches WHERE id = ?').get(req.params.id)));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/searches/:id', (req, res) => {
  db.prepare('DELETE FROM searches WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

app.post('/api/searches/:id/run', async (req, res) => {
  try {
    res.json(await runSearch(Number(req.params.id), 'manual'));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Histórico de execuções da configuração (mais recentes primeiro).
app.get('/api/searches/:id/runs', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 500);
  const rows = db
    .prepare('SELECT * FROM runs WHERE search_id = ? ORDER BY id DESC LIMIT ?')
    .all(Number(req.params.id), limit)
    .map((r) => ({ ...r, filters: r.filters ? JSON.parse(r.filters) : null }));
  res.json(rows);
});

app.post('/api/searches/:id/mark-all-seen', (req, res) => {
  db.prepare('UPDATE listings SET seen = 1 WHERE search_id = ?').run(req.params.id);
  res.status(204).end();
});

// ---- Anúncios ----
const SORTS = {
  newest: 'l.first_seen DESC',
  price_asc: 'l.price ASC',
  price_desc: 'l.price DESC',
  total_asc: `${totalExpr('l')} ASC`,
  area_desc: 'l.area DESC',
};

// Posição no mapa: a mais precisa entre o anúncio e as cópias dele em outros portais
// (ex.: o QuintoAndar tem o ponto exato de um imóvel que o VivaReal esconde).
// Sem posição: [null, null, precisão] (none) ou NULL (ainda não resolvida).
const bestLocation = (l) => `
  COALESCE(
    (SELECT json_array(d.lat, d.lon, d.geo_precision) FROM listings d
     WHERE (d.id = ${l}.id OR d.duplicate_of = ${l}.id) AND d.lat IS NOT NULL
     ORDER BY CASE d.geo_precision WHEN 'exact' THEN 0 WHEN 'street' THEN 1 ELSE 2 END, d.id = ${l}.id DESC
     LIMIT 1),
    CASE WHEN ${l}.geo_precision IS NOT NULL THEN json_array(NULL, NULL, ${l}.geo_precision) END)`;

app.get('/api/searches/:id/listings', (req, res) => {
  const where = ['l.search_id = :id', matchesSearch('l', 's')];
  const { filter = 'active', sort = 'newest' } = req.query;
  if (filter === 'active') where.push('active = 1 AND hidden = 0');
  if (filter === 'unseen') where.push('active = 1 AND hidden = 0 AND seen = 0');
  if (filter === 'favorites') where.push('favorite = 1');
  if (filter === 'hidden') where.push('hidden = 1');
  if (filter === 'inactive') where.push('active = 0');
  const rows = db
    .prepare(
      `SELECT l.*, ${featuresOf('l')} AS all_features, ${bestLocation('l')} AS geo
       FROM listings l JOIN searches s ON s.id = l.search_id
       WHERE ${where.join(' AND ')} ORDER BY ${SORTS[sort] || SORTS.newest}`
    )
    .all({ id: Number(req.params.id) })
    .map(({ features, all_features, geo, ...l }) => {
      const [map_lat, map_lon, map_precision] = geo ? JSON.parse(geo) : [null, null, null];
      return { ...l, features: JSON.parse(all_features || '[]'), map_lat, map_lon, map_precision };
    });
  res.json(rows);
});

app.get('/api/listings/:id', (req, res) => {
  const l = db.prepare('SELECT * FROM listings WHERE id = ?').get(req.params.id);
  l ? res.json(l) : res.status(404).json({ error: 'not found' });
});

app.patch('/api/listings/:id', (req, res) => {
  const allowed = ['seen', 'favorite', 'hidden'];
  const set = Object.fromEntries(
    Object.entries(req.body).filter(([k]) => allowed.includes(k)).map(([k, v]) => [k, v ? 1 : 0])
  );
  const cols = Object.keys(set);
  if (!cols.length) return res.status(400).json({ error: 'nada para atualizar' });
  db.prepare(`UPDATE listings SET ${cols.map((c) => `${c} = :${c}`).join(',')} WHERE id = :id`).run({
    ...set,
    id: Number(req.params.id),
  });
  res.json(db.prepare('SELECT * FROM listings WHERE id = ?').get(req.params.id));
});

app.get('/api/features', (req, res) => res.json({ groups: FEATURE_GROUPS, features: FEATURES }));

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`apartment-hunter rodando em http://localhost:${PORT} (busca a cada ${INTERVAL_MINUTES} min)`);
  runAll('startup'); // cada busca termina posicionando no mapa o que falta (geocode.js)
  setInterval(() => runAll('scheduled'), INTERVAL_MINUTES * 60 * 1000);
});
