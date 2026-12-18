/**
 * settings 表操作
 */

import { readModelProfiles, saveModelProfiles } from '../model-profiles';
import { getDb } from '../sqlite-adapter';
import { nowIso, parseUnknownJson, stringifyJson } from '../helpers';

export function readSmartEditSettings(): unknown {
  const row = getDb().prepare("SELECT value_json FROM settings WHERE key = 'smartEdit'").get() as { value_json: string } | undefined;
  return parseUnknownJson(row?.value_json);
}

export function listSettings(): Partial<Record<string, unknown>> {
  const db = getDb();
  const rows = db.prepare('SELECT key, value_json FROM settings').all() as Array<{
    key: string;
    value_json: string;
  }>;
  const settings: Partial<Record<string, unknown>> = {};
  for (const row of rows) {
    settings[row.key] = parseUnknownJson(row.value_json);
  }
  const legacy = 'modelProfiles' in settings ? settings.modelProfiles ?? null : undefined;
  settings.modelProfiles = readModelProfiles(db, legacy);
  return settings;
}

export function saveSetting(key: string, value: unknown): void {
  const db = getDb();
  if (key === 'modelProfiles') return saveModelProfiles(db, value);
  db.prepare(`
    INSERT OR REPLACE INTO settings (key, value_json, updated_at)
    VALUES (?, ?, ?)
  `).run(key, stringifyJson(value), nowIso());
}
