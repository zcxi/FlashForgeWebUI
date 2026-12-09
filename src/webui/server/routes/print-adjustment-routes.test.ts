/** @fileoverview Creator 5 HTTP adjustment wire payloads and readback guards without hardware. */

import { setTimeout as wait } from 'node:timers/promises';
import { FiveMClient } from '@ghosttypes/ff-api';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Response, Router } from 'express';
import type { AuthenticatedRequest } from '../auth-middleware';
import { registerPrintAdjustmentRoutes } from './print-adjustment-routes';
import type { RouteDependencies } from './route-helpers';

jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn() }));

const CONTEXT = 'offline-printer';
const initialDetail = {
  status: 'printing',
  printFileName: 'offline.3mf',
  printDuration: 120,
  printSpeedAdjust: 100,
  zAxisCompensation: 0.28,
};

type Handler = (req: AuthenticatedRequest, res: Response) => Promise<unknown>;

function fixture(modelType = 'creator-5-pro') {
  const client = new FiveMClient('127.0.0.1', 'fixture-serial', '00000000', { httpOnly: true });
  const post = jest.spyOn(client.httpClient, 'post').mockImplementation(async () => {
    throw new Error('Unexpected fixture request');
  });
  const backend = {
    getCapabilities: () => ({ modelType }),
    getPrimaryClient: () => client,
  };
  const deps = {
    backendManager: { isBackendReady: () => true, getBackendForContext: () => backend },
    contextManager: { getContext: () => ({ id: CONTEXT }) },
  };
  const handlers = new Map<string, Handler>();
  registerPrintAdjustmentRoutes(
    { post: (path: string, handler: Handler) => handlers.set(path, handler) } as unknown as Router,
    deps as unknown as RouteDependencies
  );

  function emulate(readback: typeof initialDetail | null): void {
    let commands = 0;
    post.mockImplementation(async (url) => {
      if (url.endsWith('/detail'))
        return { data: { code: 0, detail: commands > 0 ? readback : initialDetail } };
      if (url.endsWith('/control')) {
        commands += 1;
        return { data: { code: 0 } };
      }
      throw new Error('Unexpected fixture endpoint');
    });
  }

  async function adjust(
    adjustment: unknown,
    expectedJob: unknown = {
      fileName: initialDetail.printFileName,
      observedAt: Date.now(),
      elapsedSeconds: initialDetail.printDuration,
    }
  ) {
    const handler = handlers.get('/printer/control/adjust-print');
    if (!handler) throw new Error('Adjustment route is missing');
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await handler(
      { body: { contextId: CONTEXT, adjustment, expectedJob } } as AuthenticatedRequest,
      res as unknown as Response
    );
    return res;
  }

  function controlPayloads() {
    return post.mock.calls.filter(([url]) => url.endsWith('/control')).map(([, body]) => body);
  }

  return { adjust, client, controlPayloads, emulate, post };
}

