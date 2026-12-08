import { db } from './db.js';
import { providers } from './providers/index.js';

const running = new Set();
const pending = new Map(); // searchId -> trigger de pedidos que chegaram durante uma execução

const upsert = db.prepare(`
  INSERT INTO listings (search_id, source, external_id, title, url, image, price, condo_fee, iptu,
                        area, bedrooms, bathrooms, parking, neighborhood, address)
  VALUES (:search_id, :source, :external_id, :title, :url, :image, :price, :condo_fee, :iptu,
          :area, :bedrooms, :bathrooms, :parking, :neighborhood, :address)
  ON CONFLICT (search_id, source, external_id) DO UPDATE SET
    title = excluded.title, url = excluded.url, image = excluded.image, price = excluded.price,
    condo_fee = excluded.condo_fee, iptu = excluded.iptu, area = excluded.area,
    bedrooms = excluded.bedrooms, bathrooms = excluded.bathrooms, parking = excluded.parking,
    neighborhood = excluded.neighborhood, address = excluded.address,
    last_seen = datetime('now'), active = 1
`);

const FILTER_FIELDS = ['city', 'state', 'business', 'property_type', 'min_price', 'max_price', 'min_bedrooms', 'use_total'];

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
        for (const { _unitTypes, ...item } of items) {
          upsert.run({ search_id: searchId, ...item });
        }
        db.exec('COMMIT');
        found += items.length;
        okProviders++;
        // Anúncios desta fonte que não apareceram nesta rodada saíram do ar.
        removed += Number(
          db
            .prepare(
              `UPDATE listings SET active = 0
               WHERE search_id = ? AND source = ? AND active = 1 AND last_seen < ?`
            )
            .run(searchId, name, startedAt).changes
        );
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        errors.push(`${name}: ${err.message}`);
        console.error(`[search ${searchId}] ${name} falhou:`, err.message);
      }
    }

    const newCount = db
      .prepare('SELECT COUNT(*) AS n FROM listings WHERE search_id = ? AND first_seen >= ?')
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
