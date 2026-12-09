/** @fileoverview In-print speed and Z-offset controls for the HTTP-only Creator 5 series. */

import type { ApiResponse, PrinterStatus } from '../app.js';
import { state } from '../core/AppState.js';
import { apiRequest } from '../core/Transport.js';
import { $ } from '../shared/dom.js';
import {
  PRINT_SPEED_RANGE,
  type PrintAdjustment,
  readPrintAdjustment,
  Z_OFFSET_RANGE,
} from '../shared/print-adjustments.js';
import type { JobObservation } from './job-command-verification.js';
import { getFreshJobObservation } from './job-commands.js';

function dialog(): HTMLDialogElement | null {
  return document.querySelector<HTMLDialogElement>('#print-adjustments-dialog');
}

let openedJob: JobObservation | null = null;
let changedWhileOpen = false;
let readback: PrinterStatus | null = null;
let expiryTimer: number | undefined;
const pending = new Set<string>();

function isSamePrint(before: JobObservation, after: JobObservation): boolean {
  return (
    before.contextId === after.contextId &&
    before.fileName === after.fileName &&
    after.printerState === 'Printing' &&
    (before.elapsedSeconds === undefined ||
      after.elapsedSeconds === undefined ||
      after.elapsedSeconds + 2 >= before.elapsedSeconds)
  );
}

function setMessage(message: string): void {
  const status = $('print-adjustments-status');
  if (status && status.textContent !== message) status.textContent = message;
}

function setActual(id: string, value: number | undefined, unit: string): void {
  const readout = $(id);
  if (readout)
    readout.textContent =
      value === undefined ? 'Current value unavailable' : `Current ${value}${unit}`;
}

export function renderPrintAdjustments(): void {
  const supported = state.printerFeatures?.hasMultiTool === true;
  const job = getFreshJobObservation();
  const printing = supported && job?.printerState === 'Printing' && Boolean(job.fileName);
  const trigger = document.querySelector<HTMLButtonElement>('#btn-adjust-print');
  if (trigger) {
    trigger.hidden = !supported;
    trigger.disabled = !printing || (job !== null && pending.has(job.contextId));
  }

  if (!openedJob || !dialog()?.open) return;
  if (job && !isSamePrint(openedJob, job)) changedWhileOpen = true;
  const allowed = printing && !changedWhileOpen && job !== null && !pending.has(job.contextId);
  document
    .querySelectorAll<HTMLInputElement | HTMLButtonElement>(
      '#print-speed-form input, #print-speed-form button, #z-offset-form input, #z-offset-form button'
    )
    .forEach((control) => {
      control.disabled = !allowed;
    });
  if (changedWhileOpen) setMessage('The printer job changed. Open Adjust Print again.');
  const current = job && readback?.contextId === job.contextId ? readback : null;
  setActual('print-speed-actual', current?.speedPercent, '%');
  setActual('z-offset-actual', current?.zOffsetMm, ' mm');
}

export function trackPrintAdjustmentTelemetry(status: PrinterStatus | null): void {
  window.clearTimeout(expiryTimer);
  readback = status;
  if (typeof status?.statusAgeMs === 'number' && status.statusAgeMs < 15_000) {
    expiryTimer = window.setTimeout(renderPrintAdjustments, 15_000 - status.statusAgeMs + 1);
  }
  renderPrintAdjustments();
}

async function requestAdjustment(input: unknown): Promise<void> {
  const adjustment = readPrintAdjustment(input);
  if (!adjustment) {
    setMessage('Enter a valid adjustment.');
    return;
  }

  const selected = openedJob;
  const job = getFreshJobObservation();
  if (!selected || !job || changedWhileOpen || !isSamePrint(selected, job)) {
    setMessage('Wait for fresh status from the same print.');
    return;
  }
  if (pending.has(job.contextId)) return;
  pending.add(job.contextId);
  setMessage('Waiting for printer confirmation…');
  renderPrintAdjustments();
  try {
    const response = await apiRequest<ApiResponse & { value?: number }>(
      '/api/printer/control/adjust-print',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contextId: job.contextId,
          adjustment,
          expectedJob: {
            fileName: job.fileName,
            observedAt: job.observedAt,
            elapsedSeconds: job.elapsedSeconds,
          },
        }),
      }
    );

    if (openedJob === selected && !changedWhileOpen) {
      setMessage(
        response.success && typeof response.value === 'number'
          ? confirmedMessage(adjustment, response.value)
          : response.error || 'The printer did not confirm the adjustment'
      );
    }
  } catch {
    if (openedJob === selected && !changedWhileOpen)
      setMessage('The printer did not confirm the adjustment');
  } finally {
    pending.delete(job.contextId);
    renderPrintAdjustments();
  }
}

function confirmedMessage(adjustment: PrintAdjustment, value: number): string {
  return adjustment.kind === 'speed'
    ? `Print speed confirmed at ${value}%.`
    : `Z offset confirmed at ${value} mm.`;
}

export function setupPrintAdjustments(): void {
  const modal = dialog();
  const speedInput = document.querySelector<HTMLInputElement>('#print-speed-input');
  const zInput = document.querySelector<HTMLInputElement>('#z-offset-input');
  if (!modal || !speedInput || !zInput) return;

  speedInput.min = String(PRINT_SPEED_RANGE.min);
  speedInput.max = String(PRINT_SPEED_RANGE.max);
  zInput.min = String(Z_OFFSET_RANGE.min);
  zInput.max = String(Z_OFFSET_RANGE.max);

  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element) || !event.target.closest('#btn-adjust-print')) return;
    const job = getFreshJobObservation();
    if (
      state.printerFeatures?.hasMultiTool !== true ||
      !job ||
      job.printerState !== 'Printing' ||
      !job.fileName ||
      pending.has(job.contextId)
    )
      return;

    openedJob = job;
    changedWhileOpen = false;
    const current = readback?.contextId === job.contextId ? readback : null;
    speedInput.value = current?.speedPercent === undefined ? '' : String(current.speedPercent);
    zInput.value = current?.zOffsetMm === undefined ? '' : String(current.zOffsetMm);
    setMessage('');
    modal.showModal();
    renderPrintAdjustments();
  });

  modal.addEventListener('close', () => {
    openedJob = null;
    changedWhileOpen = false;
    renderPrintAdjustments();
  });
  $('print-speed-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    void requestAdjustment({ kind: 'speed', value: speedInput.valueAsNumber });
  });
  $('z-offset-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    void requestAdjustment({ kind: 'z-offset', value: zInput.valueAsNumber });
  });
  $('reset-z-offset')?.addEventListener('click', () => {
    void requestAdjustment({ kind: 'reset-z-offset' });
  });
}
