import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import SqliteDatabase from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type AppDatabase } from '../../src/db/connection.js';
import { migrateToLatest } from '../../src/db/migrate.js';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Runs the command as its own process: what reaches stdout is the point. */
function backup(env: Record<string, string>, args: string[] = ['stdout']) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/backup.ts', ...args], {
    cwd: backend,
    // No SESSION_SECRET: a backup job does not need one.
    env: { PATH: process.env.PATH, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
}

describe('backup.js stdout', () => {
  let dataDir: string;
  let db: AppDatabase | null;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'pp-backup-'));
    db = null;
  });

  afterEach(async () => {
    await db?.destroy();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('writes a valid copy, with what is still in the WAL, while the app has it open', async () => {
    db = await createDatabase({
      dialect: 'sqlite',
      filename: path.join(dataDir, 'prints-portal.db'),
    });
    await migrateToLatest(db);
    await db
      .insertInto('customers')
      .values({
        customer_folder: 'Koen',
        no_billing: 0,
        seen_at: null,
        updated_at: '2026-10-05T12:00:00.000Z',
      })
      .execute();

    const result = backup({ DATA_DIR: dataDir });
    expect(result.stderr.toString()).toBe('');
    expect(result.status).toBe(0);

    const file = path.join(dataDir, 'copy.db');
    await writeFile(file, result.stdout);
    const copy = new SqliteDatabase(file);
    try {
      expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(copy.prepare('select customer_folder from customers').pluck().all()).toEqual(['Koen']);
    } finally {
      copy.close();
    }
  }, 30_000);

  it.each([
    ['the database does not exist', {}, ['stdout'], 1, 'unable to open database file'],
    [
      'the database is not SQLite',
      { DATABASE_URL: 'postgres://u:secret@db/pp' },
      ['stdout'],
      1,
      'not an SQLite file',
    ],
    ['it gets an argument', {}, ['stdout', 'out.db'], 2, 'no arguments'],
  ])(
    'fails with nothing on stdout when %s',
    (_name, env, args, code, message) => {
      const result = backup({ DATA_DIR: dataDir, ...env }, args);
      expect(result.status).toBe(code);
      expect(result.stdout).toHaveLength(0);
      expect(result.stderr.toString()).toContain(message);
      expect(result.stderr.toString()).not.toContain('secret');
    },
    30_000,
  );
});
