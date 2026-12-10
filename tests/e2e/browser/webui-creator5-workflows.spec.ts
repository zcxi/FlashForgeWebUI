/** @fileoverview Creator 5 Pro workflows across the browser, WebUI server, and emulator HTTP API. */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  fetchApiToken,
  openWithRememberedToken,
  postJson,
  postRaw,
  readEmulatorDetail,
  resolveContextId,
} from './helpers/api';
import { startEmulatorInstance } from './helpers/emulator-harness';
import { startPrinterWire } from './helpers/printer-wire';
import { type StandaloneWebUI, startStandaloneWebUI } from './helpers/standalone-server';
import { PRINTER_BY_MACHINE_NAME } from './helpers/targets';

const printer = PRINTER_BY_MACHINE_NAME['Matrix-Creator5Pro'];
const fileName = 'two-tool-toolchange.3mf';
const mappings = [
  {
    toolId: 0,
    slotId: 1,
    materialName: 'PLA',
    toolMaterialColor: '#4DA3FF',
    slotMaterialColor: '#4DA3FF',
  },
  {
    toolId: 2,
    slotId: 2,
    materialName: 'PETG',
    toolMaterialColor: '#FF8A3D',
    slotMaterialColor: '#FF8A3D',
  },
];
const acknowledged = { code: 0, message: 'Success' };
const noChange = -200;
const timeout = { timeout: 20_000 };

interface CommandResult {
  success: boolean;
  error?: string;
}

let emulator: Awaited<ReturnType<typeof startEmulatorInstance>>;
let wire: Awaited<ReturnType<typeof startPrinterWire>>;
let webui: StandaloneWebUI;
let token: string;
let contextId: string;
let guardDir: string;

const firmwareState = async (): Promise<string | undefined> =>
  (await readEmulatorDetail(printer)).status?.toLowerCase();

