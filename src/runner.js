import { db } from './db.js';
import { providers } from './providers/index.js';

const running = new Set();
const pending = new Set(); // pedidos que chegaram durante uma execução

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

export async function runSearch(searchId) {
  if (running.has(searchId)) {
    // A config pode ter mudado no meio: roda de novo assim que terminar.
    pending.add(searchId);
    return { queued: true };
  }
  const cfg = db.prepare('SELECT * FROM searches WHERE id = ?').get(searchId);
  if (!cfg) throw new Error('Configuração não encontrada');

  running.add(searchId);
  const startedAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
  let found = 0;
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
        // Anúncios desta fonte que não apareceram nesta rodada saíram do ar.
        db.prepare(
          `UPDATE listings SET active = 0 WHERE search_id = ? AND source = ? AND last_seen < ?`
        ).run(searchId, name, startedAt);
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        errors.push(`${name}: ${err.message}`);
        console.error(`[search ${searchId}] ${name} falhou:`, err.message);
      }
    }
    db.prepare(`UPDATE searches SET last_run_at = datetime('now'), last_error = ? WHERE id = ?`).run(
      errors.length ? errors.join(' | ') : null,
      searchId
    );
    console.log(`[search ${searchId}] "${cfg.name}": ${found} anúncios`);
    return { found, errors };
  } finally {
    running.delete(searchId);
    if (pending.delete(searchId)) runSearch(searchId).catch(console.error);
  }
}

export async function runAll() {
  const ids = db.prepare('SELECT id FROM searches WHERE enabled = 1').all().map((r) => r.id);
  for (const id of ids) {
    await runSearch(id).catch((e) => console.error(e));
  }
}

export const isRunning = (id) => running.has(id);
