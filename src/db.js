import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR || path.resolve('data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'apartments.db'));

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
