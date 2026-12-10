/** @fileoverview Authenticated PrintGuard status, auto-stop control, and stop evidence. */

import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { FiveMClient } from '@ghosttypes/ff-api';
import type { Router } from 'express';
import { detectPrinterModelType } from '../../../utils/PrinterUtils';
import type {
  PrintGuardAlert,
  PrintGuardSample,
  PrintGuardStatus,
  PrintGuardStop,
} from '../../static/shared/printguard';
import type { AuthenticatedRequest } from '../auth-middleware';
import { readCreator5Detail } from './creator5-detail';
import {
  isExpectedJobFresh,
  readExpectedJob,
  type RouteDependencies,
  resolveContext,
  sendErrorResponse,
} from './route-helpers';

const STATUS_MAX_BYTES = 64 * 1024;
const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const STATUS_MAX_AGE_SECONDS = 60;
const SAMPLE_MAX_AGE_SECONDS = 45;
const MIN_CANCEL_SECONDS = 60;
const MAX_POLICY_BYTES = 64 * 1024;
const EVIDENCE_NAME = /^([0-9]{16,22})\.jpg$/;
const ALERT_NAME = /^(\d{8}T\d{12}Z)\.jpg$/;
const RUN_ID = /^[0-9a-f]{32}$/;
const REVISION = /^[0-9a-f-]{36}$/;
const POLICY_REVISION = /^[0-9a-f]{64}$/;
const SAMPLE_NAME = /^[0-9]{10}\.[0-9]{6}-[0-9a-f]{12}\.json$/;
const SAMPLE_MAX_BYTES = 8 * 1024;
const RECENT_SCORE_LIMIT = 5;
const PRINT_START_TOLERANCE_SECONDS = 5;
const ACTION_FILE = 'action.json';
const DISPATCH_FILE = 'last-dispatch.json';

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

async function readObject(path: string, limit: number) {
  return object(JSON.parse((await readLocalFile(path, limit)).toString('utf8')));
}

