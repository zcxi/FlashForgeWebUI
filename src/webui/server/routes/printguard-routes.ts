/** @fileoverview Authenticated, read-only PrintGuard status and latest automatic stop evidence. */

import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Router } from 'express';
import { detectPrinterModelType } from '../../../utils/PrinterUtils';
import type { PrintGuardStatus, PrintGuardStop } from '../../static/shared/printguard';
import type { AuthenticatedRequest } from '../auth-middleware';
import { type RouteDependencies, resolveContext } from './route-helpers';

const STATUS_MAX_BYTES = 64 * 1024;
const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const STATUS_MAX_AGE_SECONDS = 60;
const EVIDENCE_NAME = /^([0-9]{16,22})\.jpg$/;

async function readLocalFile(path: string, maxBytes: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error('Invalid PrintGuard file');
    }
    const contents = await file.readFile();
    if (contents.length > maxBytes) {
      throw new Error('Invalid PrintGuard file size');
    }
    return contents;
  } finally {
    await file.close();
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function timestamp(value: unknown): number | undefined {
  return typeof value === 'number' && value > 0 && value < 8.64e12 ? value : undefined;
}

function score(value: unknown): number | undefined {
  return typeof value === 'number' && value >= 0 && value <= 1 ? value : undefined;
}

function readStop(value: unknown): PrintGuardStop | undefined {
  const attempt = object(value);
  if (!attempt) return undefined;
  const at = timestamp(attempt.at);
  const state = attempt.state;
  if (
    !at ||
    (state !== 'requested' &&
      state !== 'accepted' &&
      state !== 'confirmed' &&
      state !== 'unconfirmed')
  ) {
    return undefined;
  }
  const job = object(attempt.observation)?.job;
  const evidence = typeof attempt.snapshot === 'string' ? basename(attempt.snapshot) : '';
  return {
    at,
    state,
    job: typeof job === 'string' ? job.slice(0, 250) : undefined,
    evidenceId: EVIDENCE_NAME.exec(evidence)?.[1],
  };
}

async function readStatus(
  directory: string
): Promise<Extract<PrintGuardStatus, { available: true }>> {
  try {
    const raw = await readLocalFile(join(directory, 'status.json'), STATUS_MAX_BYTES);
    const status = object(JSON.parse(raw.toString('utf8')));
    const now = Date.now() / 1000;
    const checkedAt = timestamp(status?.checked_at);
    const age = checkedAt ? now - checkedAt : Infinity;
    const fresh = status && age >= 0 && age <= STATUS_MAX_AGE_SECONDS;
    const action = status?.action;
    return {
      available: true,
      state: fresh && typeof status.state === 'string' ? status.state.slice(0, 64) : 'stale',
      action: action === 'cancel' || action === 'alert' ? action : undefined,
      threshold: score(status?.threshold),
      score: fresh ? score(status.defect_score) : undefined,
      sampledAt: fresh ? timestamp(status.sampled_at) : undefined,
      lastStop: readStop(status?.cancel_attempt),
    };
  } catch {
    return { available: true, state: 'unavailable' };
  }
}

export function registerPrintGuardRoutes(
  router: Router,
  deps: RouteDependencies,
  directory = process.env.PRINTGUARD_STATE_DIR
): void {
  function isMonitoredPrinter(req: AuthenticatedRequest): boolean {
    if (!req.auth?.token) return false;
    const resolved = resolveContext(req, deps);
    if (!resolved.success) return false;
    const matching = deps.contextManager
      .getAllContexts()
      .filter(
        ({ printerDetails }) =>
          (printerDetails.modelType ?? detectPrinterModelType(printerDetails.printerModel)) ===
          'creator-5-pro'
      );
    return matching.length === 1 && matching[0].id === resolved.contextId;
  }

  router.get('/printguard/status', async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json(
      directory && isMonitoredPrinter(req) ? await readStatus(directory) : { available: false }
    );
  });

  router.get('/printguard/evidence', async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'private, no-store');
    const id = req.query.id;
    if (
      !directory ||
      !isMonitoredPrinter(req) ||
      typeof id !== 'string' ||
      !EVIDENCE_NAME.test(`${id}.jpg`)
    ) {
      res.sendStatus(404);
      return;
    }
    const status = await readStatus(directory);
    if (status.lastStop?.evidenceId !== id) {
      res.sendStatus(404);
      return;
    }
    try {
      const evidenceDir = join(directory, 'cancel-evidence');
      if (!(await lstat(evidenceDir)).isDirectory()) {
        res.sendStatus(404);
        return;
      }
      const image = await readLocalFile(join(evidenceDir, `${id}.jpg`), IMAGE_MAX_BYTES);
      if (image.length < 3 || image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) {
        res.sendStatus(404);
        return;
      }
      res.type('jpeg').set('X-Content-Type-Options', 'nosniff').send(image);
    } catch {
      res.sendStatus(404);
    }
  });
}
