/**
 * @fileoverview Printer control route registrations (movement, job control, LEDs, status operations).
 */

import { FiveMClient } from '@ghosttypes/ff-api';
import type { Response, Router } from 'express';
import { mapPrinterState } from '../../../services/PrinterDataTransformer';
import { canControlPrint } from '../../../types/polling';
import { toAppError } from '../../../utils/error.utils';
import type { StandardAPIResponse } from '../../types/web-api.types';
import type { AuthenticatedRequest } from '../auth-middleware';
import { type RouteDependencies, resolveContext, sendErrorResponse } from './route-helpers';

type JobControlExecutor = (contextId: string) => Promise<{ success: boolean; error?: string }>;
type PrintAction = 'pause' | 'resume' | 'cancel';
type ExpectedJob = { fileName: string | null; observedAt: number; elapsedSeconds?: number };
type ControlResponse = StandardAPIResponse & { requestedAt?: number };

interface JobControlRoute {
  readonly path: string;
  readonly executor: JobControlExecutor;
  readonly successMessage: string;
  readonly printAction?: PrintAction;
}

export function registerPrinterControlRoutes(router: Router, deps: RouteDependencies): void {
  const submittingJobCommands = new Set<string>();
  const lastRequestedAt = new Map<string, number>();
  const controlRoutes: readonly JobControlRoute[] = [
    {
      path: '/printer/control/home',
      executor: async (contextId) => deps.backendManager.executeGCodeCommand(contextId, '~G28'),
      successMessage: 'Homing axes...',
    },
    {
      path: '/printer/control/pause',
      executor: async (contextId) => deps.backendManager.pauseJob(contextId),
      successMessage: 'Pause requested',
      printAction: 'pause',
    },
    {
      path: '/printer/control/resume',
      executor: async (contextId) => deps.backendManager.resumeJob(contextId),
      successMessage: 'Resume requested',
      printAction: 'resume',
    },
    {
      path: '/printer/control/cancel',
      executor: async (contextId) => deps.backendManager.cancelJob(contextId),
      successMessage: 'Stop requested',
      printAction: 'cancel',
    },
  ];

  controlRoutes.forEach((route) => {
    router.post(route.path, async (req: AuthenticatedRequest, res: Response) => {
      try {
        const contextResult = resolveContext(req, deps, { requireBackendReady: true });
        if (!contextResult.success) {
          return sendErrorResponse<StandardAPIResponse>(
            res,
            contextResult.statusCode,
            contextResult.error
          );
        }

        const { contextId } = contextResult;
        if (route.printAction && submittingJobCommands.has(contextId)) {
          return sendErrorResponse(res, 409, 'A print command is already being submitted');
        }

        if (route.printAction) submittingJobCommands.add(contextId);
        try {
          // The dashboard includes its observed job. Existing automated callers
          // can continue to request controls with only a context ID.
          if (route.printAction && req.body?.expectedJob !== undefined) {
            const expected = readExpectedJob(req.body.expectedJob);
            if (!expected) return sendErrorResponse(res, 400, 'Invalid expected printer job');

            const age = Date.now() - expected.observedAt;
            if (
              age < 0 ||
              age > 15_000 ||
              expected.observedAt <= (lastRequestedAt.get(contextId) ?? 0)
            ) {
              return sendErrorResponse(
                res,
                409,
                'Printer status has changed. Wait for a fresh update.'
              );
            }

            const latest = await deps.backendManager.getPrinterStatus(contextId);
            if (!latest.success) {
              return sendErrorResponse(res, 503, 'Could not verify the current printer status');
            }
            const state = mapPrinterState(latest.status.printerState);
            const allowed =
              route.printAction === 'pause'
                ? state === 'Printing'
                : route.printAction === 'resume'
                  ? state === 'Paused'
                  : canControlPrint(state);
            const elapsed = latest.status.printDuration;
            const elapsedReset =
              expected.elapsedSeconds !== undefined &&
              typeof elapsed === 'number' &&
              elapsed + 2 < expected.elapsedSeconds;
            if (
              !allowed ||
              elapsedReset ||
              (latest.status.currentJob?.trim() || null) !== expected.fileName
            ) {
              return sendErrorResponse(res, 409, 'The printer job or state has changed');
            }
          }

          const requestedAt = route.printAction ? Date.now() : undefined;
          const result = await route.executor(contextId);
          if (result.success && requestedAt !== undefined)
            lastRequestedAt.set(contextId, requestedAt);
          const response: ControlResponse = {
            success: result.success,
            message: result.success ? route.successMessage : undefined,
            error: result.error,
            requestedAt: result.success ? requestedAt : undefined,
          };
          return res.status(result.success ? 200 : 500).json(response);
        } finally {
          if (route.printAction) submittingJobCommands.delete(contextId);
        }
      } catch (error) {
        const appError = toAppError(error);
        return sendErrorResponse<StandardAPIResponse>(res, 500, appError.message);
      }
    });
  });

  router.post('/printer/control/led-on', async (req: AuthenticatedRequest, res: Response) => {
    await handleLedControl(req, res, deps, true);
  });

  router.post('/printer/control/led-off', async (req: AuthenticatedRequest, res: Response) => {
    await handleLedControl(req, res, deps, false);
  });

  router.post('/printer/control/clear-status', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const contextResult = resolveContext(req, deps, {
        requireBackendReady: true,
        requireBackendInstance: true,
      });
      if (!contextResult.success) {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          contextResult.statusCode,
          contextResult.error
        );
      }

      const backend = contextResult.backend;
      if (!backend) {
        return sendErrorResponse<StandardAPIResponse>(res, 503, 'Backend not available');
      }

      const features = contextResult.backend.getBackendStatus().features;
      if (!features?.statusMonitoring.usesNewAPI) {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          400,
          'Clear status not supported on legacy printers'
        );
      }

      const primaryClient = contextResult.backend.getPrimaryClient();
      if (!(primaryClient instanceof FiveMClient)) {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          400,
          'Clear status requires new API client'
        );
      }

      const result = await primaryClient.jobControl.clearPlatform();
      const response: StandardAPIResponse = {
        success: result,
        message: result ? 'Status cleared' : 'Error clearing status',
      };
      return res.status(result ? 200 : 500).json(response);
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse<StandardAPIResponse>(res, 500, appError.message);
    }
  });
}

