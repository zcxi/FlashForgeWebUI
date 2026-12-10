/**
 * @fileoverview Browser coverage for WebUI boot, cache-busted assets, and printer
 * context switching against the real standalone server.
 *
 * The asset checks are the reason this suite exists: a stale mix of cached and
 * rebuilt WebUI files produces icon and camera failures that no other surface sees.
 * They run against the server's real static middleware and its real build stamp.
 *
 * Context switching drives two Creator 5 Pro emulators to verify tab-local
 * telemetry and control against the real server.
 *
 * Ported from FlashForgeUI-Electron's browser smoke suite.
 */

import { resolve } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { openWithRememberedToken, postJson, readEmulatorDetail } from './helpers/api';
import {
  type StandaloneWebUI,
  startStandaloneWebUI,
  WEBUI_TEST_PASSWORD,
} from './helpers/standalone-server';
import { PRINTER_BY_MACHINE_NAME } from './helpers/targets';

/**
 * Login budget: the rate limiter allows 5 logins / 15 min / IP. This file spends
 * exactly: harness login (1), plus one UI login per test (2-4). Any new test that
 * logs in must first shave one.
 */

/** Logs in through the UI and waits for the dashboard to come up. */
const signIn = async (page: Page, webui: StandaloneWebUI): Promise<void> => {
  await page.goto(webui.baseUrl, { waitUntil: 'domcontentloaded' });
  await page.fill('#password-input', WEBUI_TEST_PASSWORD);
  await page.click('#login-button');
  await expect(page.locator('#main-ui')).toBeVisible();
};

interface ContextsPayload {
  contexts: Array<{ id: string; name: string; isActive: boolean }>;
  activeContextId: string | null;
}

/**
 * Gets a token straight from the auth API.
 *
 * Deliberately independent of whatever the browser stored: these assertions exist to
 * check the server's view of the world, so they must not fail merely because the
 * client keeps its token somewhere other than localStorage.
 */
