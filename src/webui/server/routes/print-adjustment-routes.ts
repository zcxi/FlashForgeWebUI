/** @fileoverview Creator 5 HTTP speed and Z-offset commands with live readback. */

import { setTimeout as wait } from 'node:timers/promises';
import { type FFPrinterDetail, FiveMClient } from '@ghosttypes/ff-api';
import type { Router } from 'express';
import { mapPrinterState } from '../../../services/PrinterDataTransformer';
import { type PrintAdjustment, readPrintAdjustment } from '../../static/shared/print-adjustments';
import type { AuthenticatedRequest } from '../auth-middleware';
import {
  type ExpectedJob,
  isExpectedJobFresh,
  matchesExpectedJob,
  type RouteDependencies,
  readExpectedJob,
  resolveContext,
  sendErrorResponse,
} from './route-helpers';

const HTTP_TIMEOUT_MS = 2_000;
const READBACK_TIMEOUT_MS = 8_000;
const READBACK_INTERVAL_MS = 400;
const PRESERVE = -200;
const RESET_Z = -100;

function stillPrinting(detail: FFPrinterDetail, expected: ExpectedJob): boolean {
  return (
    typeof detail.status === 'string' &&
    mapPrinterState(detail.status) === 'Printing' &&
    matchesExpectedJob(expected, detail.printFileName, detail.printDuration)
  );
}

function targetValue(adjustment: PrintAdjustment): number {
  return adjustment.kind === 'reset-z-offset' ? 0 : adjustment.value;
}

function targetWasObserved(detail: FFPrinterDetail, adjustment: PrintAdjustment): boolean {
  if (adjustment.kind === 'speed') return detail.printSpeedAdjust === adjustment.value;
  const offset = detail.zAxisCompensation;
  return typeof offset === 'number' && Math.abs(offset - targetValue(adjustment)) < 0.005;
}

function controlArguments(adjustment: PrintAdjustment) {
  return {
    speed: adjustment.kind === 'speed' ? adjustment.value : PRESERVE,
    zAxisCompensation:
      adjustment.kind === 'speed'
        ? PRESERVE
        : adjustment.kind === 'reset-z-offset'
          ? RESET_Z
          : adjustment.value,
    chamberFan: PRESERVE,
    coolingFan: PRESERVE,
  };
}

async function readDetail(
  client: FiveMClient,
  timeout = HTTP_TIMEOUT_MS
): Promise<FFPrinterDetail | null> {
  try {
    const { data } = await client.httpClient.post<{ code: number; detail?: FFPrinterDetail }>(
      client.getEndpoint('/detail'),
      { serialNumber: client.serialNumber, checkCode: client.checkCode },
      { timeout }
    );
    return data?.code === 0 ? (data.detail ?? null) : null;
  } catch {
    return null;
  }
}

async function dispatchAdjustment(
  client: FiveMClient,
  expected: ExpectedJob,
  adjustment: PrintAdjustment
) {
  // Check the job inside the existing command queue, immediately before dispatch.
  return client.runCommandExclusive(async () => {
    if (!isExpectedJobFresh(expected))
      return { status: 409, error: 'Wait for fresh printer status' };
    const detail = await readDetail(client);
    if (!detail) return { status: 503, error: 'Could not verify printer status' };
    if (!isExpectedJobFresh(expected) || !stillPrinting(detail, expected)) {
      return { status: 409, error: 'The printer job or state has changed' };
    }

    if (targetWasObserved(detail, adjustment)) return { status: 200 };
    const { data } = await client.httpClient.post<{ code: number }>(
      client.getEndpoint('/control'),
      {
        serialNumber: client.serialNumber,
        checkCode: client.checkCode,
        payload: { cmd: 'printerCtl_cmd', args: controlArguments(adjustment) },
      },
      { timeout: HTTP_TIMEOUT_MS }
    );
    if (data?.code !== 0) return { status: 502, error: 'The printer rejected the adjustment' };
    return { status: 202, elapsedSeconds: detail.printDuration };
  });
}

async function pollReadback(
  client: FiveMClient,
  expected: ExpectedJob,
  adjustment: PrintAdjustment
) {
  const deadline = Date.now() + READBACK_TIMEOUT_MS;
  let remaining = READBACK_TIMEOUT_MS;
  while (remaining > 0) {
    const detail = await readDetail(client, Math.min(HTTP_TIMEOUT_MS, remaining));
    if (detail) {
      if (!stillPrinting(detail, expected)) return 'changed';
      if (targetWasObserved(detail, adjustment)) return 'confirmed';
    }
    remaining = deadline - Date.now();
    if (remaining > 0) {
      await wait(Math.min(READBACK_INTERVAL_MS, remaining));
      remaining = deadline - Date.now();
    }
  }
  return 'unconfirmed';
}

export function registerPrintAdjustmentRoutes(router: Router, deps: RouteDependencies): void {
  const pending = new Set<string>();

  router.post('/printer/control/adjust-print', async (req: AuthenticatedRequest, res) => {
    const adjustment = readPrintAdjustment(req.body?.adjustment);
    const expected = readExpectedJob(req.body?.expectedJob);
    if (!adjustment || !expected?.fileName) {
      return sendErrorResponse(
        res,
        400,
        'A valid adjustment and current job observation are required'
      );
    }
    const context = resolveContext(req, deps, {
      requireBackendReady: true,
      requireBackendInstance: true,
    });
    if (!context.success) return sendErrorResponse(res, context.statusCode, context.error);

    const { backend, contextId } = context;
    const model = backend?.getCapabilities().modelType;
    const client = backend?.getPrimaryClient();
    if (
      (model !== 'creator-5' && model !== 'creator-5-pro') ||
      !(client instanceof FiveMClient) ||
      !client.httpOnly
    ) {
      return sendErrorResponse(res, 400, 'Print adjustments require a Creator 5 series printer');
    }
    if (!isExpectedJobFresh(expected))
      return sendErrorResponse(res, 409, 'Wait for fresh printer status');
    if (pending.has(contextId))
      return sendErrorResponse(res, 409, 'A print adjustment is awaiting confirmation');

    pending.add(contextId);
    try {
      const result = await dispatchAdjustment(client, expected, adjustment);
      if (result.error) return sendErrorResponse(res, result.status, result.error);
      if (result.status === 202) {
        const confirmation = await pollReadback(
          client,
          {
            ...expected,
            elapsedSeconds: result.elapsedSeconds ?? expected.elapsedSeconds,
          },
          adjustment
        );
        if (confirmation === 'changed') {
          return sendErrorResponse(
            res,
            409,
            'The print changed before the adjustment could be confirmed'
          );
        }
        if (confirmation !== 'confirmed') {
          return sendErrorResponse(res, 504, 'The printer did not confirm the adjustment');
        }
      }
      return res.json({ success: true, value: targetValue(adjustment) });
    } catch {
      return sendErrorResponse(
        res,
        502,
        'Could not verify that the printer received the adjustment'
      );
    } finally {
      pending.delete(contextId);
    }
  });
}