async function emulatorPost(
  route: '/__reset' | '/__simulate',
  body?: { action: 'pause' | 'resume' } | { action: 'jump'; percent: number }
) {
  const response = await fetch(`http://127.0.0.1:${printer.httpPort}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  expect(response.ok).toBe(true);
  await response.body?.cancel();
}

function command(route: string, body?: Record<string, unknown>) {
  return postJson<CommandResult>(webui, token, `/api/printer/${route}`, { contextId, ...body });
}

async function stage(): Promise<{ uploadId: string; file: Buffer }> {
  const file = await readFile(path.join('tests/fixtures/print-files', fileName));
  const result = await postRaw<
    CommandResult & { uploadId: string; metadata: { filaments: Array<{ toolId: number }> } }
  >(
    webui,
    token,
    `/api/jobs/upload/stage?contextId=${contextId}&filename=${encodeURIComponent(fileName)}`,
    file
  );
  expect(result.status, result.payload.error).toBe(200);
  expect(result.payload.metadata.filaments.map(({ toolId }) => toolId)).toEqual([0, 2]);
  expect(wire.commands).toHaveLength(0);
  return { uploadId: result.payload.uploadId, file };
}

function start(uploadId: string) {
  return postJson<CommandResult>(webui, token, '/api/jobs/upload/start', {
    contextId,
    uploadId,
    startNow: true,
    autoLevel: false,
    materialMappings: mappings,
  });
}

async function startSimulatedPrint(): Promise<void> {
  const { uploadId } = await stage();
  const result = await start(uploadId);
  expect(result.status, result.payload.error).toBe(200);
  await expect.poll(firmwareState, timeout).toBe('printing');
  await emulatorPost('/__simulate', { action: 'pause' });
  wire.commands.length = 0;
}

function jobActions(): unknown[] {
  return wire.commands.map(({ json }) => json?.payload?.args.action);
}

test.beforeAll(async () => {
  // Discovery stays off here so headless reconnect uses the seeded proxy port.
  emulator = await startEmulatorInstance({
    instance: {
      ...printer,
      instanceId: 'creator5-pro-workflows',
      discoveryEnabled: false,
      simulationMode: 'auto',
      simulationSpeed: 100,
    },
  });
  wire = await startPrinterWire(printer.httpPort);
  guardDir = await mkdtemp(path.join(tmpdir(), 'printguard-e2e-'));
  await mkdir(path.join(guardDir, 'control'));
  webui = await startStandaloneWebUI({
    printers: [],
    seedPrinters: [{ ...printer, httpPort: wire.port }],
    envOverrides: {
      PRINTGUARD_STATE_DIR: guardDir,
      PRINTGUARD_CONTROL_DIR: path.join(guardDir, 'control'),
      PRINTGUARD_PRINTER_SERIAL: printer.serial,
    },
  });
  token = await fetchApiToken(webui);
  contextId = await resolveContextId(webui, token, printer.machineName);
});

test.afterAll(async () => {
  await webui?.stop();
  await wire?.stop();
  await emulator?.stop();
  if (guardDir) await rm(guardDir, { recursive: true, force: true });
});

test.beforeEach(async () => {
  wire.setOverride();
  wire.commands.length = 0;
  await emulatorPost('/__reset');
  await emulatorPost('/__simulate', { action: 'resume' });
});

test('sends a multi-tool upload before starting the print with exact material mappings', async () => {
  const { uploadId, file } = await stage();
  let releaseUpload = () => {};
  const uploadGate = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  wire.setOverride(async ({ path }) => {
    if (path === '/uploadGcode') await uploadGate;
    return undefined;
  });
  const starting = start(uploadId);
  try {
    await expect.poll(() => wire.commands.map(({ path }) => path)).toEqual(['/uploadGcode']);
    expect(wire.commands[0].headers).toMatchObject({
      printnow: 'false',
      usematlstation: 'true',
      gcodetoolcnt: '2',
      filesize: String(file.length),
    });
    expect(wire.commands[0].body.includes(file)).toBe(true);
    expect(await firmwareState()).toBe('ready');
  } finally {
    releaseUpload();
    await starting;
  }
  const result = await starting;
  expect(result.status, result.payload.error).toBe(200);
  expect(wire.commands.map(({ path }) => path)).toEqual(['/uploadGcode', '/printGcode']);
  expect(wire.commands[1].json).toMatchObject({ fileName, materialMappings: mappings });
  await expect.poll(firmwareState, timeout).toBe('printing');
  expect((await readEmulatorDetail(printer)).printFileName).toBe(fileName);
});

test('does not send a printer start command after a rejected upload', async () => {
  const { uploadId } = await stage();
  wire.setOverride(({ path }) =>
    path === '/uploadGcode' ? { code: -1, message: 'Rejected in test' } : undefined
  );
  const result = await start(uploadId);
  expect(result.status).toBe(500);
  expect(result.payload.success).toBe(false);
  expect(wire.commands.map(({ path }) => path)).toEqual(['/uploadGcode']);
  expect(await firmwareState()).toBe('ready');
});

test('confirms pause, resume, and manual stop against printer telemetry', async ({ page }) => {
  await startSimulatedPrint();
  await openWithRememberedToken(page, webui, token, 'control');
  const outcome = page.locator('#job-command-status');
  let releasePause = () => {};
  const pauseGate = new Promise<void>((resolve) => {
    releasePause = resolve;
  });
  wire.setOverride(async ({ json }) => {
    if (json?.payload?.args.action === 'pause') await pauseGate;
    return undefined;
  });
  const pause = page.locator('#btn-pause');
  await pause.click();
  try {
    await expect(outcome).toHaveText('Pause requested');
    await expect(pause).toBeDisabled();
    await pause.evaluate((button: HTMLButtonElement) => button.click());
    await expect.poll(jobActions).toEqual(['pause']);
    expect(await firmwareState()).toBe('printing');
  } finally {
    releasePause();
  }
  await expect(outcome).toHaveText('Paused', timeout);
  expect(await firmwareState()).toBe('pause');

  const resume = page.locator('#btn-resume');
  await resume.click();
  await expect(outcome).toHaveText('Resumed', timeout);
  expect(await firmwareState()).toBe('printing');

  const cancel = page.locator('#btn-cancel');
  page.once('dialog', async (dialog) => dialog.dismiss());
  await cancel.click();
  expect(jobActions()).toEqual(['pause', 'continue']);
  page.once('dialog', async (dialog) => dialog.accept());
  await cancel.click();
  await expect(outcome).toHaveText('Stopped', timeout);
  expect(await firmwareState()).toBe('cancel');
  expect(jobActions()).toEqual(['pause', 'continue', 'cancel']);
});

test('rejects stale commands, reports an unapplied stop, and dispatches one guarded PrintGuard stop', async ({
  page,
}) => {
  await startSimulatedPrint();
  const stale = await command('control/cancel', {
    expectedJob: { fileName, observedAt: Date.now() - 30_000 },
  });
  expect(stale.status).toBe(409);
  expect(wire.commands).toHaveLength(0);

  await page.clock.install();
  await openWithRememberedToken(page, webui, token, 'control');
  wire.setOverride(({ json }) =>
    json?.payload?.args.action === 'cancel' ? acknowledged : undefined
  );
  const outcome = page.locator('#job-command-status');
  page.once('dialog', async (dialog) => dialog.accept());
  const received = page.waitForResponse((response) =>
    response.url().endsWith('/api/printer/control/cancel')
  );
  await page.locator('#btn-cancel').click();
  const accepted = await received;
  expect(accepted.ok()).toBe(true);
  await expect(outcome).toHaveText('Stop requested');
  expect(await firmwareState()).toBe('printing');
  const replay = await command('control/cancel', accepted.request().postDataJSON());
  expect(replay.status).toBe(409);
  await page.clock.fastForward(31_000);
  await expect(outcome).toHaveText('Printer did not confirm the command');
  expect(jobActions()).toEqual(['cancel']);

  wire.setOverride();
  await emulatorPost('/__simulate', { action: 'jump', percent: 20 });
  const detail = await readEmulatorDetail(printer);
  const duration = detail.printDuration;
  if (!duration || duration < 60 || detail.printFileName !== fileName)
    throw new Error('The test needs a mature simulated print');
  const now = Date.now() / 1000;
  const runId = 'a'.repeat(32);
  const attemptId = '1796845300848078542';
  const policy = '{"threshold":0.75}';
  const observation = { job: fileName, observed_at: now, duration, state: 'printing' };
  const status = {
    checked_at: now,
    sampled_at: now,
    run_id: runId,
    printer_serial: printer.serial,
    policy_revision: createHash('sha256').update(policy).digest('hex'),
    arming_ready: true,
    observation,
    flagged_frames: 3,
    defect_score: 0.96,
    threshold: 0.75,
  };
  await writeFile(path.join(guardDir, 'policy.json'), policy);
  const statusPath = path.join(guardDir, 'status.json');
  await writeFile(statusPath, JSON.stringify({ ...status, state: 'scoring', action: 'alert' }));
  const arm = await fetch(`${webui.baseUrl}/api/printguard/action?contextId=${contextId}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'cancel', runId }),
  });
  expect(arm.status, await arm.text()).toBe(202);
  const { revision } = JSON.parse(
    await readFile(path.join(guardDir, 'control/action.json'), 'utf8')
  );
  await writeFile(
    statusPath,
    JSON.stringify({
      ...status,
      state: 'cancel-check',
      action: 'cancel',
      action_revision: revision,
      cancel_attempt: { id: attemptId, at: now, state: 'requested', run_id: runId, observation },
    })
  );
  const cancelBody = {
    contextId,
    runId,
    revision,
    attemptId,
    printerSerial: printer.serial,
    expectedJob: { fileName, observedAt: Math.floor(now * 1000), elapsedSeconds: duration },
  };
  const automated = await postJson<CommandResult>(
    webui,
    token,
    '/api/printguard/cancel',
    cancelBody
  );
  expect(automated.status, automated.payload.error).toBe(200);
  await expect.poll(firmwareState, timeout).toBe('cancel');
  expect((await postJson(webui, token, '/api/printguard/cancel', cancelBody)).status).toBe(409);
  expect(jobActions()).toEqual(['cancel', 'cancel']);
});

