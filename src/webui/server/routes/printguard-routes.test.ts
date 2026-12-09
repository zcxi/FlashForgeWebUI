/** @fileoverview PrintGuard camera evidence is isolated to the authenticated monitored printer. */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import type { AuthenticatedRequest } from '../auth-middleware';
import { registerPrintGuardRoutes } from './printguard-routes';
import type { RouteDependencies } from './route-helpers';
import { startTestServer, type TestServerHandle } from './test-server';

const evidenceId = '1796845300848078542';
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);

describe('PrintGuard routes', () => {
  let directory: string;
  let servers: TestServerHandle[];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'printguard-routes-'));
    await mkdir(join(directory, 'cancel-evidence'));
    servers = [];
  });

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.close()));
    await rm(directory, { recursive: true, force: true });
  });

  async function connect(addSecondCreator = false) {
    const contexts = [
      { id: 'creator', printerDetails: { modelType: 'creator-5-pro' } },
      { id: 'other', printerDetails: { modelType: addSecondCreator ? 'creator-5-pro' : 'ad5x' } },
    ];
    const deps = {
      contextManager: {
        getContext: (id: string) => contexts.find((context) => context.id === id),
        getActiveContextId: () => 'creator',
        getAllContexts: () => contexts,
      },
    } as unknown as RouteDependencies;
    const server = await startTestServer((app) => {
      app.use((req: AuthenticatedRequest, _res, next) => {
        const token = req.get('Authorization') === 'Bearer fixture' ? 'fixture' : '';
        req.auth = { authenticated: true, token };
        next();
      });
      const router = express.Router();
      registerPrintGuardRoutes(router, deps, directory);
      app.use('/api', router);
    });
    servers.push(server);
    return request(server.baseUrl);
  }

  async function writeStatus(age = 1) {
    const now = Date.now() / 1000;
    await writeFile(
      join(directory, 'status.json'),
      JSON.stringify({
        checked_at: now - age,
        state: 'scoring',
        action: 'cancel',
        threshold: 0.75,
        defect_score: 0.91,
        sampled_at: now - age,
        error: '/private/internal-error',
        cancel_attempt: {
          at: now - 120,
          state: 'confirmed',
          snapshot: `/private/cancel-evidence/${evidenceId}.jpg`,
          observation: { job: 'Bed bracket.3mf', internal: 'private' },
        },
      })
    );
  }

  it('reports the worker score and last stop without returning worker paths or fields', async () => {
    await writeStatus();
    const response = await (await connect())
      .get('/api/printguard/status')
      .set('Authorization', 'Bearer fixture')
      .expect(200)
      .expect('Cache-Control', 'private, no-store');
    expect(response.body).toEqual({
      available: true,
      state: 'scoring',
      action: 'cancel',
      threshold: 0.75,
      score: 0.91,
      sampledAt: expect.any(Number),
      lastStop: { at: expect.any(Number), state: 'confirmed', job: 'Bed bracket.3mf', evidenceId },
    });
  });

  it('shows an aged worker as stale and retains the historical stop', async () => {
    await writeStatus(100);
    const response = await (await connect())
      .get('/api/printguard/status')
      .set('Authorization', 'Bearer fixture')
      .expect(200);
    expect(response.body).toMatchObject({
      available: true,
      state: 'stale',
      lastStop: { evidenceId },
    });
    expect(response.body).not.toHaveProperty('score');
    expect(response.body).not.toHaveProperty('sampledAt');
  });

  it('keeps evidence private to a single selected Creator 5 Pro and blocks unrelated files', async () => {
    await writeStatus();
    await writeFile(join(directory, 'cancel-evidence', `${evidenceId}.jpg`), jpeg);
    const endpoint = '/api/printguard/evidence';
    const app = await connect();
    await app.get(endpoint).query({ id: evidenceId }).expect(404);
    await app
      .get(endpoint)
      .query({ id: evidenceId, contextId: 'other' })
      .set('Authorization', 'Bearer fixture')
      .expect(404);
    await (await connect(true))
      .get(endpoint)
      .query({ id: evidenceId })
      .set('Authorization', 'Bearer fixture')
      .expect(404);
    await app
      .get(endpoint)
      .query({ id: '../status.json' })
      .set('Authorization', 'Bearer fixture')
      .expect(404);
    await app
      .get(endpoint)
      .query({ id: evidenceId })
      .set('Authorization', 'Bearer fixture')
      .expect(200)
      .expect('Content-Type', 'image/jpeg')
      .expect('Cache-Control', 'private, no-store');
  });

  it('does not follow a symlink with an otherwise valid evidence filename', async () => {
    await writeStatus();
    const unrelated = join(directory, 'other.jpg');
    await writeFile(unrelated, jpeg);
    await symlink(unrelated, join(directory, 'cancel-evidence', `${evidenceId}.jpg`));
    await (await connect())
      .get('/api/printguard/evidence')
      .query({ id: evidenceId })
      .set('Authorization', 'Bearer fixture')
      .expect(404);
  });
});