function identifier(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

async function readAction(directory: string) {
  return readObject(join(directory, ACTION_FILE), 1024).catch(() => undefined);
}

async function writeControl(directory: string, name: string, data: object): Promise<void> {
  const temporary = join(directory, `.${name}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(directory, name));
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

async function policyRevision(directory: string) {
  const raw = await readLocalFile(join(directory, 'policy.json'), MAX_POLICY_BYTES);
  return createHash('sha256').update(raw).digest('hex');
}

function freshAt(value: unknown, maxAge: number): boolean {
  const at = timestamp(value);
  if (!at) return false;
  const age = Date.now() / 1000 - at;
  return age >= 0 && age <= maxAge;
}

function liveRun(status: Record<string, unknown> | undefined, serial: string) {
  const runId = identifier(status?.run_id, RUN_ID);
  const policy = identifier(status?.policy_revision, POLICY_REVISION);
  const timing = printTiming(status?.observation);
  if (
    !runId ||
    !policy ||
    !timing ||
    status?.arming_ready !== true ||
    status.printer_serial !== serial ||
    object(status.observation)?.state !== 'printing' ||
    !freshAt(status.checked_at, SAMPLE_MAX_AGE_SECONDS) ||
    !freshAt(status.sampled_at, SAMPLE_MAX_AGE_SECONDS) ||
    !freshAt(timing.observedAt, SAMPLE_MAX_AGE_SECONDS) ||
    !['scoring', 'duplicate-frame', 'cancel-check'].includes(String(status.state))
  )
    return undefined;
  return { runId, policy, timing };
}

function matchingArm(
  control: Record<string, unknown> | undefined,
  run: NonNullable<ReturnType<typeof liveRun>>,
  serial: string
) {
  return control?.action === 'cancel' &&
    control.runId === run.runId &&
    control.policyRevision === run.policy &&
    control.serial === serial
    ? identifier(control.revision, REVISION)
    : undefined;
}

function readAlert(value: unknown): PrintGuardAlert | undefined {
  const alert = object(value);
  const at = timestamp(alert?.at);
  if (!at) return undefined;
  const evidence = typeof alert?.snapshot === 'string' ? basename(alert.snapshot) : '';
  return {
    at,
    score: score(alert?.defect_score),
    job: typeof alert?.job === 'string' ? alert.job.slice(0, 250) : undefined,
    evidenceId: ALERT_NAME.exec(evidence)?.[1],
  };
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
      state !== 'unconfirmed' &&
      state !== 'blocked')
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

function printTiming(
  value: unknown
): { job: string; observedAt: number; startedAt: number } | undefined {
  const observation = object(value);
  const job = observation?.job;
  const observedAt = timestamp(observation?.observed_at);
  const duration = observation?.duration;
  if (
    typeof job !== 'string' ||
    !job ||
    !observedAt ||
    typeof duration !== 'number' ||
    !Number.isFinite(duration) ||
    duration < 0 ||
    duration > observedAt
  ) {
    return undefined;
  }
  return { job, observedAt, startedAt: observedAt - duration };
}

async function readRecentScores(
  sampleDirectory: string,
  runId: string | undefined,
  current: ReturnType<typeof printTiming>
): Promise<PrintGuardSample[]> {
  try {
    const names = (await readdir(sampleDirectory))
      .filter((name) => SAMPLE_NAME.test(name))
      .sort()
      .reverse()
      .slice(0, RECENT_SCORE_LIMIT * 2);
    const samples: PrintGuardSample[] = [];
    for (const name of names) {
      try {
        const raw = await readLocalFile(join(sampleDirectory, name), SAMPLE_MAX_BYTES);
        const sample = object(JSON.parse(raw.toString('utf8')));
        if (!sample) continue;
        if (!runId || sample.run_id !== runId) {
          // A camera reconnect may reset the monitor's run ID during the same print.
          const earlier = printTiming(sample.observation);
          if (
            !current ||
            !earlier ||
            current.job !== earlier.job ||
            earlier.observedAt > current.observedAt ||
            Math.abs(current.startedAt - earlier.startedAt) > PRINT_START_TOLERANCE_SECONDS
          )
            continue;
        }
        const sampledAt = timestamp(sample.sampled_at);
        const value = score(sample.defect_score);
        if (sampledAt && value !== undefined) samples.push({ sampledAt, score: value });
      } catch {
        // A sample can disappear during rotation. Continue with the remaining files.
      }
    }
    return samples.sort((a, b) => b.sampledAt - a.sampledAt).slice(0, RECENT_SCORE_LIMIT);
  } catch {
    return [];
  }
}

async function publicStatus(
  status: Record<string, unknown> | undefined,
  getRecentScores?: (status: Record<string, unknown>) => Promise<PrintGuardSample[]>
): Promise<Extract<PrintGuardStatus, { available: true }>> {
  if (!status) return { available: true, state: 'unavailable' };
  const fresh = freshAt(status.checked_at, STATUS_MAX_AGE_SECONDS);
  const recentScores = fresh && getRecentScores ? await getRecentScores(status) : [];
  return {
    available: true,
    state: fresh && typeof status.state === 'string' ? status.state.slice(0, 64) : 'stale',
    action: 'alert',
    threshold: score(status?.threshold),
    score: fresh ? score(status.defect_score) : undefined,
    sampledAt: fresh ? timestamp(status.sampled_at) : undefined,
    recentScores: recentScores.length > 0 ? recentScores : undefined,
    lastStop: readStop(status?.cancel_attempt),
    lastAlert: readAlert(status.alert),
  };
}

export function registerPrintGuardRoutes(
  router: Router,
  deps: RouteDependencies,
  {
    directory = process.env.PRINTGUARD_STATE_DIR,
    controlDirectory = process.env.PRINTGUARD_CONTROL_DIR,
    monitoredSerial = process.env.PRINTGUARD_PRINTER_SERIAL,
    submittingJobCommands = new Set<string>(),
  }: {
    directory?: string;
    controlDirectory?: string;
    monitoredSerial?: string;
    submittingJobCommands?: Set<string>;
  } = {}
): void {
  const pairedSerial = monitoredSerial?.trim().toUpperCase();
  let history: { key: string; samples: Promise<PrintGuardSample[]> } | undefined;
  let changingAction = false;
  let actionVersion = 0;

  async function getRecentScores(stateDirectory: string, status: Record<string, unknown>) {
    const runId = typeof status.run_id === 'string' && status.run_id ? status.run_id : undefined;
    const current = printTiming(status.observation);
    if (!runId && !current) return [];
    const sampleDirectory = join(stateDirectory, 'samples');
    const stat = await lstat(sampleDirectory, { bigint: true }).catch(() => undefined);
    if (!stat?.isDirectory()) {
      history = undefined;
      return [];
    }
    // The worker publishes each image and its JSON by renaming new files into this directory.
    const key = JSON.stringify([
      String(stat.ino),
      String(stat.mtimeNs),
      runId,
      timestamp(status.sampled_at),
      runId ? undefined : current,
    ]);
    if (history?.key !== key) {
      history = { key, samples: readRecentScores(sampleDirectory, runId, current) };
    }
    return history.samples;
  }

  function monitoredContext(req: AuthenticatedRequest, contextId?: string) {
    if (!req.auth?.token || !pairedSerial) return undefined;
    const resolved = resolveContext(req, deps, { overrideContextId: contextId });
    if (!resolved.success) return undefined;
    const { printerDetails } = resolved.context;
    const serial = printerDetails.SerialNumber?.trim();
    if (
      serial?.toUpperCase() !== pairedSerial ||
      (printerDetails.modelType ?? detectPrinterModelType(printerDetails.printerModel)) !==
        'creator-5-pro'
    )
      return undefined;
    return { id: resolved.contextId, serial };
  }

  function readWorkerStatus(stateDirectory: string) {
    return readObject(join(stateDirectory, 'status.json'), STATUS_MAX_BYTES).catch(() => undefined);
  }

  router.get('/printguard/status', async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'private, no-store');
    const printer = monitoredContext(req);
    if (!directory || !printer) {
      res.json({ available: false });
      return;
    }
    const [worker, control] = await Promise.all([
      readWorkerStatus(directory),
      controlDirectory ? readAction(controlDirectory) : undefined,
    ]);
    const status = await publicStatus(
      worker,
      req.query.includeHistory === '0' ? undefined : (value) => getRecentScores(directory, value)
    );
    if (controlDirectory) {
      status.canChangeAutoStop = true;
      const run = liveRun(worker, printer.serial);
      if (worker && run) {
        const revision = matchingArm(control, run, printer.serial);
        status.canArm = worker.state !== 'cancel-check' && !revision;
        status.runId = run.runId;
        if (revision && worker.action_revision === revision && worker.action === 'cancel') {
          status.action = 'cancel';
        } else if (revision) {
          status.armingPending = true;
        }
      }
    }
    res.json(status);
  });

  router.put('/printguard/action', async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'private, no-store');
    const printer = monitoredContext(req);
    if (!directory || !controlDirectory || !printer) {
      res.sendStatus(404);
      return;
    }
    const action = object(req.body)?.action;
    if (action !== 'alert' && action !== 'cancel') {
      return sendErrorResponse(res, 400, 'Invalid PrintGuard action');
    }
    const requestedRun = identifier(req.body?.runId, RUN_ID);
    if (action === 'cancel' && !requestedRun) {
      return sendErrorResponse(res, 400, 'Select an active PrintGuard print to arm Auto-stop');
    }
    if (changingAction) return sendErrorResponse(res, 409, 'A PrintGuard setting is being saved');
    changingAction = true;
    actionVersion++;
    try {
      const current = await readAction(controlDirectory);
      if (action === 'alert') {
        if (current?.action !== 'alert') {
          await writeControl(controlDirectory, ACTION_FILE, { action, revision: randomUUID() });
        }
        return res.json({ action });
      }
      const worker = await readWorkerStatus(directory);
      const run = liveRun(worker, printer.serial);
      if (
        !run ||
        worker?.state === 'cancel-check' ||
        run.runId !== requestedRun ||
        (await policyRevision(directory).catch(() => undefined)) !== run.policy
      ) {
        return sendErrorResponse(res, 409, 'Wait for a fresh observation of this print');
      }
      if (!matchingArm(current, run, printer.serial)) {
        await writeControl(controlDirectory, ACTION_FILE, {
          action,
          revision: randomUUID(),
          runId: run.runId,
          serial: printer.serial,
          policyRevision: run.policy,
        });
      }
      return res.status(202).json({ action, runId: run.runId });
    } catch {
      return sendErrorResponse(res, 503, 'Could not save the PrintGuard action');
    } finally {
      changingAction = false;
    }
  });

  router.post('/printguard/cancel', async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'private, no-store');
    const body = object(req.body);
    const target = typeof body?.contextId === 'string' && body.contextId.trim();
    const expected = readExpectedJob(body?.expectedJob);
    const runId = identifier(body?.runId, RUN_ID);
    const revision = identifier(body?.revision, REVISION);
    const attemptId = identifier(body?.attemptId, /^[0-9]{16,22}$/);
    if (
      !target ||
      !runId ||
      !revision ||
      !attemptId ||
      !expected?.fileName ||
      expected.elapsedSeconds === undefined ||
      expected.elapsedSeconds < MIN_CANCEL_SECONDS
    ) {
      return sendErrorResponse(
        res,
        400,
        'A PrintGuard stop requires a current job, arm and attempt'
      );
    }
    const printer = monitoredContext(req, target);
    if (!directory || !controlDirectory || !printer || body?.printerSerial !== printer.serial) {
      return res.sendStatus(404);
    }
    const client = deps.backendManager.getBackendForContext(printer.id)?.getPrimaryClient();
    if (
      !(client instanceof FiveMClient) ||
      !client.httpOnly ||
      client.serialNumber !== printer.serial
    ) {
      return sendErrorResponse(res, 503, 'The paired Creator 5 Pro is unavailable');
    }
    if (submittingJobCommands.has(printer.id)) {
      return sendErrorResponse(res, 409, 'A print command is already being submitted');
    }

    submittingJobCommands.add(printer.id);
    const version = actionVersion;
    try {
      const result = await client.runCommandExclusive(async () => {
        const worker = await readWorkerStatus(directory);
        const run = liveRun(worker, printer.serial);
        const attempt = object(worker?.cancel_attempt);
        const observation = object(attempt?.observation);
        const observedAt = timestamp(observation?.observed_at);
        const workerScore = score(worker?.defect_score);
        const threshold = score(worker?.threshold);
        const conflict = {
          status: 409,
          error: 'The armed print or its latest observation changed',
        };
        if (
          !run ||
          worker?.state !== 'cancel-check' ||
          worker.action !== 'cancel' ||
          worker.action_revision !== revision ||
          run.runId !== runId ||
          attempt?.state !== 'requested' ||
          attempt.id !== attemptId ||
          attempt.run_id !== runId ||
          !freshAt(attempt.at, 15) ||
          !isExpectedJobFresh(expected) ||
          !observedAt ||
          Math.floor(observedAt * 1_000) !== expected.observedAt ||
          typeof observation?.job !== 'string' ||
          observation.job.trim() !== expected.fileName ||
          observation.duration !== expected.elapsedSeconds ||
          typeof worker.flagged_frames !== 'number' ||
          worker.flagged_frames < 3 ||
          workerScore === undefined ||
          !threshold ||
          workerScore < threshold
        ) {
          return conflict;
        }
        if (
          changingAction ||
          version !== actionVersion ||
          matchingArm(await readAction(controlDirectory), run, printer.serial) !== revision
        )
          return conflict;
        const prior = await readObject(join(controlDirectory, DISPATCH_FILE), 1024).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return undefined;
          }
        );
        if (prior?.runId === runId) return conflict;
        const detail = await readCreator5Detail(client);
        if (!detail) return { status: 503, error: 'Could not verify fresh printer status' };
        const elapsed = detail.printDuration;
        if (
          detail.model !== 'Creator 5 Pro' ||
          detail.status !== 'printing' ||
          detail.printFileName?.trim() !== expected.fileName ||
          typeof elapsed !== 'number' ||
          !Number.isFinite(elapsed) ||
          expected.elapsedSeconds === undefined ||
          elapsed + 2 < expected.elapsedSeconds ||
          elapsed > expected.elapsedSeconds + (Date.now() - expected.observedAt) / 1000 + 5
        ) {
          return conflict;
        }
        await writeControl(controlDirectory, DISPATCH_FILE, { runId, attemptId });
        const [latestAction, latestPolicy, latestWorker] = await Promise.all([
          readAction(controlDirectory),
          policyRevision(directory).catch(() => undefined),
          readWorkerStatus(directory),
        ]);
        const latestRun = liveRun(latestWorker, printer.serial);
        const latestAttempt = object(latestWorker?.cancel_attempt);
        if (
          changingAction ||
          version !== actionVersion ||
          !isExpectedJobFresh(expected) ||
          matchingArm(latestAction, run, printer.serial) !== revision ||
          latestPolicy !== run.policy ||
          latestRun?.runId !== runId ||
          latestRun.policy !== run.policy ||
          latestWorker?.state !== 'cancel-check' ||
          latestWorker.action_revision !== revision ||
          latestAttempt?.id !== attemptId ||
          latestAttempt.state !== 'requested' ||
          deps.backendManager.getBackendForContext(printer.id)?.getPrimaryClient() !== client
        ) {
          return conflict;
        }
        const { data } = await client.httpClient.post<{ code: number }>(
          client.getEndpoint('/control'),
          {
            serialNumber: client.serialNumber,
            checkCode: client.checkCode,
            payload: { cmd: 'jobCtl_cmd', args: { jobID: '', action: 'cancel' } },
          },
          { timeout: 5_000 }
        );
        return data?.code === 0
          ? { status: 200 }
          : { status: 502, error: 'The printer did not accept the stop' };
      });
      return 'error' in result && result.error
        ? sendErrorResponse(res, result.status, result.error)
        : res.json({ success: true });
    } catch {
      return sendErrorResponse(res, 503, 'Could not verify that the printer received the stop');
    } finally {
      submittingJobCommands.delete(printer.id);
    }
  });

  router.get('/printguard/evidence', async (req: AuthenticatedRequest, res) => {
    res.set('Cache-Control', 'private, no-store');
    const id = req.query.id;
    const kind = req.query.kind ?? 'stop';
    const isAlert = kind === 'alert';
    if (
      !directory ||
      !monitoredContext(req) ||
      (!isAlert && kind !== 'stop') ||
      typeof id !== 'string' ||
      !(isAlert ? ALERT_NAME : EVIDENCE_NAME).test(`${id}.jpg`)
    ) {
      res.sendStatus(404);
      return;
    }
    const worker = await readWorkerStatus(directory);
    const evidence = isAlert ? readAlert(worker?.alert) : readStop(worker?.cancel_attempt);
    if (evidence?.evidenceId !== id) {
      res.sendStatus(404);
      return;
    }
    try {
      const evidenceDir = join(directory, isAlert ? 'alerts' : 'cancel-evidence');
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
