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
    await page.clock.install();
    let statusSocket: WebSocketRoute | undefined;
    let cameraSocket: WebSocketRoute | undefined;
    let cameraRequests = 0;
    let cameraConnections = 0;
    let stopRequestedAt = 0;
    let printGuardAction = 'cancel';
    let printGuardAcknowledged = true;
    const printGuardRun = 'a'.repeat(32);
    const stopRequests: unknown[] = [];
    const historyRequests: boolean[] = [];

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
    await page.route('**/api/printguard/status?*', (route) => {
      const includeHistory =
        new URL(route.request().url()).searchParams.get('includeHistory') === '1';
      historyRequests.push(includeHistory);
      return route.fulfill({
        json: {
          available: true,
          state: 'scoring',
          action: printGuardAcknowledged ? printGuardAction : 'alert',
          canChangeAutoStop: true,
          canArm: printGuardAction === 'alert',
          armingPending: printGuardAction === 'cancel' && !printGuardAcknowledged,
          runId: printGuardRun,
          lastAlert: {
            at: Date.now() / 1000,
            score: 0.94,
            job: 'Mock print',
            evidenceId: '20261210T190302123456Z',
          },
          threshold: 0.9,
          recentScores: includeHistory
            ? Array.from({ length: 5 }, (_, index) => ({
                score: (index + 1) / 100,
                sampledAt: Date.now() / 1000 - index * 20,
              }))
            : undefined,
        },
      });
    });
    await page.route('**/api/printguard/action?*', (route) => {
      const request = route.request().postDataJSON();
      printGuardAction = request.action;
      if (printGuardAction === 'cancel') {
        expect(request.runId).toBe(printGuardRun);
        printGuardAcknowledged = false;
      }
      return route.fulfill({ json: { action: printGuardAction } });
    });
    await page.route('**/api/printguard/evidence?*', (route) => {
      const params = new URL(route.request().url()).searchParams;
      expect(params.get('kind')).toBe('alert');
      expect(params.get('id')).toBe('20261210T190302123456Z');
      return route.fulfill({ contentType: 'image/jpeg', body: Buffer.from(jpeg, 'base64') });
    });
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
      const layoutKey = `flashforge-webui-layout-${serial}`;
      if (!localStorage.getItem(layoutKey)) {
        localStorage.setItem(
          layoutKey,
          JSON.stringify({
            layout: { components: { controls: { x: 6, y: 0, w: 6, h: 4, minH: 2 } } },
          })
        );
      }
      const settingsKey = `flashforge-webui-settings-${serial}`;
      if (!localStorage.getItem(settingsKey)) {
        localStorage.setItem(
          settingsKey,
          JSON.stringify({
            visibleComponents: [
              'camera',
              'controls',
              'printer-state',
              'job-progress',
              'creator5-temperature',
            ],
            editMode: false,
          })
        );
      }
    }, CONTEXT_ID);
    await openWithRememberedToken(page, webui, token);
    await expect(page.locator('#control-grid .controls-content')).toHaveJSProperty('scrollTop', 0);
    const controlsFit = await page
      .locator('#control-grid .controls-content')
      .evaluate((element) => element.scrollHeight <= element.clientHeight);
    expect(controlsFit).toBe(true);

    const video = page.locator('#camera-container video-rtc video');
    await expect(video).toHaveAttribute('poster', /^data:image\/jpeg;base64,/);
    const cdp = await page.context().newCDPSession(page);
    const { result: doc } = await cdp.send('Runtime.evaluate', { expression: 'document' });
    if (!doc.objectId) throw new Error('Could not inspect camera visibility listeners');
    const documentId = doc.objectId;
    const countVisibilityListeners = async () =>
      (await cdp.send('DOMDebugger.getEventListeners', { objectId: documentId })).listeners.filter(
        ({ type }) => type === 'visibilitychange'
      ).length;
    const initialListeners = await countVisibilityListeners();
    await expect(page.locator('#camera-placeholder')).toBeHidden();
    await expect(page.locator('#camera-panel #printguard-panel')).toHaveCount(0);
    await expect(page.locator('#webui-grid-desktop .printguard-card')).toContainText(
      'Auto-stop armed for this print'
    );
    await expect(page.locator('#filtration-panel')).toBeHidden();

    sendPrinterState('Printing');
    const mode = page.locator('#printer-mode-toggle');
    await expect(mode).toHaveText('View mode');
    await expect(page.locator('#btn-cancel')).toHaveJSProperty('inert', true);
    await expect(page.locator('#btn-upload-job')).toHaveJSProperty('inert', true);
    await expect(page.locator('[data-printguard="auto-stop"]')).toHaveJSProperty('inert', true);
    await expect(page.locator('#btn-refresh')).toHaveJSProperty('inert', false);
    const guardedRequests = await page.evaluate(async () => {
      const transportUrl = '/core/Transport.js';
      const { apiRequest } = await import(transportUrl);
      return Promise.all(
        [
          ['/api/printer/control/cancel', 'POST'],
          ['/api/printguard/action', 'PUT'],
        ].map(async ([path, method]) => {
          try {
            await apiRequest(path, { method });
            return 'allowed';
          } catch (error) {
            return (error as Error).message;
          }
        })
      );
    });
    expect(guardedRequests).toEqual(Array(2).fill('Switch to Control mode to change the printer.'));
    expect(stopRequests).toHaveLength(0);

    await mode.click();
    await expect(mode).toHaveText('Control mode');
    await expect(page.locator('#btn-cancel')).toHaveJSProperty('inert', false);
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
    await expect(page.locator('#toggle-edit-mode')).toBeHidden();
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
    await cameraSocket?.close();
    await page.clock.fastForward(15_000);
    await expect.poll(() => cameraConnections).toBe(2);
    expect(cameraRequests).toBe(1);

    await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
    await expect.poll(() => cameraRequests).toBe(2);
    await expect.poll(() => cameraConnections).toBe(3);
    await expect(video).toHaveAttribute('poster', /^data:image\/jpeg;base64,/);
    expect(await countVisibilityListeners()).toBe(initialListeners);

    const guard = page.locator('.printguard-card');
    await guard.getByText('Recent defect scores').click();
    await expect(guard.locator('[data-printguard="samples"] li')).toHaveCount(5);
    await guard.getByRole('button', { name: 'Disarm Auto-stop' }).click();
    await expect(guard.getByText('Alerts only')).toBeVisible();
    await guard.getByRole('button', { name: 'View alert snapshot' }).click();
    await expect(page.getByRole('dialog', { name: 'PrintGuard alert snapshot' })).toBeVisible();
    await expect(page.locator('#printguard-evidence-image')).toBeVisible();
    await page.locator('#printguard-evidence').getByRole('button', { name: 'Close' }).click();
    await guard.getByRole('button', { name: 'Arm Auto-stop for this print' }).click();
    await expect(guard.getByText('Arming for this print…')).toBeVisible();
    printGuardAcknowledged = true;
    await expect
      .poll(async () => {
        await page.clock.fastForward(10_100);
        return guard.getByText('Auto-stop armed for this print').isVisible();
      })
      .toBe(true);

    await page.getByRole('button', { name: 'WebUI Settings' }).click();
    await expect(page.locator('#toggle-edit-mode')).toBeVisible();
    await expect(
      page.locator('#settings-modal input[data-component-id]:visible:disabled')
    ).toHaveCount(0);
    for (const id of ['temp-control', 'filtration-tvoc', 'spoolman-tracker', 'ifs-station']) {
      await expect(page.locator(`label:has(#toggle-${id})`)).toBeHidden();
    }
    await expect(page.locator('#toggle-creator5-temperature')).toBeChecked();
    await expect(page.locator('#toggle-printguard')).toBeChecked();
    await page.locator('#toggle-camera').uncheck();
    await page.locator('#save-settings-btn').click();
    await expect(page.locator('#camera-panel')).toBeHidden();
    expect(await countVisibilityListeners()).toBe(initialListeners - 1);
    await cdp.detach();
    await expect(guard).toBeVisible();
    await page.reload();
    await expect(mode).toHaveText('Control mode');
    await expect(page.locator('.printguard-card')).toBeVisible();
    await expect(page.locator('#camera-panel')).toBeHidden();

    const edit = page.locator('#edit-mode-toggle');
    await edit.click();
    await expect(edit).toHaveAttribute('aria-pressed', 'true');
    const widget = page.locator('#webui-grid-desktop > #printguard');
    await widget.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await widget.hover();
    const resize = widget.locator('.ui-resizable-se');
    await expect(resize).toBeVisible();
    const corner = await resize.boundingBox();
    if (!corner) throw new Error('PrintGuard resize handle is unavailable');
    const initialHeight = Number(await widget.getAttribute('gs-h'));
    const x = corner.x + corner.width / 2;
    const y = corner.y + corner.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 86, { steps: 10 });
    await page.mouse.up();
    await expect(widget).toHaveAttribute('gs-h', String(initialHeight - 1));

    await widget.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    const dragHandle = widget.locator('.panel-header');
    await dragHandle.hover();
    const title = await dragHandle.boundingBox();
    const grid = await page.locator('#webui-grid-desktop').boundingBox();
    if (!title || !grid) throw new Error('PrintGuard drag handle is unavailable');
    const initialColumn = Number(await widget.getAttribute('gs-x'));
    const dragX = title.x + title.width / 2;
    const dragY = title.y + title.height / 2;
    const destinationColumn = initialColumn < 3 ? 6 : 0;
    await page.mouse.move(dragX, dragY);
    await page.mouse.down();
    await page.mouse.move(dragX + ((destinationColumn - initialColumn) * grid.width) / 12, dragY, {
      steps: 15,
    });
    await page.mouse.up();
    await expect
      .poll(async () => Number(await widget.getAttribute('gs-x')))
      .not.toBe(initialColumn);

    await edit.click();
    await page.reload();
    await expect(widget).toHaveAttribute('gs-h', String(initialHeight - 1));

    await page.getByRole('button', { name: 'WebUI Settings' }).click();
    await page.locator('#toggle-printguard').uncheck();
    await page.locator('#save-settings-btn').click();
    await expect(widget).toBeHidden();
    await page.clock.fastForward(10_100);
    await expect.poll(() => historyRequests.at(-1)).toBe(false);
  });
});
