import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { pingDatabase, type AppDatabase } from '../db/connection.js';
import { isMigrated } from '../db/migrate.js';

export type CheckStatus = 'up' | 'down';

export interface HealthReport {
  /** ok: everything up; degraded: optional parts down; error: the database is down. */
  status: 'ok' | 'degraded' | 'error';
  checks: {
    database: { status: CheckStatus };
    printsRoot: { status: CheckStatus };
  };
}

export interface HealthDependencies {
  db: AppDatabase;
  printsRoot: string;
  /** Whether the folder is empty while it should not be (Indexer.rootLooksUnmounted). */
  rootLooksUnmounted: () => Promise<boolean>;
  /** Receives failure details; the public response carries statuses only. */
  onProblem?: (check: string, error: unknown) => void;
}

export async function checkHealth(deps: HealthDependencies): Promise<HealthReport> {
  const [database, folder] = await Promise.all([
    checkDatabase(deps),
    checkPrintsRoot(deps.printsRoot, deps.onProblem),
  ]);
  // Only the database knows whether an empty folder is a problem, so it has to be up.
  const printsRoot =
    database === 'up' && folder === 'up' ? await checkPrintsRootContents(deps) : folder;

  const status = database === 'down' ? 'error' : printsRoot === 'down' ? 'degraded' : 'ok';
  return { status, checks: { database: { status: database }, printsRoot: { status: printsRoot } } };
}

/**
 * Ready for traffic: the database answers and every migration is applied.
 * The prints folder does not count; without it the portal still works.
 */
export async function checkReady(
  deps: Pick<HealthDependencies, 'db' | 'onProblem'>,
): Promise<boolean> {
  if ((await checkDatabase(deps)) === 'down') return false;
  try {
    if (await isMigrated(deps.db)) return true;
    deps.onProblem?.('migrations', new Error('database migrations are pending'));
  } catch (error) {
    deps.onProblem?.('migrations', error);
  }
  return false;
}

async function checkDatabase({
  db,
  onProblem,
}: Pick<HealthDependencies, 'db' | 'onProblem'>): Promise<CheckStatus> {
  try {
    if (await pingDatabase(db)) return 'up';
    onProblem?.('database', new Error('database did not answer in time'));
  } catch (error) {
    onProblem?.('database', error);
  }
  return 'down';
}

async function checkPrintsRoot(
  printsRoot: string,
  onProblem: HealthDependencies['onProblem'],
): Promise<CheckStatus> {
  try {
    const info = await stat(printsRoot);
    if (!info.isDirectory()) throw new Error(`${printsRoot} is not a directory`);
    await access(printsRoot, constants.R_OK | constants.X_OK);
    return 'up';
  } catch (error) {
    onProblem?.('printsRoot', error);
    return 'down';
  }
}

/** An empty folder while the database has indexed prints is a mount that failed. */
async function checkPrintsRootContents({
  rootLooksUnmounted,
  onProblem,
}: HealthDependencies): Promise<CheckStatus> {
  try {
    if (!(await rootLooksUnmounted())) return 'up';
    onProblem?.(
      'printsRoot',
      new Error('the prints folder is empty but the database has indexed prints'),
    );
    return 'down';
  } catch (error) {
    // The question could not be answered; the folder itself did answer just now.
    onProblem?.('printsRoot', error);
    return 'up';
  }
}
