/** @fileoverview Drives the Creator 5 print adjustments against a strict loopback firmware fixture. */

import { expect, test } from '@playwright/test';
import type express from 'express';
import {
  startTestServer,
  type TestServerHandle,
} from '../../../src/webui/server/routes/test-server';
import { fetchApiToken, openWithRememberedToken } from './helpers/api';
import {
  type StandalonePrinter,
  type StandaloneWebUI,
  startStandaloneWebUI,
} from './helpers/standalone-server';

const printer: StandalonePrinter = {
  label: 'Creator 5 Pro settings fixture',
  model: 'creator-5-pro',
  serial: 'SIMULATED-CREATOR5-ADJUSTMENTS',
  checkCode: 'test-only',
  machineName: 'AdjustmentFixture',
  tcpPort: 19999,
  httpPort: 0,
};

test('changes only the requested Creator 5 print setting and waits for firmware readback', async ({
  page,
}) => {
  const settings = { speed: 110, zAxisCompensation: 0.1, chamberFan: 37, coolingFan: 42 };
  const commands: Record<string, number>[] = [];
  let reportsChanges = true;

  const firmware: TestServerHandle = await startTestServer((app: express.Application) => {
    app.post('/detail', (_req, res) => {
      res.json({
        code: 0,
        message: 'Success',
        detail: {
          pid: 41,
          model: 'Creator 5 Pro',
          name: printer.machineName,
          serialNumber: printer.serial,
          firmwareVersion: '2.0.0',
          status: 'printing',
          printFileName: 'Adjustment test.3mf',
          printDuration: 120,
          printLayer: 7,
          targetPrintLayer: 20,
          printProgress: 0.35,
          printSpeedAdjust: settings.speed,
          zAxisCompensation: settings.zAxisCompensation,
          chamberFanSpeed: settings.chamberFan,
          coolingFanSpeed: settings.coolingFan,
          nozzleTemps: [20, 20, 20, 20],
          nozzleTargetTemps: [0, 0, 0, 0],
        },
      });
    });

    app.post('/checkCode', (_req, res) => {
      res.json({ code: 0, message: 'Success' });
    });
    app.post('/product', (_req, res) => {
      res.json({ code: 0, message: 'Success', product: { lightCtrlState: 1 } });
    });
    app.post('/control', (req, res) => {
      const payload = req.body?.payload;
      if (payload?.cmd !== 'printerCtl_cmd' || !payload.args) {
        res.status(400).json({ code: -1, message: 'Unexpected fixture command' });
        return;
      }

      const args = payload.args as Record<string, number>;
      commands.push(args);
      if (reportsChanges) {
        for (const name of Object.keys(settings) as Array<keyof typeof settings>) {
          if (typeof args[name] !== 'number' || args[name] === -200) continue;
          settings[name] = name === 'zAxisCompensation' && args[name] === -100 ? 0 : args[name];
        }
      }
      res.json({ code: 0, message: 'Success' });
    });
  });

  let webui: StandaloneWebUI | undefined;
  try {
    webui = await startStandaloneWebUI({
      printers: [],
      seedPrinters: [{ ...printer, httpPort: Number(new URL(firmware.baseUrl).port) }],
    });
    await openWithRememberedToken(page, webui, await fetchApiToken(webui), 'control');

    await page.locator('#btn-adjust-print').click();
    const dialog = page.locator('#print-adjustments-dialog');
    await expect(dialog).toBeVisible();
    const speed = dialog.locator('#print-speed-input');
    const offset = dialog.locator('#z-offset-input');
    const status = dialog.locator('#print-adjustments-status');
    await expect(speed).toHaveValue('110');
    await expect(offset).toHaveValue('0.1');

    await speed.fill('125');
    await dialog.locator('#apply-print-speed').click();
    await expect(status).toHaveText('Print speed confirmed at 125%.', { timeout: 10_000 });
    expect(commands[0]).toEqual({
      speed: 125,
      zAxisCompensation: -200,
      chamberFan: -200,
      coolingFan: -200,
    });
    expect(settings).toEqual({
      speed: 125,
      zAxisCompensation: 0.1,
      chamberFan: 37,
      coolingFan: 42,
    });

    await offset.fill('-0.12');
    await dialog.locator('#apply-z-offset').click();
    await expect(status).toHaveText('Z offset confirmed at -0.12 mm.', { timeout: 10_000 });
    expect(commands[1]).toEqual({
      speed: -200,
      zAxisCompensation: -0.12,
      chamberFan: -200,
      coolingFan: -200,
    });
    expect(settings.zAxisCompensation).toBe(-0.12);

    await dialog.locator('#reset-z-offset').click();
    await expect(status).toHaveText('Z offset confirmed at 0 mm.', { timeout: 10_000 });
    expect(commands[2]).toEqual({
      speed: -200,
      zAxisCompensation: -100,
      chamberFan: -200,
      coolingFan: -200,
    });
    expect(settings).toEqual({ speed: 125, zAxisCompensation: 0, chamberFan: 37, coolingFan: 42 });

    reportsChanges = false;
    await speed.fill('135');
    await dialog.locator('#apply-print-speed').click();
    await expect(status).toHaveText(/did not confirm|unconfirmed/i, { timeout: 20_000 });
    expect(commands).toHaveLength(4);
    expect(settings.speed).toBe(125);
  } finally {
    try {
      await webui?.stop();
    } finally {
      await firmware.close();
    }
  }
});
