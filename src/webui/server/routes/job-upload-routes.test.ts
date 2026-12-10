import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterAll, expect, it, jest } from '@jest/globals';
import express from 'express';
import { MAX_UPLOAD_BYTES, UPLOAD_SIZE_ERROR } from '../../static/shared/upload-limit';
import { disposeUploadStaging } from '../upload-staging';
import { registerJobUploadRoutes } from './job-upload-routes';
import type { RouteDependencies } from './route-helpers';
import { startTestServer } from './test-server';

jest.mock('../../static/shared/upload-limit', () => ({
  ...jest.requireActual<typeof import('../../static/shared/upload-limit')>(
    '../../static/shared/upload-limit'
  ),
  MAX_UPLOAD_BYTES: 64 * 1024,
}));

jest.mock('node:os', () => {
  const os = jest.requireActual<typeof import('node:os')>('node:os');
  const { mkdtempSync, rmSync } = jest.requireActual<typeof import('node:fs')>('node:fs');
  const { join } = jest.requireActual<typeof import('node:path')>('node:path');
  const scratch = mkdtempSync(join(os.tmpdir(), 'webui-upload-test-'));
  return {
    ...os,
    tmpdir: () => scratch,
    removeScratch: () => rmSync(scratch, { recursive: true, force: true }),
  };
});

afterAll(async () => {
  await disposeUploadStaging();
  jest.requireMock<{ removeScratch: () => void }>('node:os').removeScratch();
});

it('stages a 3MF when OrcaSlicer puts the printing time before its header', async () => {
  const fileName = 'orca-reordered-header.3mf';
  const file = await readFile(
    resolve(__dirname, '../../../../tests/fixtures/print-files', fileName)
  );
  const deps = {
    backendManager: {
      isBackendReady: () => true,
      isFeatureAvailable: (_contextId: string, feature: string) => feature === 'material-station',
    },
    contextManager: {
      getActiveContextId: () => 'creator-5',
      getContext: () => ({ id: 'creator-5' }),
    },
  } as unknown as RouteDependencies;

  const server = await startTestServer((app) => {
    const router = express.Router();
    registerJobUploadRoutes(router, deps);
    app.use('/api', router);
  });

  try {
    const response = await fetch(`${server.baseUrl}/api/jobs/upload/stage?filename=${fileName}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(file),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      uploadId: expect.any(String),
      fileName,
      requiresMaterialMatching: true,
      metadata: {
        slicerName: 'OrcaSlicer',
        slicerVersion: '2.5.0',
        printEta: '27h15m1s',
        filamentLengthM: 3.78,
        filamentWeightG: 11.28,
        filaments: [{ toolId: 0, type: 'PLA', color: '#808000' }],
      },
    });
  } finally {
    await server.close();
  }
});

it('returns a clear 413 only above the shared upload size boundary', async () => {
  const productionLimit = jest.requireActual<typeof import('../../static/shared/upload-limit')>(
    '../../static/shared/upload-limit'
  );
  expect(productionLimit.MAX_UPLOAD_BYTES).toBe(128 * 1024 * 1024);
  const deps = {
    backendManager: { isBackendReady: () => true },
    contextManager: {
      getActiveContextId: () => 'creator',
      getContext: () => ({ id: 'creator' }),
    },
  } as unknown as RouteDependencies;
  const server = await startTestServer((app) => {
    const router = express.Router();
    registerJobUploadRoutes(router, deps);
    app.use('/api', router);
  });

  try {
    const upload = (size: number) =>
      fetch(`${server.baseUrl}/api/jobs/upload/stage?filename=invalid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(size),
      });
    const atBoundary = await upload(MAX_UPLOAD_BYTES);
    // Reaching filename validation proves the body parser accepted the exact boundary.
    expect(atBoundary.status).toBe(400);
    expect(await atBoundary.json()).toMatchObject({ error: expect.stringContaining('filename') });
    const oversized = await upload(MAX_UPLOAD_BYTES + 1);
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ success: false, error: UPLOAD_SIZE_ERROR });
  } finally {
    await server.close();
  }
});

it('rejects a staged file on a different printer without forwarding the upload', async () => {
  const uploadFileAD5X = jest.fn<RouteDependencies['backendManager']['uploadFileAD5X']>(
    async () => ({ success: true, started: false, fileName: 'job.3mf', timestamp: new Date() })
  );
  const deps = {
    backendManager: {
      isBackendReady: () => true,
      isFeatureAvailable: () => true,
      uploadFileAD5X,
    },
    contextManager: {
      getActiveContextId: () => 'other-pro',
      getContext: (id: string) => ({ id }),
    },
  } as unknown as RouteDependencies;
  const fixture = await readFile(
    resolve(__dirname, '../../../../tests/fixtures/print-files/orca-reordered-header.3mf')
  );
  const server = await startTestServer((app) => {
    const router = express.Router();
    registerJobUploadRoutes(router, deps);
    app.use(express.json());
    app.use('/api', router);
  });

  try {
    const staged = await fetch(`${server.baseUrl}/api/jobs/upload/stage?filename=job.3mf`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Printer-Context': 'paired-pro' },
      body: new Uint8Array(fixture),
    });
    expect(staged.status).toBe(200);
    const { uploadId } = (await staged.json()) as { uploadId: string };
    const start = (contextId: string) =>
      fetch(`${server.baseUrl}/api/jobs/upload/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Printer-Context': contextId },
        body: JSON.stringify({ uploadId, startNow: false }),
      });
    const wrongPrinter = await start('other-pro');
    expect(wrongPrinter.status).toBe(409);
    await wrongPrinter.json();
    expect(uploadFileAD5X).not.toHaveBeenCalled();
    const paired = await start('paired-pro');
    expect(paired.status).toBe(200);
    await paired.json();
    expect(uploadFileAD5X).toHaveBeenCalledWith(
      'paired-pro',
      expect.any(String),
      false,
      false,
      undefined
    );
  } finally {
    await server.close();
  }
});
