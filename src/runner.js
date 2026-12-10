import { db } from './db.js';
import { providers } from './providers/index.js';
import { geocodePending } from './geocode.js';

// A paginação dos portais perde alguns itens a cada busca (uns 2% no VivaReal), e
// itens diferentes a cada vez: um anúncio só saiu do ar depois de faltar estas
// execuções seguidas.
const MISSES_TO_REMOVE = 2;

const NO_LOCATION = { zip_code: null, portal_lat: null, portal_lon: null, portal_exact: 0 };

const running = new Set();
const pending = new Map(); // searchId -> trigger de pedidos que chegaram durante uma execução

const upsert = db.prepare(`
  INSERT INTO listings (search_id, source, external_id, title, url, image, price, condo_fee, iptu,
                        area, bedrooms, bathrooms, parking, neighborhood, address, features,
                        zip_code, portal_lat, portal_lon, portal_exact)
  VALUES (:search_id, :source, :external_id, :title, :url, :image, :price, :condo_fee, :iptu,
          :area, :bedrooms, :bathrooms, :parking, :neighborhood, :address, :features,
          :zip_code, :portal_lat, :portal_lon, :portal_exact)
  ON CONFLICT (search_id, source, external_id) DO UPDATE SET
    -- Localização mudou no portal: resolve de novo (geocode.js). Os valores à direita são os antigos.
    geo_precision = CASE WHEN zip_code IS excluded.zip_code AND portal_lat IS excluded.portal_lat
                          AND portal_lon IS excluded.portal_lon AND portal_exact IS excluded.portal_exact
                         THEN geo_precision END,
    zip_code = excluded.zip_code, portal_lat = excluded.portal_lat, portal_lon = excluded.portal_lon,
    portal_exact = excluded.portal_exact,
    title = excluded.title, url = excluded.url, image = excluded.image, price = excluded.price,
    condo_fee = excluded.condo_fee, iptu = excluded.iptu, area = excluded.area,
    bedrooms = excluded.bedrooms, bathrooms = excluded.bathrooms, parking = excluded.parking,
    neighborhood = excluded.neighborhood, address = excluded.address, features = excluded.features,
    last_seen = datetime('now'), active = 1, misses = 0
`);

// O mesmo imóvel anunciado em mais de um portal. Precisa ter o mesmo preço e quartos,
// área com até 3 m² de diferença (cada portal mede de um jeito) e mais uma confirmação:
// mesmo condomínio, mesmo IPTU ou mesmo bairro (e condomínio diferente desfaz o par). Só preço + área dá falso positivo
// (apartamentos-padrão de 2 quartos e 50 m² se repetem em bairros diferentes).
// A cópia aponta para o anúncio ativo da fonte de maior prioridade (ordem de `providers`).
const rank = Object.fromEntries(Object.keys(providers).map((name, i) => [name, i]));
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const near = (a, b, tol) => a != null && b != null && Math.abs(a - b) <= tol;

function isSameProperty(a, b) {
  if (a.price == null || a.price !== b.price || a.bedrooms !== b.bedrooms) return false;
  if (!near(a.area, b.area, 3)) return false;
  // Condomínio informado nos dois e diferente: são unidades diferentes.
  if (a.condo_fee != null && b.condo_fee != null && !near(a.condo_fee, b.condo_fee, 5)) return false;
  return (
    near(a.condo_fee, b.condo_fee, 5) ||
    near(a.iptu, b.iptu, 24) || // anual: R$ 2/mês de tolerância
    (a.neighborhood && norm(a.neighborhood) === norm(b.neighborhood))
  );
}

const selectForDedupe = db.prepare(
  `SELECT id, source, active, price, bedrooms, area, condo_fee, iptu, neighborhood, duplicate_of
   FROM listings WHERE search_id = ?`
);
const setDuplicate = db.prepare('UPDATE listings SET duplicate_of = ? WHERE id = ?');

