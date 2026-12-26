/**
 * Writes a consistent copy of the SQLite database to stdout, also while the app runs.
 *
 *   node backend/dist/cli/backup.js > prints-portal.db          (in the image)
 *   npx tsx backend/src/cli/backup.ts > prints-portal.db        (development)
 *
 * Reads DATABASE_URL and DATA_DIR only. Nothing but the database goes to stdout;
 * messages go to stderr and any error gives a non-zero exit code. There is no npm
 * script on purpose: npm prints its own lines to stdout.
 *
 * The whole copy is held in memory. invoices/ and branding/ are plain files in
 * DATA_DIR and are not in it.
 */
import SqliteDatabase from 'better-sqlite3';
import { readDatabaseTarget } from '../config/config.js';

function readCopy(): Buffer {
  const target = readDatabaseTarget(process.env);
  if (target.dialect !== 'sqlite') {
    throw new Error(
      `the database is ${target.dialect}, not SQLite; use that server's own dump tool`,
    );
  }
  if (target.filename === ':memory:') throw new Error('an in-memory database cannot be backed up');

  const database = new SqliteDatabase(target.filename, { readonly: true, fileMustExist: true });
  try {
    return database.serialize();
  } finally {
    database.close();
  }
}

function writeToStdout(data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    // A reader that goes away (EPIPE) or a full disk must not pass for a backup.
    process.stdout.once('error', reject);
    process.stdout.write(data, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function main(args: readonly string[]): Promise<void> {
  if (args.length > 0)
    throw new Error('this command takes no arguments; redirect stdout to a file');
  if (process.stdout.isTTY) throw new Error('stdout is a terminal; redirect it to a file');
  await writeToStdout(readCopy());
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(`backup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