describe('Creator 5 print-adjustment routes', () => {
  let now: number;

  beforeEach(() => {
    now = 100_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    jest.mocked(wait).mockImplementation(async <T>(ms?: number, value?: T) => {
      now += ms ?? 0;
      return value as T;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sets only print speed and confirms the raw post-command telemetry', async () => {
    const { adjust, controlPayloads, emulate, post } = fixture();
    emulate({ ...initialDetail, printSpeedAdjust: 125 });
    const response = await adjust({ kind: 'speed', value: 125 });
    expect(controlPayloads()).toEqual([
      {
        serialNumber: 'fixture-serial',
        checkCode: '00000000',
        payload: {
          cmd: 'printerCtl_cmd',
          args: { speed: 125, zAxisCompensation: -200, chamberFan: -200, coolingFan: -200 },
        },
      },
    ]);
    expect(post.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/detail',
      '/control',
      '/detail',
    ]);
    expect(response.json).toHaveBeenCalledWith({ success: true, value: 125 });
  });

  it.each([
    [{ kind: 'z-offset', value: -0.12 }, -0.12, -0.12],
    [{ kind: 'reset-z-offset' }, -100, 0],
  ])('applies %j with the documented wire value', async (adjustment, wireValue, readback) => {
    const { adjust, controlPayloads, emulate } = fixture('creator-5');
    emulate({ ...initialDetail, zAxisCompensation: readback });
    const response = await adjust(adjustment);
    expect(controlPayloads()).toEqual([
      expect.objectContaining({
        payload: {
          cmd: 'printerCtl_cmd',
          args: { speed: -200, zAxisCompensation: wireValue, chamberFan: -200, coolingFan: -200 },
        },
      }),
    ]);
    expect(response.json).toHaveBeenCalledWith({ success: true, value: readback });
  });

  it('returns unconfirmed for an acknowledgement whose telemetry does not change', async () => {
    const { adjust, controlPayloads, emulate } = fixture();
    emulate(initialDetail);
    const response = await adjust({ kind: 'speed', value: 125 });
    expect(controlPayloads()).toHaveLength(1);
    expect(response.status).toHaveBeenCalledWith(504);
    expect(response.json).toHaveBeenCalledWith({
      success: false,
      error: 'The printer did not confirm the adjustment',
    });
  });

  it('requires a numeric reset readback and cannot treat missing telemetry as a zero', async () => {
    const { adjust, controlPayloads, post } = fixture();
    const { zAxisCompensation: _ignored, ...withoutOffset } = initialDetail;
    post.mockImplementation(async () => ({ data: { code: 0, detail: withoutOffset } }));
    const response = await adjust({ kind: 'reset-z-offset' });
    expect(controlPayloads()).toHaveLength(1);
    expect(response.status).toHaveBeenCalledWith(504);
  });

  it('rejects out-of-range input and unsupported models before making a printer request', async () => {
    const creator = fixture();
    const adventurer = fixture('adventurer-5m');
    const invalidSpeed = await creator.adjust({ kind: 'speed', value: 300 });
    const invalidOffset = await creator.adjust({ kind: 'z-offset', value: -1.01 });
    const unsupported = await adventurer.adjust({ kind: 'speed', value: 125 });
    for (const response of [invalidSpeed, invalidOffset, unsupported]) {
      expect(response.status).toHaveBeenCalledWith(400);
    }
    expect(creator.post).not.toHaveBeenCalled();
    expect(adventurer.post).not.toHaveBeenCalled();
  });

  it('rechecks telemetry freshness after waiting behind another job command', async () => {
    const { adjust, client, post } = fixture();
    let release: (() => void) | undefined;
    const preceding = client.runCommandExclusive(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    await Promise.resolve();
    const request = adjust({ kind: 'speed', value: 125 });
    now += 15_001;
    release?.();
    await preceding;
    const response = await request;
    expect(response.status).toHaveBeenCalledWith(409);
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    { ...initialDetail, printFileName: 'another.3mf' },
    { ...initialDetail, printDuration: 1 },
  ])('rejects a changed or restarted print with zero forwarded commands', async (currentDetail) => {
    const { adjust, controlPayloads, post } = fixture();
    post.mockResolvedValue({ data: { code: 0, detail: currentDetail } });
    const response = await adjust({ kind: 'speed', value: 125 });
    expect(response.status).toHaveBeenCalledWith(409);
    expect(controlPayloads()).toEqual([]);
  });

  it('cannot confirm an adjustment using telemetry from a replacement job', async () => {
    const { adjust, controlPayloads, emulate } = fixture();
    emulate({ ...initialDetail, printSpeedAdjust: 125, printFileName: 'replacement.3mf' });
    const response = await adjust({ kind: 'speed', value: 125 });
    expect(controlPayloads()).toHaveLength(1);
    expect(response.status).toHaveBeenCalledWith(409);
  });
});