function dedupe(searchId) {
  const rows = selectForDedupe.all(searchId);
  const r = (l) => rank[l.source] ?? 999;
  db.exec('BEGIN');
  try {
    for (const l of rows) {
      const original = rows
        .filter((o) => o.active && r(o) < r(l) && isSameProperty(o, l))
        .sort((x, y) => Math.abs(x.area - l.area) - Math.abs(y.area - l.area) || x.id - y.id)[0];
      const dup = original?.id ?? null;
      if (dup !== l.duplicate_of) setDuplicate.run(dup, l.id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const FILTER_FIELDS = ['city', 'state', 'business', 'property_type', 'min_price', 'max_price', 'min_bedrooms', 'use_total', 'required_features'];

export async function runSearch(searchId, trigger = 'manual') {
  if (running.has(searchId)) {
    // A config pode ter mudado no meio: roda de novo assim que terminar.
    pending.set(searchId, trigger);
    return { queued: true };
  }
  const cfg = db.prepare('SELECT * FROM searches WHERE id = ?').get(searchId);
  if (!cfg) throw new Error('Configuração não encontrada');

  running.add(searchId);
  const t0 = Date.now();
  const startedAt = new Date(t0).toISOString().replace('T', ' ').slice(0, 19);
  const filters = Object.fromEntries(FILTER_FIELDS.map((f) => [f, cfg[f]]));
  filters.required_features = JSON.parse(cfg.required_features || '[]');
  const runId = Number(
    db
      .prepare('INSERT INTO runs (search_id, trigger, started_at, filters) VALUES (?, ?, ?, ?)')
      .run(searchId, trigger, startedAt, JSON.stringify(filters)).lastInsertRowid
  );

  let found = 0;
  let removed = 0;
  let okProviders = 0;
  const errors = [];
  try {
    for (const [name, provider] of Object.entries(providers)) {
      try {
        const items = await provider.search(cfg);
        db.exec('BEGIN');
        for (const item of items) {
          // Campos com "_" são auxiliares do provider e não vão para o banco.
          const row = Object.fromEntries(Object.entries(item).filter(([k]) => !k.startsWith('_')));
          upsert.run({ search_id: searchId, features: null, ...NO_LOCATION, ...row });
        }
        db.exec('COMMIT');
        found += items.length;
        okProviders++;
        if (items.truncated) {
          // Só veio o começo da lista: quem ficou de fora não necessariamente saiu do ar.
          console.warn(`[search ${searchId}] ${name}: busca cortada no limite de resultados, nada marcado como removido`);
          continue;
        }
        // Anúncios desta fonte que não apareceram nesta rodada.
        db.prepare(
          `UPDATE listings SET misses = misses + 1
           WHERE search_id = ? AND source = ? AND active = 1 AND last_seen < ?`
        ).run(searchId, name, startedAt);
        removed += Number(
          db
            .prepare(
              `UPDATE listings SET active = 0
               WHERE search_id = ? AND source = ? AND active = 1 AND last_seen < ? AND misses >= ?`
            )
            .run(searchId, name, startedAt, MISSES_TO_REMOVE).changes
        );
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        errors.push(`${name}: ${err.message}`);
        console.error(`[search ${searchId}] ${name} falhou:`, err.message);
      }
    }

    dedupe(searchId);
    const newCount = db
      .prepare('SELECT COUNT(*) AS n FROM listings WHERE search_id = ? AND first_seen >= ? AND duplicate_of IS NULL')
      .get(searchId, startedAt).n;
    const status = !errors.length ? 'success' : okProviders ? 'partial' : 'error';
    const error = errors.length ? errors.join(' | ') : null;

    db.prepare(
      `UPDATE runs SET status = ?, finished_at = datetime('now'), duration_ms = ?,
         found = ?, new_count = ?, removed_count = ?, error = ?
       WHERE id = ?`
    ).run(status, Date.now() - t0, found, newCount, removed, error, runId);
    db.prepare(`UPDATE searches SET last_run_at = datetime('now'), last_error = ? WHERE id = ?`).run(
      error,
      searchId
    );
    console.log(
      `[search ${searchId}] "${cfg.name}" (${trigger}): ${found} anúncios, ${newCount} novos, ${removed} saíram`
    );
    geocodePending(); // em segundo plano: posiciona no mapa os anúncios novos ou que mudaram
    return { runId, status, found, new: newCount, removed, errors };
  } catch (err) {
    // Falha inesperada (ex.: configuração excluída no meio da execução).
    try {
      db.prepare(
        `UPDATE runs SET status = 'error', finished_at = datetime('now'), duration_ms = ?, error = ? WHERE id = ?`
      ).run(Date.now() - t0, err.message, runId);
    } catch {}
    throw err;
  } finally {
    running.delete(searchId);
    if (pending.has(searchId)) {
      const next = pending.get(searchId);
      pending.delete(searchId);
      runSearch(searchId, next).catch(console.error);
    }
  }
}

export async function runAll(trigger = 'scheduled') {
  const ids = db.prepare('SELECT id FROM searches WHERE enabled = 1').all().map((r) => r.id);
  for (const id of ids) {
    await runSearch(id, trigger).catch((e) => console.error(e));
  }
}

export const isRunning = (id) => running.has(id);
