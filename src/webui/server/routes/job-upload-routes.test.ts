import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterAll, expect, it, jest } from '@jest/globals';
import express from 'express';
import { disposeUploadStaging } from '../upload-staging';
import { registerJobUploadRoutes } from './job-upload-routes';
import type { RouteDependencies } from './route-helpers';
import { startTestServer } from './test-server';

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
