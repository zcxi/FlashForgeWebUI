/** @fileoverview Offline tests for dashboard and PrintGuard job control requests. */

import { describe, expect, it, jest } from '@jest/globals';
import type { Response, Router } from 'express';
import type { AuthenticatedRequest } from '../auth-middleware';
import { registerPrinterControlRoutes } from './printer-control-routes';
import type { RouteDependencies } from './route-helpers';

type RouteHandler = (req: AuthenticatedRequest, res: Response) => Promise<unknown>;

function fixture() {
  const handlers = new Map<string, RouteHandler>();
  const router = {
    post: (path: string, handler: RouteHandler) => handlers.set(path, handler),
  };
  const cancelJob = jest
    .fn<(contextId: string) => Promise<{ success: boolean }>>()
    .mockResolvedValue({ success: true });
  const getPrinterStatus = jest.fn<(contextId: string) => Promise<unknown>>().mockResolvedValue({
    success: true,
    status: { printerState: 'printing', currentJob: 'part.3mf', printDuration: 120 },
  });
  const deps = {
    backendManager: { isBackendReady: () => true, getPrinterStatus, cancelJob },
    contextManager: { getContext: () => ({ id: 'printer-a' }) },
  };
  registerPrinterControlRoutes(router as unknown as Router, deps as unknown as RouteDependencies);

  async function cancel(body: Record<string, unknown>) {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const handler = handlers.get('/printer/control/cancel');
    if (!handler) throw new Error('Cancel route is missing');
    await handler({ body } as AuthenticatedRequest, res as unknown as Response);
    return res;
  }

  return { cancel, cancelJob, getPrinterStatus };
}

describe('cancel print route', () => {
  it('preserves the PrintGuard request with only its explicit context ID', async () => {
    const { cancel, cancelJob, getPrinterStatus } = fixture();
    const res = await cancel({ contextId: 'printer-a' });
    expect(getPrinterStatus).not.toHaveBeenCalled();
    expect(cancelJob).toHaveBeenCalledWith('printer-a');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, message: 'Stop requested' })
    );
  });

  it('rejects an older observation and a new run of the same file', async () => {
    const { cancel, cancelJob, getPrinterStatus } = fixture();
    const stale = await cancel({
      contextId: 'printer-a',
      expectedJob: { fileName: 'part.3mf', observedAt: Date.now() - 60_000 },
    });
    expect(stale.status).toHaveBeenCalledWith(409);
    expect(getPrinterStatus).not.toHaveBeenCalled();

    const anotherRun = await cancel({
      contextId: 'printer-a',
      expectedJob: { fileName: 'part.3mf', observedAt: Date.now(), elapsedSeconds: 700 },
    });
    expect(anotherRun.status).toHaveBeenCalledWith(409);
    expect(cancelJob).not.toHaveBeenCalled();
  });

  it('accepts one matching dashboard request and rejects its replay', async () => {
    const { cancel, cancelJob } = fixture();
    const body = {
      contextId: 'printer-a',
      expectedJob: { fileName: 'part.3mf', observedAt: Date.now() },
    };
    const accepted = await cancel(body);
    expect(accepted.status).toHaveBeenCalledWith(200);
    expect(accepted.json).toHaveBeenCalledWith(
      expect.objectContaining({ requestedAt: expect.any(Number) })
    );

    const replay = await cancel(body);
    expect(replay.status).toHaveBeenCalledWith(409);
    expect(cancelJob).toHaveBeenCalledTimes(1);
  });
});
