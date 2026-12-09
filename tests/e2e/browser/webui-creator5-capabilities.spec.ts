/** @fileoverview Verifies Creator 5 door telemetry and command gating against loopback firmware fixtures. */

import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import { WebSocket } from 'ws';
import { fetchApiToken, openWithRememberedToken, postJson, resolveContextId } from './helpers/api';
import {
  type StandalonePrinter,
  type StandaloneWebUI,
  startStandaloneWebUI,
} from './helpers/standalone-server';

async function createPrinterFixture(pro: boolean) {
  const serial = pro ? 'FF-TEST-PRO' : 'FF-TEST-BASE';
  const machineName = pro ? 'E2ECreatorPro' : 'E2ECreatorBase';
  const modelName = pro ? 'Creator 5 Pro' : 'Creator 5';
  let doorStatus: string | undefined = 'close';
  const forwardedCommands: string[] = [];
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    res.setHeader('Content-Type', 'application/json');
    switch (pathname) {
      case '/detail':
        res.end(
          JSON.stringify({
            code: 0,
            message: 'Success',
            detail: {
              status: 'ready',
              pid: pro ? 41 : 40,
              model: modelName,
              name: machineName,
              serialNumber: serial,
              firmwareVersion: '2.0.0',
              doorStatus,
              platTemp: 21,
              nozzleTemps: [22, 22, 23, 23],
              nozzleTargetTemps: [0, 0, 0, 0],
            },
          })
        );
        break;
      case '/product':
        // Simulate advertised fan hardware plus a firmware that ACKs unsupported
        // commands. Neither signal should enable controls on the Creator 5.
        res.end(
          JSON.stringify({
            code: 0,
            message: 'Success',
            product: {
              lightCtrlState: 1,
              internalFanCtrlState: 1,
              externalFanCtrlState: 1,
            },
          })
        );
        break;
      case '/control':
        forwardedCommands.push(pathname);
        req.resume();
        res.end(JSON.stringify({ code: 0, message: 'Success' }));
        break;
      default:
        res.writeHead(404).end(JSON.stringify({ code: -1, message: 'Unknown endpoint' }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback fixture port');
  const printer: StandalonePrinter = {
    label: modelName,
    model: pro ? 'creator-5-pro' : 'creator-5',
    serial,
    checkCode: 'fixture-code',
    machineName,
    tcpPort: pro ? 18899 : 18999,
    httpPort: address.port,
  };

  return {
    printer,
    forwardedCommands,
    setDoorStatus(value?: string) {
      doorStatus = value;
    },
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

async function sendRawGCode(baseUrl: string, token: string, gcode: string): Promise<unknown> {
  const url = new URL('/ws', baseUrl);
  url.protocol = 'ws:';
  url.searchParams.set('token', token);
  const websocket = new WebSocket(url);
  try {
    await once(websocket, 'open');
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('Raw G-code did not return a result')),
        5000
      );
      websocket.on('message', (data) => {
        const message = JSON.parse(data.toString());
        if (message.type === 'COMMAND_RESULT') {
          clearTimeout(timeout);
          resolve(message);
        }
      });
      websocket.send(JSON.stringify({ command: 'EXECUTE_GCODE', gcode }));
    });
  } finally {
    websocket.close();
  }
}

test.describe('Creator 5 firmware capabilities', () => {
  let pro: Awaited<ReturnType<typeof createPrinterFixture>>;
  let base: Awaited<ReturnType<typeof createPrinterFixture>>;
  let webui: StandaloneWebUI;
  let token: string;
  let proContext: string;
  let baseContext: string;

  test.beforeAll(async () => {
    pro = await createPrinterFixture(true);
    base = await createPrinterFixture(false);
    webui = await startStandaloneWebUI({ printers: [], seedPrinters: [pro.printer, base.printer] });
    token = await fetchApiToken(webui);
    proContext = await resolveContextId(webui, token, pro.printer.machineName);
    baseContext = await resolveContextId(webui, token, base.printer.machineName);
  });

  test.afterAll(async () => {
    await webui?.stop();
    await Promise.all([pro?.stop(), base?.stop()]);
  });

  test('shows the Pro door and lid state and expires its last reading', async ({ page }) => {
    let holdStatus = false;
    await page.clock.install();
    await page.routeWebSocket(
      (url) => url.pathname === '/ws',
      (route) => {
        const upstream = route.connectToServer();
        upstream.onMessage((data) => {
          if (!holdStatus || JSON.parse(data.toString()).type !== 'STATUS_UPDATE') route.send(data);
        });
      }
    );

    await openWithRememberedToken(page, webui, token);
    await page.locator('#printer-select').selectOption(proContext);
    const reading = page.locator('#printer-door-status');
    await expect(reading).toBeVisible();
    await expect(reading).toHaveText('Closed');

    pro.setDoorStatus('open');
    await expect(reading).toHaveText('Door or lid open');
    pro.setDoorStatus();
    await expect(reading).toHaveText('Unknown');

    pro.setDoorStatus('close');
    await expect(reading).toHaveText('Closed');
    holdStatus = true;
    await page.clock.fastForward(15_100);
    await expect(reading).toHaveText('Unknown');

    holdStatus = false;
    await page.locator('#printer-select').selectOption(baseContext);
    await expect(page.locator('#printer-select')).toHaveValue(baseContext);
    await expect(reading).toBeHidden();
  });

  test('rejects stock HTTP command gaps locally on both Creator 5 variants', async ({ page }) => {
    for (const contextId of [proContext, baseContext]) {
      const features = await page.request.get(`${webui.baseUrl}/api/printer/features`, {
        headers: { Authorization: `Bearer ${token}` },
        params: { contextId },
      });
      expect(await features.json()).toMatchObject({
        success: true,
        features: {
          hasFiltration: false,
          gcodeCommands: { available: false },
        },
      });

      const selection = await postJson(webui, token, '/api/contexts/switch', { contextId });
      expect(selection.status).toBe(200);
      const home = await postJson(webui, token, '/api/printer/control/home', { contextId });
      expect(home).toMatchObject({
        status: 400,
        payload: { error: 'Manual homing is unavailable on this printer' },
      });
      for (const action of ['external', 'internal', 'off']) {
        const filtration = await postJson(webui, token, `/api/printer/filtration/${action}`, {
          contextId,
        });
        expect(filtration).toMatchObject({ status: 400, payload: { success: false } });
      }
      // G1 is the raw-code path a caller might otherwise try for a manual jog.
      for (const raw of ['G1 X1', 'M115']) {
        expect(await sendRawGCode(webui.baseUrl, token, raw)).toMatchObject({
          success: false,
          error: 'Raw G-code is unavailable on this printer',
        });
      }
      for (const action of ['load', 'unload']) {
        const response = await postJson(webui, token, `/api/printer/filament/${action}`, {
          contextId,
        });
        expect(response.status).toBe(404);
      }
    }

    expect(pro.forwardedCommands).toEqual([]);
    expect(base.forwardedCommands).toEqual([]);

    await openWithRememberedToken(page, webui, token);
    await expect(page.locator('#btn-home-axes')).toBeDisabled();
    await expect(page.locator('#filtration-panel')).toBeHidden();
    await page.getByRole('button', { name: 'WebUI Settings' }).click();
    await expect(page.locator('#creator5-http-limits')).toContainText('load or unload filament');
  });
});
