/** @fileoverview Responsive layout, print controls, and camera playback using mocked printer telemetry. */

import { expect, test, type WebSocketRoute } from '@playwright/test';
import { fetchApiToken, openWithRememberedToken } from './helpers/api';
import { type StandaloneWebUI, startStandaloneWebUI } from './helpers/standalone-server';

const CONTEXT_ID = 'responsive-dashboard-test';

test.describe('Responsive dashboard', () => {
  let webui: StandaloneWebUI;
  let token: string;

  test.beforeAll(async () => {
    webui = await startStandaloneWebUI({ printers: [] });
    token = await fetchApiToken(webui);
  });

  test.afterAll(async () => {
    await webui?.stop();
  });

  test('keeps print controls reachable and preserves camera playback across viewports', async ({
    page,
  }) => {
    let statusSocket: WebSocketRoute | undefined;
    let cameraSocket: WebSocketRoute | undefined;
    let cameraRequests = 0;
    let cameraConnections = 0;
    let stopRequestedAt = 0;
    const stopRequests: unknown[] = [];

    function sendPrinterState(printerState: string, observedAt = Date.now()): void {
      if (!statusSocket) throw new Error('Dashboard did not open a status WebSocket');
      statusSocket.send(
        JSON.stringify({
          type: 'STATUS_UPDATE',
          status: {
            contextId: CONTEXT_ID,
            printerConnected: true,
            printerState,
            observedAt,
            statusAgeMs: 0,
            jobName: 'Mock print',
            bedTemperature: 55,
            bedTargetTemperature: 55,
            nozzleTemperature: 220,
            nozzleTargetTemperature: 220,
            progress: 0.5,
            timeRemaining: 40,
            completionTime: new Date(Date.now() + 40 * 60_000).toISOString(),
          },
        })
      );
    }

    const jpeg = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Unable to generate a camera frame');
      context.fillStyle = '#36a254';
      context.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg').split(',')[1];
    });

    await page.route('**/api/contexts', (route) =>
      route.fulfill({
        json: {
          success: true,
          activeContextId: CONTEXT_ID,
          contexts: [
            {
              id: CONTEXT_ID,
              name: 'Mock Creator 5 Pro',
              model: 'Creator 5 Pro',
              ipAddress: '127.0.0.1',
              serialNumber: CONTEXT_ID,
              isActive: true,
            },
          ],
        },
      })
    );
    await page.route('**/api/printer/features', (route) =>
      route.fulfill({
        json: {
          success: true,
          features: {
            hasCamera: true,
            hasLED: true,
            hasFiltration: false,
            hasMaterialStation: false,
            isCreator5Pro: true,
            hasMultiTool: true,
            canPause: true,
            canResume: true,
            canCancel: true,
          },
        },
      })
    );
    await page.route(
      (url) => url.pathname === '/api/camera/proxy-config',
      (route) => {
        cameraRequests++;
        return route.fulfill({
          json: { success: true, wsUrl: '/camera-test-feed', mode: 'mjpeg' },
        });
      }
    );
    await page.route('**/api/printguard/status?*', (route) =>
      route.fulfill({
        json: { available: true, state: 'scoring', action: 'cancel', threshold: 0.9 },
      })
    );
    await page.route('**/api/printer/control/cancel', (route) => {
      stopRequests.push(route.request().postDataJSON());
      stopRequestedAt = Date.now();
      return route.fulfill({ json: { success: true, requestedAt: stopRequestedAt } });
    });
    await page.routeWebSocket(
      (url) => url.pathname === '/ws',
      (socket) => {
        statusSocket = socket;
      }
    );
    await page.routeWebSocket(
      (url) => url.pathname === '/camera-test-feed',
      (socket) => {
        cameraConnections++;
        cameraSocket = socket;
        socket.onMessage(() => socket.send(Buffer.from(jpeg, 'base64')));
      }
    );

    // A saved pre-update layout could still shrink Controls to a clipped height.
    await page.addInitScript((serial) => {
      localStorage.setItem(
        `flashforge-webui-layout-${serial}`,
        JSON.stringify({
          layout: { components: { controls: { x: 6, y: 0, w: 6, h: 4, minH: 2 } } },
        })
      );
    }, CONTEXT_ID);
    await openWithRememberedToken(page, webui, token);
    await expect(page.locator('#control-grid .controls-content')).toHaveJSProperty('scrollTop', 0);
    const controlsFit = await page
      .locator('#control-grid .controls-content')
      .evaluate((element) => element.scrollHeight <= element.clientHeight);
    expect(controlsFit).toBe(true);

    const video = page.locator('#camera-container video-rtc video');
    await expect(video).toHaveAttribute('poster', /^data:image\/jpeg;base64,/);
    await expect(page.locator('#camera-placeholder')).toBeHidden();
    await expect(page.locator('#camera-panel > #printguard-panel')).toContainText(
      'Auto-stop enabled'
    );
    await expect(page.locator('#filtration-panel')).toBeHidden();

    sendPrinterState('Printing');
    await expect(page.locator('#btn-pause')).toBeEnabled();
    await expect(page.locator('#time-remaining')).not.toHaveText('--:--');
    await expect(page.locator('#finishes-at')).toHaveText(/\d+:\d{2} [AP]M/);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#webui-grid-mobile #camera-container video')).toHaveAttribute(
      'poster',
      /^data:image\/jpeg;base64,/
    );
    await expect(page.locator('#webui-grid-mobile #printguard-panel')).toBeVisible();
    expect(cameraRequests).toBe(1);
    expect(cameraConnections).toBe(1);
    await expect(page.getByRole('button', { name: 'Cancel Print', exact: true })).toBeInViewport();
    await page.locator('.main-layout').evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(page.locator('#btn-pause')).toBeInViewport();

    await page.setViewportSize({ width: 320, height: 700 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await expect(page.locator('#btn-cancel')).toBeInViewport();
    await page.getByRole('button', { name: 'WebUI Settings' }).click();
    await expect(page.locator('#settings-modal')).toBeVisible();
    await expect(page.locator('#toggle-filtration-tvoc')).toBeDisabled();
    await page.locator('#close-settings').click();

    const cancelButton = page.getByRole('button', { name: 'Cancel Print', exact: true });
    const dismissedDialog = page.waitForEvent('dialog');
    const dismissedClick = cancelButton.click();
    const dismissal = await dismissedDialog;
    expect(dismissal.message()).toBe('Stop printing Mock print?');
    await dismissal.dismiss();
    await dismissedClick;
    expect(stopRequests).toHaveLength(0);

    const acceptedDialog = page.waitForEvent('dialog');
    const acceptedClick = cancelButton.click();
    await (await acceptedDialog).accept();
    await acceptedClick;
    await expect.poll(() => stopRequests.length).toBe(1);
    expect(stopRequests[0]).toMatchObject({
      contextId: CONTEXT_ID,
      expectedJob: { fileName: 'Mock print' },
    });
    await expect(page.locator('#job-command-status')).toHaveText('Stop requested');
    await expect(cancelButton).toBeDisabled();
    sendPrinterState('Canceling', stopRequestedAt + 1);
    await expect(page.locator('#printer-status')).toHaveText('Canceling');
    await expect(page.locator('#job-command-status')).toHaveText('Stop requested');
    sendPrinterState('Cancelled', stopRequestedAt + 2);
    await expect(page.locator('#job-command-status')).toHaveText('Stopped');
    await expect(page.locator('#job-command-status')).toBeInViewport();

    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.locator('#webui-grid-desktop #camera-container video')).toHaveAttribute(
      'poster',
      /^data:image\/jpeg;base64,/
    );
    await page.clock.install();
    await cameraSocket?.close();
    await page.clock.fastForward(15_000);
    await expect.poll(() => cameraConnections).toBe(2);
    expect(cameraRequests).toBe(1);

    await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
    await expect.poll(() => cameraRequests).toBe(2);
    await expect.poll(() => cameraConnections).toBe(3);
    await expect(video).toHaveAttribute('poster', /^data:image\/jpeg;base64,/);
  });
});
