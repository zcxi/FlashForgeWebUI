/** @fileoverview PrintGuard camera evidence is isolated to the authenticated monitored printer. */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FiveMClient } from '@ghosttypes/ff-api';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import type { AuthenticatedRequest } from '../auth-middleware';
import { registerPrintGuardRoutes } from './printguard-routes';
import type { RouteDependencies } from './route-helpers';
import { startTestServer, type TestServerHandle } from './test-server';

const evidenceId = '1796845300848078542';
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
const runId = 'a'.repeat(32);
const serial = 'PAIRED-SERIAL';
const job = 'Bed bracket.3mf';
const policy = '{"threshold":0.75}';
const policyHash = createHash('sha256').update(policy).digest('hex');
const alertId = '20261210T190302123456Z';

describe('PrintGuard routes', () => {
  let directory: string;
  let servers: TestServerHandle[];
  let client: FiveMClient;
  let firmwarePost: jest.SpiedFunction<FiveMClient['httpClient']['post']>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'printguard-routes-'));
    await mkdir(join(directory, 'cancel-evidence'));
    servers = [];
    client = new FiveMClient('127.0.0.1', serial, 'fixture-check-code', { httpOnly: true });
    firmwarePost = jest
      .spyOn(client.httpClient, 'post')
      .mockRejectedValue(new Error('Unexpected firmware request'));
    await writeFile(join(directory, 'policy.json'), policy);
  });

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.close()));
    await rm(directory, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  async function connect({
    secondCreator = false,
    includePaired = true,
    controlDirectory,
    monitoredSerial = 'paired-serial',
  }: {
    secondCreator?: boolean;
    includePaired?: boolean;
    controlDirectory?: string;
    monitoredSerial?: string;
  } = {}) {
    const contexts = [
      {
        id: 'creator',
        printerDetails: { modelType: 'creator-5-pro', SerialNumber: 'PAIRED-SERIAL' },
      },
      {
        id: 'other',
        printerDetails: {
          modelType: secondCreator ? 'creator-5-pro' : 'ad5x',
          SerialNumber: 'OTHER-SERIAL',
        },
      },
    ].filter(({ id }) => includePaired || id !== 'creator');
    const deps = {
      backendManager: { getBackendForContext: () => ({ getPrimaryClient: () => client }) },
      contextManager: {
        getContext: (id: string) => contexts.find((context) => context.id === id),
        getActiveContextId: () => contexts[0]?.id,
      },
    } as unknown as RouteDependencies;
    const server = await startTestServer((app) => {
      app.use(express.json());
      app.use((req: AuthenticatedRequest, _res, next) => {
        const token = req.get('Authorization') === 'Bearer fixture' ? 'fixture' : '';
        req.auth = { authenticated: true, token };
        next();
      });
      const router = express.Router();
      registerPrintGuardRoutes(router, deps, { directory, controlDirectory, monitoredSerial });
      app.use('/api', router);
    });
    servers.push(server);
    return request(server.baseUrl);
  }

  async function writeStatus(age = 1, extras: Record<string, unknown> = {}) {
    const now = Date.now() / 1000;
    const observation = { job, state: 'printing', observed_at: now - age, duration: 120 };

    await writeFile(
      join(directory, 'status.json'),
      JSON.stringify({
        checked_at: now - age,
        state: 'scoring',
        action: 'cancel',
        run_id: runId,
        printer_serial: serial,
        policy_revision: policyHash,
        arming_ready: true,
        observation,
        flagged_frames: 3,
        threshold: 0.75,
        defect_score: 0.91,
        sampled_at: now - age,
        error: '/private/internal-error',
        alert: {
          at: now - 60,
          job,
          defect_score: 0.94,
          snapshot: `/private/alerts/${alertId}.jpg`,
        },
        cancel_attempt: {
          at: now - 120,
          state: 'confirmed',
          snapshot: `/private/cancel-evidence/${evidenceId}.jpg`,
          observation: { job, internal: 'private' },
        },
        ...extras,
      })
    );
    return observation;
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
      action: 'alert',
      threshold: 0.75,
      score: 0.91,
      sampledAt: expect.any(Number),
      lastStop: { at: expect.any(Number), state: 'confirmed', job, evidenceId },
      lastAlert: { at: expect.any(Number), score: 0.94, job, evidenceId: alertId },
    });
  });

  it('only accepts a valid auto-stop change for the authenticated monitored printer', async () => {
    await writeStatus();
    const control = join(directory, 'control');
    await mkdir(control);
    const app = await connect({ controlDirectory: control, secondCreator: true });
    const endpoint = '/api/printguard/action';
    await app.put(endpoint).send({ action: 'alert' }).expect(404);
    await app
      .put(endpoint)
      .query({ contextId: 'other' })
      .set('Authorization', 'Bearer fixture')
      .send({ action: 'alert' })
      .expect(404);
    await app
      .put(endpoint)
      .set('Authorization', 'Bearer fixture')
      .send({ action: 'stop' })
      .expect(400);
    await app
      .put(endpoint)
      .set('Authorization', 'Bearer fixture')
      .send({ action: 'alert' })
      .expect(200, { action: 'alert' });
    const path = join(control, 'action.json');
    const disabled = JSON.parse(await readFile(path, 'utf8'));
    expect(disabled).toEqual({ action: 'alert', revision: expect.any(String) });
    await app
      .put(endpoint)
      .set('Authorization', 'Bearer fixture')
      .send({ action: 'alert' })
      .expect(200, { action: 'alert' });
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(disabled);
    const response = await app
      .get('/api/printguard/status')
      .set('Authorization', 'Bearer fixture')
      .expect(200);
    expect(response.body).toMatchObject({
      action: 'alert',
      canChangeAutoStop: true,
      threshold: 0.75,
    });
    expect(response.body).not.toHaveProperty('revision');
    await app
      .put(endpoint)
      .set('Authorization', 'Bearer fixture')
      .send({ action: 'cancel' })
      .expect(400);
    await app
      .put(endpoint)
      .set('Authorization', 'Bearer fixture')
      .send({ action: 'cancel', runId: 'b'.repeat(32) })
      .expect(409);
    await app
      .put(endpoint)
      .set('Authorization', 'Bearer fixture')
      .send({ action: 'cancel', runId })
      .expect(202, { action: 'cancel', runId });
    const arm = JSON.parse(await readFile(path, 'utf8'));
    expect(arm).toMatchObject({ action: 'cancel', runId, serial, policyRevision: policyHash });
    expect(arm.revision).not.toEqual(disabled.revision);
    const status = () =>
      app.get('/api/printguard/status').set('Authorization', 'Bearer fixture').expect(200);
    expect((await status()).body).toMatchObject({ action: 'alert', armingPending: true });
    await writeStatus(1, { action_revision: arm.revision });
    expect((await status()).body).toMatchObject({ action: 'cancel' });
    await writeStatus(46, { action_revision: arm.revision });
    expect((await status()).body).toMatchObject({ action: 'alert' });
    await writeStatus(1, { run_id: 'b'.repeat(32), action_revision: arm.revision });
    expect((await status()).body).toMatchObject({ action: 'alert', canArm: true });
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

  it('shows the five newest valid scores for the monitored print only', async () => {
    await writeStatus();
    const samples = join(directory, 'samples');
    await mkdir(samples);
    const firstSample = Math.floor(Date.now() / 1000) - 10;
    const values = Array.from({ length: 7 }, (_, index) => ({
      sampled_at: firstSample + index,
      defect_score: index / 10,
      run_id: runId,
      private: 'not for the browser',
    }));
    await Promise.all(
      [
        ...values,
        { sampled_at: firstSample + 7, defect_score: 0.99, run_id: 'another-print' },
        { sampled_at: firstSample + 8, defect_score: 3, run_id: runId },
      ].map((value) =>
        writeFile(
          join(samples, `${value.sampled_at.toFixed(6)}-000000000000.json`),
          JSON.stringify(value)
        )
      )
    );
    const app = await connect();
    const response = await app
      .get('/api/printguard/status')
      .set('Authorization', 'Bearer fixture')
      .expect(200);
    expect(response.body.recentScores).toEqual(
      values
        .slice(-5)
        .reverse()
        .map(({ sampled_at, defect_score }) => ({ sampledAt: sampled_at, score: defect_score }))
    );
    const anonymous = await app.get('/api/printguard/status').expect(200);
    expect(anonymous.body).toEqual({ available: false });
  });

  it('retains scores from the same print across a camera reconnect', async () => {
    const now = Math.floor(Date.now() / 1000) - 1;
    const job = 'Bed bracket.3mf';
    const samples = join(directory, 'samples');
    await mkdir(samples);
    await writeFile(
      join(directory, 'status.json'),
      JSON.stringify({
        checked_at: now,
        state: 'scoring',
        run_id: runId,
        observation: { job, observed_at: now, duration: 100 },
      })
    );
    await Promise.all(
      [
        {
          sampled_at: now - 20,
          defect_score: 0.1,
          observation: { job, observed_at: now - 21, duration: 80 },
        },
        {
          sampled_at: now - 40,
          defect_score: 0.9,
          observation: { job, observed_at: now - 41, duration: 200 },
        },
      ].map((value) =>
        writeFile(
          join(samples, `${value.sampled_at.toFixed(6)}-000000000000.json`),
          JSON.stringify({ ...value, run_id: 'earlier-run' })
        )
      )
    );
    const response = await (await connect())
      .get('/api/printguard/status')
      .set('Authorization', 'Bearer fixture')
      .expect(200);
    expect(response.body.recentScores).toEqual([{ sampledAt: now - 20, score: 0.1 }]);
  });

  it('serves evidence only for the paired serial even with two Creator 5 Pros', async () => {
    await writeStatus();
    await writeFile(join(directory, 'cancel-evidence', `${evidenceId}.jpg`), jpeg);
    const endpoint = '/api/printguard/evidence';
    const app = await connect({ secondCreator: true });
    await app.get(endpoint).query({ id: evidenceId }).expect(404);
    await app
      .get(endpoint)
      .query({ id: evidenceId, contextId: 'other' })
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

  it('hides the integration when only an unrelated Creator 5 Pro is connected or no serial is configured', async () => {
    await writeStatus();
    const unrelated = await connect({
      secondCreator: true,
      includePaired: false,
      controlDirectory: directory,
    });
    await unrelated
      .get('/api/printguard/status')
      .set('Authorization', 'Bearer fixture')
      .expect(200, { available: false });
    await unrelated
      .put('/api/printguard/action')
      .set('Authorization', 'Bearer fixture')
      .send({ action: 'alert' })
      .expect(404);
    const unconfigured = await connect({ monitoredSerial: '' });
    await unconfigured
      .get('/api/printguard/status')
      .set('Authorization', 'Bearer fixture')
      .expect(200, { available: false });
  });

  it('skips hidden history and reuses scores until the worker adds an archive entry', async () => {
    await writeStatus();
    const samples = join(directory, 'samples');
    await mkdir(samples);
    const sampledAt = Math.floor(Date.now() / 1000) - 10;
    const samplePath = (at: number) => join(samples, `${at.toFixed(6)}-000000000000.json`);
    const writeSample = (at: number, score: number) =>
      writeFile(
        samplePath(at),
        JSON.stringify({ sampled_at: at, defect_score: score, run_id: runId })
      );
    await writeSample(sampledAt, 0.2);
    const app = await connect();
    const status = (includeHistory: string) =>
      app
        .get('/api/printguard/status')
        .set('Authorization', 'Bearer fixture')
        .query({ includeHistory })
        .expect(200);
    expect((await status('0')).body).not.toHaveProperty('recentScores');
    await writeSample(sampledAt, 0.3);
    expect((await status('1')).body.recentScores).toEqual([{ sampledAt, score: 0.3 }]);
    await writeSample(sampledAt, 0.4);
    expect((await status('1')).body.recentScores).toEqual([{ sampledAt, score: 0.3 }]);
    await writeSample(sampledAt + 1, 0.5);
    expect((await status('1')).body.recentScores).toEqual([
      { sampledAt: sampledAt + 1, score: 0.5 },
      { sampledAt, score: 0.4 },
    ]);
  });

  it('serves the latest alert image for the paired printer in Alerts-only mode', async () => {
    await writeStatus(1, { action: 'alert', cancel_attempt: undefined });
    const alerts = join(directory, 'alerts');
    await mkdir(alerts);
    await writeFile(join(alerts, `${alertId}.jpg`), jpeg);
    const app = await connect({ secondCreator: true });
    const endpoint = '/api/printguard/evidence';
    const get = (id: string, contextId: string) =>
      app
        .get(endpoint)
        .query({ kind: 'alert', id, contextId })
        .set('Authorization', 'Bearer fixture');
    await get(alertId, 'creator').expect(200).expect('Content-Type', 'image/jpeg');
    await get(alertId, 'other').expect(404);
    await get('20261210T190402123456Z', 'creator').expect(404);
    await get('../status.json', 'creator').expect(404);
  });

  async function armedStop() {
    const controlDirectory = join(directory, 'control');
    await mkdir(controlDirectory);
    const app = await connect({ controlDirectory });
    await writeStatus();
    await app
      .put('/api/printguard/action')
      .set('Authorization', 'Bearer fixture')
      .send({ action: 'cancel', runId })
      .expect(202);
    const { revision } = JSON.parse(await readFile(join(controlDirectory, 'action.json'), 'utf8'));
    const observation = { job, state: 'printing', observed_at: Date.now() / 1000, duration: 120 };
    await writeStatus(0, {
      state: 'cancel-check',
      action_revision: revision,
      cancel_attempt: {
        id: evidenceId,
        state: 'requested',
        run_id: runId,
        at: Date.now() / 1000,
        observation,
      },
    });
    const payload = {
      contextId: 'creator',
      printerSerial: serial,
      runId,
      revision,
      attemptId: evidenceId,
      expectedJob: {
        fileName: job,
        observedAt: Math.floor(observation.observed_at * 1000),
        elapsedSeconds: 120,
      },
    };
    const stop = (extra: Record<string, unknown> = {}) =>
      app
        .post('/api/printguard/cancel')
        .set('Authorization', 'Bearer fixture')
        .send({ ...payload, ...extra });
    const detail = {
      model: 'Creator 5 Pro',
      status: 'printing',
      printFileName: job,
      printDuration: 120,
    };
    const post = firmwarePost;
    const forwarded = () => post.mock.calls.filter(([url]) => url.endsWith('/control'));
    return { app, stop, detail, post, forwarded };
  }

  it('matches the armed print with fresh firmware status and persists a one-shot dispatch', async () => {
    const { stop, detail, post, forwarded } = await armedStop();
    post.mockImplementation(async (url) => ({
      data: { code: 0, detail: url.endsWith('/detail') ? detail : undefined },
    }));
    await stop({ expectedJob: undefined }).expect(400);
    await stop({ printerSerial: 'OTHER-SERIAL' }).expect(404);
    await stop().expect(200, { success: true });
    await stop().expect(409);
    expect(forwarded()).toHaveLength(1);
    expect(forwarded()[0]?.[1]).toMatchObject({
      payload: { cmd: 'jobCtl_cmd', args: { jobID: '', action: 'cancel' } },
    });
  });

  it('blocks a replacement of the same file and an edited policy before dispatch', async () => {
    const { stop, detail, post, forwarded } = await armedStop();
    post.mockResolvedValue({ data: { code: 0, detail: { ...detail, printDuration: 8 } } });
    await stop().expect(409);
    post.mockResolvedValue({ data: { code: 0, detail } });
    await writeFile(join(directory, 'policy.json'), '{"threshold":0.99}');
    await stop().expect(409);
    expect(forwarded()).toHaveLength(0);
  });

  it('blocks a cancel when the user disarms during the firmware read', async () => {
    const { app, stop, detail, post, forwarded } = await armedStop();
    post.mockImplementation(async () => {
      await app
        .put('/api/printguard/action')
        .set('Authorization', 'Bearer fixture')
        .send({ action: 'alert' })
        .expect(200);
      return { data: { code: 0, detail } };
    });
    await stop().expect(409);
    expect(forwarded()).toHaveLength(0);
  });

  it('blocks a cancel when the worker loses the camera during the firmware read', async () => {
    const { stop, detail, post, forwarded } = await armedStop();
    post.mockImplementation(async () => {
      await writeStatus(0, { state: 'camera-unavailable', arming_ready: false });
      return { data: { code: 0, detail } };
    });
    await stop().expect(409);
    expect(forwarded()).toHaveLength(0);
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