test('sends exact bed, four-tool, and chamber commands with independent heater readback', async () => {
  const expected = {
    platform: noChange,
    chamber: noChange,
    leftNozzle: noChange,
    rightNozzle: noChange,
    nozzles: [noChange, noChange, noChange, noChange],
  };
  async function change(endpoint: string, args: Record<string, unknown>, temperature?: number) {
    const result = await command(
      `temperature/${endpoint}`,
      temperature === undefined ? undefined : { temperature }
    );
    expect(result.status, result.payload.error).toBe(200);
    expect(wire.commands.at(-1)?.json?.payload).toEqual({
      cmd: 'temperatureCtl_cmd',
      args: { ...expected, ...args },
    });
  }

  await change('bed', { platform: 60 }, 60);
  expect((await readEmulatorDetail(printer)).platTargetTemp).toBe(60);
  await change('bed/off', { platform: -100 });
  expect((await readEmulatorDetail(printer)).platTargetTemp).toBe(0);

  const targets = [0, 0, 0, 0];
  for (const index of targets.keys()) {
    const target = 205 + index * 5;
    const nozzles = expected.nozzles.map((value, tool) => (tool === index ? target : value));
    await change(`tool/${index}`, { nozzles }, target);
    targets[index] = target;
    expect((await readEmulatorDetail(printer)).nozzleTargetTemps).toEqual(targets);
  }
  for (const index of targets.keys()) {
    const nozzles = expected.nozzles.map((value, tool) => (tool === index ? 0 : value));
    await change(`tool/${index}/off`, { nozzles });
    targets[index] = 0;
    expect((await readEmulatorDetail(printer)).nozzleTargetTemps).toEqual(targets);
  }

  await change('chamber', { chamber: 60 }, 60);
  expect((await readEmulatorDetail(printer)).chamberTargetTemp).toBe(60);
  await change('chamber/off', { chamber: -100 });
  expect((await readEmulatorDetail(printer)).chamberTargetTemp).toBe(0);
  expect(wire.commands).toHaveLength(12);
});

test('sends exact LED on and off commands with printer readback', async () => {
  for (const [endpoint, status] of [
    ['led-on', 'open'],
    ['led-off', 'close'],
  ]) {
    const result = await command(`control/${endpoint}`);
    expect(result.status, result.payload.error).toBe(200);
    expect(wire.commands.at(-1)?.json?.payload).toEqual({
      cmd: 'lightControl_cmd',
      args: { status },
    });
    expect((await readEmulatorDetail(printer)).lightStatus).toBe(status);
  }
  expect(wire.commands).toHaveLength(2);
});
