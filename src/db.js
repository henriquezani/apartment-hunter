import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR || path.resolve('data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'apartments.db'));

// Características que os providers devolvem em `features`, normalizadas a partir dos
// campos dos portais (VivaReal: amenities; QuintoAndar: amenities, installations e
// isFurnished). Só entram as que fazem sentido filtrar; o mapeamento fica em cada provider.
// O formulário de configuração mostra uma caixa por item, agrupadas por `group`.
export const FEATURE_GROUPS = ['Móveis e eletros', 'Apartamento', 'Condomínio'];
export const FEATURES = {
  armarios_cozinha: { label: 'Armários na cozinha', group: 'Móveis e eletros' },
  armarios_quarto: { label: 'Armários no quarto / closet', group: 'Móveis e eletros' },
  armarios_banheiro: { label: 'Armários no banheiro', group: 'Móveis e eletros' },
  mobiliado: { label: 'Mobiliado', group: 'Móveis e eletros' },
  eletrodomesticos: { label: 'Eletrodomésticos inclusos', group: 'Móveis e eletros' },
  ar_condicionado: { label: 'Ar-condicionado', group: 'Apartamento' },
  varanda: { label: 'Varanda', group: 'Apartamento' },
  varanda_gourmet: { label: 'Varanda gourmet / churrasqueira', group: 'Apartamento' },
  cozinha_americana: { label: 'Cozinha americana', group: 'Apartamento' },
  area_servico: { label: 'Área de serviço', group: 'Apartamento' },
  aceita_pets: { label: 'Aceita pets', group: 'Apartamento' },
  piscina: { label: 'Piscina', group: 'Condomínio' },
  academia: { label: 'Academia', group: 'Condomínio' },
  elevador: { label: 'Elevador', group: 'Condomínio' },
  churrasqueira: { label: 'Churrasqueira', group: 'Condomínio' },
  espaco_gourmet: { label: 'Espaço gourmet', group: 'Condomínio' },
  salao_festas: { label: 'Salão de festas', group: 'Condomínio' },
  playground: { label: 'Playground', group: 'Condomínio' },
  quadra: { label: 'Quadra esportiva', group: 'Condomínio' },
  lavanderia: { label: 'Lavanderia', group: 'Condomínio' },
  portaria_24h: { label: 'Portaria 24h', group: 'Condomínio' },
};

// Etiquetas de um anúncio somadas às das cópias escondidas dele em outros portais
// (um portal pode informar os armários e o outro não).
export const featuresOf = (l) =>
  `(SELECT json_group_array(DISTINCT f.value) FROM listings d, json_each(COALESCE(d.features, '[]')) f
    WHERE d.id = ${l}.id OR d.duplicate_of = ${l}.id)`;

// Custo mensal total de um anúncio: aluguel + condomínio + IPTU (anual / 12).
export const totalExpr = (l) =>
  `(COALESCE(${l}.price, 0) + COALESCE(${l}.condo_fee, 0) + ROUND(COALESCE(${l}.iptu, 0) / 12.0))`;
// Preço usado nos filtros: o total quando a configuração pede, senão só o aluguel/venda.
export const effectivePriceExpr = (l, s) =>
  `(CASE WHEN ${s}.use_total = 1 AND ${l}.price IS NOT NULL THEN ${totalExpr(l)} ELSE ${l}.price END)`;

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS searches (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    city          TEXT NOT NULL,
    state         TEXT NOT NULL DEFAULT 'São Paulo',
    min_price     INTEGER,
    max_price     INTEGER,
    business      TEXT NOT NULL DEFAULT 'RENTAL',     -- RENTAL | SALE
    property_type TEXT NOT NULL DEFAULT 'APARTMENT',  -- APARTMENT | HOME | ANY
    min_bedrooms  INTEGER,
    enabled       INTEGER NOT NULL DEFAULT 1,
    last_run_at   TEXT,
    last_error    TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS listings (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    search_id    INTEGER NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
    source       TEXT NOT NULL,
    external_id  TEXT NOT NULL,
    title        TEXT,
    url          TEXT,
    image        TEXT,
    price        INTEGER,
    condo_fee    INTEGER,
    iptu         INTEGER,
    area         INTEGER,
    bedrooms     INTEGER,
    bathrooms    INTEGER,
    parking      INTEGER,
    neighborhood TEXT,
    address      TEXT,
    first_seen   TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen    TEXT NOT NULL DEFAULT (datetime('now')),
    active       INTEGER NOT NULL DEFAULT 1,
    seen         INTEGER NOT NULL DEFAULT 0,
    favorite     INTEGER NOT NULL DEFAULT 0,
    hidden       INTEGER NOT NULL DEFAULT 0,
    UNIQUE (search_id, source, external_id)
  );

  CREATE INDEX IF NOT EXISTS idx_listings_search ON listings(search_id);

  -- Histórico de execuções de cada configuração.
  CREATE TABLE IF NOT EXISTS runs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    search_id     INTEGER NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
    trigger       TEXT NOT NULL,                     -- scheduled | manual | created | edited | startup
    status        TEXT NOT NULL DEFAULT 'running',   -- running | success | partial | error
    started_at    TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at   TEXT,
    duration_ms   INTEGER,
    filters       TEXT,                              -- JSON com os filtros usados nesta execução
    found         INTEGER NOT NULL DEFAULT 0,        -- anúncios encontrados
    new_count     INTEGER NOT NULL DEFAULT 0,        -- anúncios que apareceram pela primeira vez
    removed_count INTEGER NOT NULL DEFAULT 0,        -- anúncios que saíram do ar
    error         TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_runs_search ON runs(search_id, started_at DESC);

  -- Execuções que ficaram "running" porque o processo caiu no meio.
  UPDATE runs SET status = 'error', error = 'Interrompida (servidor reiniciado)', finished_at = datetime('now')
  WHERE status = 'running';
`);

// Migrações de colunas adicionadas depois.
const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
if (!hasColumn('searches', 'use_total')) {
  // 1 = a faixa de preço vale para aluguel + condomínio + IPTU mensal.
  db.exec('ALTER TABLE searches ADD COLUMN use_total INTEGER NOT NULL DEFAULT 0');
}
if (!hasColumn('listings', 'features')) {
  // JSON com etiquetas normalizadas que o portal informa (ver FEATURES abaixo).
  db.exec('ALTER TABLE listings ADD COLUMN features TEXT');
}
if (!hasColumn('searches', 'required_features')) {
  // JSON com as características (chaves de FEATURES) que o anúncio precisa ter TODAS.
  db.exec('ALTER TABLE searches ADD COLUMN required_features TEXT');
}
if (!hasColumn('listings', 'misses')) {
  // Execuções seguidas em que o anúncio não veio da sua fonte (ver runner).
  db.exec('ALTER TABLE listings ADD COLUMN misses INTEGER NOT NULL DEFAULT 0');
}
if (!hasColumn('listings', 'geo_precision')) {
  // Localização. portal_*: o que o portal informou (portal_exact = 0 quando ele
  // embaralha o ponto de propósito). lat/lon/geo_precision: posição usada no mapa,
  // resolvida por geocode.js; geo_precision NULL = ainda não resolvida.
  db.exec(`
    ALTER TABLE listings ADD COLUMN zip_code TEXT;
    ALTER TABLE listings ADD COLUMN portal_lat REAL;
    ALTER TABLE listings ADD COLUMN portal_lon REAL;
    ALTER TABLE listings ADD COLUMN portal_exact INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE listings ADD COLUMN lat REAL;
    ALTER TABLE listings ADD COLUMN lon REAL;
    ALTER TABLE listings ADD COLUMN geo_precision TEXT; -- exact | street | approx | none
  `);
}
// Respostas do ViaCEP e do Nominatim (inclusive as vazias), para não repetir consultas.
db.exec(`CREATE TABLE IF NOT EXISTS geocache (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
if (hasColumn('searches', 'furniture')) {
  // Substituída por required_features (versão de um campo só, de 08/12/2026).
  db.exec(`UPDATE searches SET required_features = CASE furniture
             WHEN 'kitchen' THEN '["armarios_cozinha"]'
             WHEN 'cabinets' THEN '["armarios_cozinha"]'
             WHEN 'furnished' THEN '["mobiliado"]' END
           WHERE furniture IS NOT NULL AND required_features IS NULL`);
  db.exec('ALTER TABLE searches DROP COLUMN furniture');
}
if (!hasColumn('listings', 'duplicate_of')) {
  // Id do anúncio (de outra fonte) do qual este é cópia; cópias ficam fora das listas.
  db.exec('ALTER TABLE listings ADD COLUMN duplicate_of INTEGER');
}