function readExpectedJob(value: unknown): ExpectedJob | null {
  if (typeof value !== 'object' || value === null) return null;
  const { fileName, observedAt, elapsedSeconds } = value as Partial<ExpectedJob>;
  if (
    !(fileName === null || typeof fileName === 'string') ||
    typeof observedAt !== 'number' ||
    !Number.isSafeInteger(observedAt) ||
    (elapsedSeconds !== undefined && (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0))
  ) {
    return null;
  }
  return { fileName, observedAt, elapsedSeconds };
}

async function handleLedControl(
  req: AuthenticatedRequest,
  res: Response,
  deps: RouteDependencies,
  enabled: boolean
): Promise<Response | undefined> {
  try {
    const contextResult = resolveContext(req, deps, {
      requireBackendReady: true,
      requireBackendInstance: true,
    });
    if (!contextResult.success) {
      return sendErrorResponse<StandardAPIResponse>(
        res,
        contextResult.statusCode,
        contextResult.error
      );
    }

    const { contextId, backend } = contextResult;
    if (!backend) {
      return sendErrorResponse<StandardAPIResponse>(res, 503, 'Backend not available');
    }
    if (!deps.backendManager.isFeatureAvailable(contextId, 'led-control')) {
      return sendErrorResponse<StandardAPIResponse>(
        res,
        400,
        'LED control not available on this printer'
      );
    }

    const result = await backend.setLedEnabled(enabled);
    const response: StandardAPIResponse = {
      success: result.success,
      message: result.success ? `LED turned ${enabled ? 'on' : 'off'}` : undefined,
      error: result.error,
    };
    return res.status(result.success ? 200 : 500).json(response);
  } catch (error) {
    const appError = toAppError(error);
    return sendErrorResponse<StandardAPIResponse>(res, 500, appError.message);
  }
}
