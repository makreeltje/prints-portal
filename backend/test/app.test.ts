import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/config.js';
import { createDatabase } from '../src/db/connection.js';
import { migrateToLatest } from '../src/db/migrate.js';
import { TEST_SESSION_SECRET } from './helpers/app.js';
import { makePrintsTree } from './helpers/prints-tree.js';

let tempDir: string;
let app: FastifyInstance | undefined;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'prints-portal-test-'));
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  await rm(tempDir, { recursive: true, force: true });
});

async function start(env: Record<string, string>): Promise<FastifyInstance> {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATA_DIR: tempDir,
    SESSION_SECRET: TEST_SESSION_SECRET,
    ...env,
  });
  const db = await createDatabase(config.database);
  app = await buildApp({ config, db });
  return app;
}

describe('GET /healthz', () => {
  it('reports ok when the database and prints root are reachable', async () => {
    const server = await start({ PRINTS_ROOT: tempDir });
    const response = await server.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      status: 'ok',
      checks: { database: { status: 'up' }, printsRoot: { status: 'up' } },
    });
  });

  it('reports degraded but stays 200 when the prints root is missing', async () => {
    const server = await start({ PRINTS_ROOT: path.join(tempDir, 'does-not-exist') });
    const response = await server.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'degraded',
      checks: { printsRoot: { status: 'down' } },
    });
  });

  it('returns 503 when the database is unreachable', async () => {
    // Port 1 on localhost refuses connections immediately.
    const server = await start({
      PRINTS_ROOT: tempDir,
      DATABASE_URL: 'postgres://portal:portal@127.0.0.1:1/portal',
    });
    const response = await server.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: 'error',
      checks: { database: { status: 'down' } },
    });
  });

  it('does not leak error details', async () => {
    const server = await start({ PRINTS_ROOT: path.join(tempDir, 'secret-folder') });
    const response = await server.inject({ method: 'GET', url: '/healthz' });
    expect(response.body).not.toContain('secret-folder');
  });
});

describe('GET /healthz with an empty prints folder', () => {
  it('is degraded only while the database has indexed prints', async () => {
    const root = await makePrintsTree();
    const db = await createDatabase({ dialect: 'sqlite', filename: ':memory:' });
    await migrateToLatest(db);
    const config = loadConfig({
      NODE_ENV: 'test',
      DATA_DIR: tempDir,
      SESSION_SECRET: TEST_SESSION_SECRET,
      PRINTS_ROOT: root,
    });
    app = await buildApp({ config, db });
    const server = app;
    const health = async () => {
      const response = await server.inject({ method: 'GET', url: '/healthz' });
      expect(response.statusCode).toBe(200);
      return response.json<{ status: string }>().status;
    };

    try {
      await server.services.indexer.indexAll();
      expect(await health()).toBe('ok');
      await rm(root, { recursive: true });
      await mkdir(root);
      expect(await health()).toBe('degraded');
      // A new install: empty, and nothing indexed yet.
      await db.deleteFrom('print_records').execute();
      expect(await health()).toBe('ok');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('GET /livez and /readyz', () => {
  it('is alive but not ready when the database is unreachable', async () => {
    const server = await start({
      PRINTS_ROOT: tempDir,
      DATABASE_URL: 'postgres://portal:portal@127.0.0.1:1/portal',
    });
    const live = await server.inject({ method: 'GET', url: '/livez' });
    expect(live.statusCode).toBe(200);
    expect(live.headers['cache-control']).toBe('no-store');
    expect(live.json()).toEqual({ status: 'ok' });

    const ready = await server.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({ status: 'error' });
  });

  it('is ready once the migrations are done, also without the prints folder', async () => {
    const db = await createDatabase({ dialect: 'sqlite', filename: ':memory:' });
    const config = loadConfig({
      NODE_ENV: 'test',
      DATA_DIR: tempDir,
      SESSION_SECRET: TEST_SESSION_SECRET,
      PRINTS_ROOT: path.join(tempDir, 'does-not-exist'),
    });
    app = await buildApp({ config, db });
    expect((await app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(503);

    await migrateToLatest(db);
    const ready = await app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.headers['cache-control']).toBe('no-store');
    expect(ready.json()).toEqual({ status: 'ok' });
  });
});

describe('SPA hosting', () => {
  it('serves index.html for client-side routes and keeps API paths JSON', async () => {
    const staticDir = path.join(tempDir, 'dist');
    await mkdir(staticDir);
    await writeFile(path.join(staticDir, 'index.html'), '<!doctype html><title>test</title>');
    const server = await start({ PRINTS_ROOT: tempDir, STATIC_DIR: staticDir });

    const page = await server.inject({
      method: 'GET',
      url: '/openstaand',
      headers: { accept: 'text/html' },
    });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('<title>test</title>');

    // Anonymous callers cannot probe which API paths exist.
    const api = await server.inject({ method: 'GET', url: '/api/unknown' });
    expect(api.statusCode).toBe(401);
    expect(api.json()).toEqual({ error: 'unauthorized' });

    const asset = await server.inject({
      method: 'GET',
      url: '/missing.js',
      headers: { accept: 'text/html' },
    });
    expect(asset.statusCode).toBe(404);
  });

  it('serves only the API when no frontend build exists', async () => {
    const server = await start({ PRINTS_ROOT: tempDir, STATIC_DIR: path.join(tempDir, 'none') });
    const response = await server.inject({
      method: 'GET',
      url: '/',
      headers: { accept: 'text/html' },
    });
    expect(response.statusCode).toBe(404);
  });
});
