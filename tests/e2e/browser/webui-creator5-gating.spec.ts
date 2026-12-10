/**
 * @fileoverview Browser coverage for the Creator 5 series capability gating.
 *
 * Creator 5 / Creator 5 Pro firmware neither sends nor accepts material mappings
 * over the local API, so starting a previously-uploaded local or recent job
 * dead-ends at material selection. The webui disables those entry points for the
 * series. AD5X supports recent jobs but has no local file listing. This spec
 * checks those capabilities against the real server and emulated printers.
 *
 * It also pins the HTTP-only side effect: Home Axes is raw G-code (~G28), and the
 * series exposes no TCP/G-code passthrough, so the button must stay disabled for
 * those models and enabled on a 5M-family printer.
 *
 * Every model in the matrix is exercised (see helpers/targets.ts).
 */

import { expect, test } from '@playwright/test';
import {
  fetchApiToken,
  openWithRememberedToken,
  postJson,
  resolveContextId,
  switchPrinterInUi,
} from './helpers/api';
import { type StandaloneWebUI, startStandaloneWebUI } from './helpers/standalone-server';
import { MATRIX_PRINTERS, MODEL_TARGETS } from './helpers/targets';

const LOCAL_JOB_UNAVAILABLE_MESSAGE = 'Local job management is not available on this printer.';

test.describe('WebUI Creator 5 capability gating', () => {
  let webui: StandaloneWebUI;
  /**
   * Shared API token, fetched once in beforeAll.
   *
   * The server's login rate limiter allows 5 attempts per 15 minutes per IP and
   * counts successful logins too. This suite spends two (harness readiness +
   * this token); every test then opens its page through the remembered-token
   * restore path, which is not a login. Same constraint the
   * FlashForgeUI-Electron browser suite is budgeted around.
   */
  let token: string;

  test.beforeAll(async () => {
    webui = await startStandaloneWebUI({ printers: MATRIX_PRINTERS });
    token = await fetchApiToken(webui);
  });

  test.afterAll(async () => {
    await webui?.stop();
  });

  for (const target of MODEL_TARGETS) {
    test(`gates local job entry points per model on ${target.printer.machineName}`, async ({
      page,
    }) => {
      await openWithRememberedToken(page, webui, token, 'control');
      await switchPrinterInUi(page, webui, token, target.printer.machineName);

      const recentButton = page.locator('#btn-start-recent');
      const localButton = page.locator('#btn-start-local');
      const homeAxesButton = page.locator('#btn-home-axes');

      if (target.isCreator5Series) {
        await expect(
          recentButton,
          'recent job start must be disabled on the Creator 5 series'
        ).toBeDisabled();
        await expect(
          localButton,
          'local job start must be disabled on the Creator 5 series'
        ).toBeDisabled();
        await expect(recentButton).toHaveAttribute('title', LOCAL_JOB_UNAVAILABLE_MESSAGE);
        await expect(localButton).toHaveAttribute('title', LOCAL_JOB_UNAVAILABLE_MESSAGE);

        // HTTP-only: no TCP/G-code passthrough, so Home Axes must stay disabled.
        await expect(
          homeAxesButton,
          'Home Axes must be disabled on HTTP-only models'
        ).toBeDisabled();
      } else {
        await expect(
          recentButton,
          'recent job start must stay available on other models'
        ).toBeEnabled();
        if (target.hasMaterialStation) {
          await expect(localButton, 'AD5X has no local job listing').toBeDisabled();
          await expect(localButton).toHaveAttribute('title', LOCAL_JOB_UNAVAILABLE_MESSAGE);
        } else {
          await expect(localButton).toBeEnabled();
        }
        await expect(
          homeAxesButton,
          'Home Axes must be available on printers with a G-code channel'
        ).toBeEnabled();

        if (target.printer.model === 'adventurer-5m-pro') {
          const filtration = await postJson<{ success: boolean }>(
            webui,
            token,
            '/api/printer/filtration/external',
            { contextId: await resolveContextId(webui, token, target.printer.machineName) }
          );
          expect(filtration).toMatchObject({ status: 200, payload: { success: true } });
        }
      }
    });
  }
});