const apiToken = async (webui: StandaloneWebUI): Promise<string> => {
  const response = await fetch(`${webui.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: WEBUI_TEST_PASSWORD }),
  });
  const payload = (await response.json()) as { token?: string };
  if (!payload.token) {
    throw new Error('Could not obtain an API token for out-of-band assertions');
  }
  return payload.token;
};

const fetchContexts = async (webui: StandaloneWebUI, token: string): Promise<ContextsPayload> => {
  const response = await fetch(`${webui.baseUrl}/api/contexts`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.status, 'the contexts endpoint should accept a freshly issued token').toBe(200);
  return (await response.json()) as ContextsPayload;
};

const creator5Pro = PRINTER_BY_MACHINE_NAME['Matrix-Creator5Pro'];
const printers = [
  creator5Pro,
  {
    ...creator5Pro,
    label: 'Second Creator 5 Pro (emulated)',
    serial: 'E2E-WEBUI-C5PRO-B',
    machineName: 'Smoke-Creator5Pro-B',
    tcpPort: 9299,
    httpPort: 9298,
  },
];

function observeTelemetry(page: Page): string[] {
  const received: string[] = [];
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname !== '/ws') return;
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const message = JSON.parse(payload) as { type: string; status?: { contextId: string } };
      if (message.type === 'STATUS_UPDATE' && message.status) {
        received.push(message.status.contextId);
      }
    });
  });
  return received;
}

test.describe('WebUI smoke', () => {
  let webui: StandaloneWebUI;

  test.beforeAll(async () => {
    webui = await startStandaloneWebUI({ printers });
  });

  test.afterAll(async () => {
    await webui?.stop();
  });

  test('loads the built WebUI with versioned assets and without stale camera/icon errors', async ({
    page,
  }) => {
    const consoleMessages: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'warning' || message.type() === 'error') {
        consoleMessages.push(message.text());
      }
    });

    // Observed from the client, which is the side that decides what to request.
    const requestedPaths: string[] = [];
    page.on('request', (request) => {
      requestedPaths.push(new URL(request.url()).pathname);
    });

    await signIn(page, webui);
    await expect(page.locator('#connection-text')).toHaveText('Connected');

    const assetInfo = await page.evaluate(() => {
      const localAssetUrls = [
        ...Array.from(document.querySelectorAll('link[href]')).map(
          (element) => element.getAttribute('href') || ''
        ),
        ...Array.from(document.querySelectorAll('script[src]')).map(
          (element) => element.getAttribute('src') || ''
        ),
      ].filter((url) => url.length > 0 && !url.startsWith('http'));
      const inlineVideoImport = Array.from(document.querySelectorAll('script[type="module"]'))
        .map((element) => element.textContent || '')
        .find((content) => content.includes('video-rtc.js'));

      return {
        localAssetUrls,
        allVersioned: localAssetUrls.every((url) => url.includes('?v=')),
        inlineVideoImportVersioned: inlineVideoImport?.includes('video-rtc.js?v=') ?? false,
      };
    });

    expect(assetInfo.localAssetUrls.length).toBeGreaterThan(0);
    expect(assetInfo.allVersioned).toBe(true);
    expect(assetInfo.inlineVideoImportVersioned).toBe(true);

    // No camera is configured on an emulated printer, so the client must not try to
    // bootstrap a stream.
    expect(requestedPaths).not.toContain('/api/camera/proxy-config');

    expect(consoleMessages).not.toEqual(
      expect.arrayContaining([
        expect.stringContaining('icon name was not found'),
        expect.stringContaining('No camera URL provided by server'),
        expect.stringContaining('No WebSocket URL provided for camera stream'),
      ])
    );
  });

  test('serves every referenced asset without a stale or missing file', async ({ page }) => {
    const failures: string[] = [];
    page.on('response', (response) => {
      if (response.status() >= 400) {
        failures.push(`${response.status()} ${new URL(response.url()).pathname}`);
      }
    });

    await signIn(page, webui);
    await expect(page.locator('#connection-text')).toHaveText('Connected');

    // A 404 on a versioned asset is exactly the stale-build symptom this suite guards,
    // and against the real static middleware it is observable here.
    expect(
      failures,
      `the WebUI requested resources the server could not serve:\n${failures.join('\n')}`
    ).toEqual([]);
  });

  test('keeps telemetry, commands and a staged job on the selected Creator 5 Pro across tabs', async ({
    page,
    context,
  }) => {
    const token = await apiToken(webui);
    const before = await fetchContexts(webui, token);
    const target = before.contexts.find((printer) => !printer.isActive);
    const globalDefault = before.contexts.find((printer) => printer.isActive);
    if (!target || !globalDefault) throw new Error('Two Creator 5 Pro contexts are required');
    const findPrinter = (name: string) => {
      const matched = printers.find((printer) => printer.machineName === name);
      if (!matched) throw new Error(`No emulated printer named ${name}`);
      return matched;
    };
    const otherTab = await context.newPage();
    const controlTelemetry = observeTelemetry(page);
    const viewTelemetry = observeTelemetry(otherTab);

    for (const { id } of [target, globalDefault]) {
      const off = await postJson(webui, token, '/api/printer/control/led-off', { contextId: id });
      expect(off.status).toBe(200);
    }

    await openWithRememberedToken(page, webui, token, 'control');
    const selector = page.locator('#printer-select');
    await expect(selector.locator('option')).toHaveCount(2);
    const loadFeatures = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/printer/features' &&
        response.request().headers()['x-printer-context'] === target.id
    );
    await selector.selectOption(target.id);
    expect((await loadFeatures).ok()).toBe(true);

    await page.locator('#btn-upload-job').click();
    const fileName = 'ad5x-single-tool.3mf';
    await page
      .locator('#job-upload-file-input')
      .setInputFiles(resolve('tests/fixtures/print-files', fileName));
    const matching = page.locator('#material-matching-modal');
    await expect(matching).toBeVisible();
    await matching.locator('.material-tool-item[data-tool-id="0"]').click();
    await matching.locator('.material-slot-item:not(.empty):not(.disabled)').first().click();
    await matching.locator('#material-matching-confirm').click();
    await page.locator('#job-upload-start-now').uncheck();
    await expect(page.locator('#job-upload-ok')).toBeEnabled();

    await openWithRememberedToken(otherTab, webui, token);
    const otherSelector = otherTab.locator('#printer-select');
    // Exercise both selections in View mode while the first tab holds its staged job.
    await otherSelector.selectOption(target.id);
    await otherSelector.selectOption(globalDefault.id);
    await expect(otherTab.locator('#printer-mode-toggle')).toHaveText('View mode');
    await expect(selector).toHaveValue(target.id);
    await expect(otherSelector).toHaveValue(globalDefault.id);
    expect((await fetchContexts(webui, token)).activeContextId).toBe(globalDefault.id);

    const controlStart = controlTelemetry.length;
    const viewStart = viewTelemetry.length;
    await expect.poll(() => controlTelemetry.length).toBeGreaterThan(controlStart);
    await expect.poll(() => viewTelemetry.length).toBeGreaterThan(viewStart);
    expect(new Set(controlTelemetry.slice(controlStart))).toEqual(new Set([target.id]));
    expect(new Set(viewTelemetry.slice(viewStart))).toEqual(new Set([globalDefault.id]));

    const completed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/jobs/upload/start'
    );
    await page.locator('#job-upload-ok').click();
    expect(await (await completed).json()).toMatchObject({ success: true, started: false });
    await expect(page.locator('#job-upload-modal')).toBeHidden();

    for (const [printer, shouldHaveFile] of [
      [target, true],
      [globalDefault, false],
    ] as const) {
      await expect
        .poll(async () => {
          const response = await fetch(`${webui.baseUrl}/api/jobs/recent?contextId=${printer.id}`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          const body = (await response.json()) as { files?: Array<{ fileName: string }> };
          return body.files?.some((file) => file.fileName === fileName);
        })
        .toBe(shouldHaveFile);
    }

    await page.locator('#btn-led-on').click();
    await expect
      .poll(async () => (await readEmulatorDetail(findPrinter(target.name))).lightStatus)
      .toBe('open');
    expect((await readEmulatorDetail(findPrinter(globalDefault.name))).lightStatus).toBe('close');
  });
});
