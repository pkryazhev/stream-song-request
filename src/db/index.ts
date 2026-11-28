import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Локальное хранилище на node:sqlite (встроен в Node, без зависимостей).
 * Используется для очереди музыкальных заказов (см. db/musicQueue.ts) и
 * небольших настроек, которые нужно помнить между запусками (db/settings.ts).
 */

let db: DatabaseSync | undefined;

export function initDb(path: string): void {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  db = new DatabaseSync(path);

  db.exec(`
    CREATE TABLE IF NOT EXISTS song_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      external_id TEXT NOT NULL,
      play_uri TEXT NOT NULL,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      duration_sec INTEGER NOT NULL,
      requested_by_id TEXT NOT NULL,
      requested_by_login TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    );

    -- Треки дефолтного плейлиста (см. db/defaultTracks.ts): заполняется при
    -- старте, играется сверху вниз, проигранный трек удаляется.
    CREATE TABLE IF NOT EXISTS default_tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      play_uri TEXT NOT NULL,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      duration_sec INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS redemption_decisions (
      redemption_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      synced INTEGER NOT NULL DEFAULT 0
    );
  `);
  const columns = db.prepare('PRAGMA table_info(song_requests)').all() as { name: string }[];
  if (!columns.some((c) => c.name === 'redemption_json')) db.exec('ALTER TABLE song_requests ADD COLUMN redemption_json TEXT');
  db.exec(`CREATE INDEX IF NOT EXISTS song_requests_redemption_id
    ON song_requests (json_extract(redemption_json, '$.redemptionId'))`);
  // После сбоя плеер уже не воспроизводит предыдущий заказ. Сверка с Twitch
  // применит сохранённое решение или вернёт баллы за прерванный заказ.
  db.exec(`UPDATE song_requests SET status = 'done' WHERE status = 'playing' AND redemption_json IS NOT NULL`);
}

/** Доступ к общему инстансу БД для остальных модулей (db/musicQueue.ts и т.п.). */
export function getDb(): DatabaseSync {
  if (!db) {
    throw new Error('База данных не инициализирована — вызови initDb() при старте приложения.');
  }
  return db;
}
