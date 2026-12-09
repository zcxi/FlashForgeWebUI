/** @fileoverview Shows the PrintGuard monitor and latest automatic stop in the camera panel. */

import { state } from '../core/AppState.js';
import { apiRequestWithMetadata, buildAuthHeaders } from '../core/Transport.js';
import { $ } from '../shared/dom.js';
import type { PrintGuardStatus, PrintGuardStop } from '../shared/printguard.js';
import { getCurrentContextId } from './context-switching.js';

const statusLabels: Record<string, string> = {
  'waiting-for-live-mode': 'Waiting for the controller to enter live mode',
  'waiting-for-fresh-status': 'Waiting for a fresh printer status',
  'waiting-for-print': 'Waiting for an active print',
  scoring: 'Monitoring the current print',
  'duplicate-frame': 'Waiting for a new camera frame',
  'camera-unavailable': 'Camera frame unavailable',
  'inference-error': 'Could not score the camera frame',
  'cancel-check': 'Checking the printer after a detection',
  'controller-unavailable': 'Controller unavailable',
  stale: 'Monitor status is stale',
  unavailable: 'Monitor status unavailable',
};

const stopLabels: Record<PrintGuardStop['state'], string> = {
  requested: 'Stop requested',
  accepted: 'Stop accepted, awaiting printer confirmation',
  confirmed: 'Stop confirmed by printer',
  unconfirmed: 'Printer did not confirm the stop',
};

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const percentage = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
let contextId: string | null = null;
let statusRequest: AbortController | null = null;
let evidenceRequest: AbortController | null = null;
let evidenceUrl: string | null = null;

function clearEvidence(): void {
  evidenceRequest?.abort();
  evidenceRequest = null;
  if (evidenceUrl) URL.revokeObjectURL(evidenceUrl);
  evidenceUrl = null;
  const image = $('printguard-evidence-image');
  image?.removeAttribute('src');
  if (image) image.hidden = true;
}

export function resetPrintGuard(): void {
  statusRequest?.abort();
  statusRequest = null;
  contextId = null;
  clearEvidence();
  ($('printguard-evidence') as HTMLDialogElement | null)?.close();
  const panel = $('printguard-panel');
  if (panel) {
    panel.hidden = true;
    panel.replaceChildren();
  }
}

async function showEvidence(id: string, printerId: string): Promise<void> {
  const dialog = $('printguard-evidence') as HTMLDialogElement | null;
  const message = $('printguard-evidence-status');
  const image = $('printguard-evidence-image') as HTMLImageElement | null;
  if (!dialog || !message || !image || printerId !== getCurrentContextId()) return;
  clearEvidence();
  const request = new AbortController();
  evidenceRequest = request;
  message.textContent = 'Loading snapshot…';
  dialog.showModal();

  try {
    const query = new URLSearchParams({ contextId: printerId, id });
    const response = await fetch(`/api/printguard/evidence?${query}`, {
      headers: buildAuthHeaders(),
      signal: request.signal,
    });
    if (!response.ok) throw new Error('Snapshot unavailable');
    const snapshot = await response.blob();
    if (request.signal.aborted) return;
    evidenceUrl = URL.createObjectURL(snapshot);
    image.src = evidenceUrl;
    image.hidden = false;
    message.textContent = '';
  } catch {
    if (!request.signal.aborted) message.textContent = 'Snapshot unavailable';
  } finally {
    if (evidenceRequest === request) evidenceRequest = null;
  }
}

function render(panel: HTMLElement, status: PrintGuardStatus, printerId: string): void {
  panel.hidden = !status.available;
  if (!status.available) return;
  if (!panel.firstElementChild) {
    panel.innerHTML = `<strong>PrintGuard</strong> <span data-printguard="policy"></span>
      <p data-printguard="state" role="status"></p>
      <p data-printguard="sample" hidden></p>
      <p data-printguard="stop" hidden></p>
      <button type="button" data-printguard="evidence" hidden>View stop snapshot</button>`;
  }

  function setField(field: string, text: string): void {
    const element = panel.querySelector<HTMLElement>(`[data-printguard="${field}"]`);
    if (!element) return;
    if (element.textContent !== text) element.textContent = text;
    element.hidden = !text;
  }

  const policy =
    status.action === 'cancel'
      ? 'Auto-stop enabled'
      : status.action === 'alert'
        ? 'Alerts only'
        : '';
  setField(
    'policy',
    policy && status.threshold !== undefined
      ? `${policy} · Threshold ${percentage.format(status.threshold)}`
      : policy
  );
  setField('state', statusLabels[status.state] ?? 'Monitor status unknown');
  const sample =
    status.score === undefined ? '' : `Defect score ${percentage.format(status.score)}`;
  setField(
    'sample',
    sample && status.sampledAt ? `${sample} · ${dateTime.format(status.sampledAt * 1000)}` : sample
  );
  const stop = status.lastStop;
  setField(
    'stop',
    stop
      ? [stopLabels[stop.state], stop.job, dateTime.format(stop.at * 1000)]
          .filter(Boolean)
          .join(' · ')
      : ''
  );
  const button = panel.querySelector<HTMLButtonElement>('[data-printguard="evidence"]');
  if (button) {
    const id = stop?.evidenceId;
    button.hidden = !id;
    button.onclick = id
      ? () => {
          void showEvidence(id, printerId);
        }
      : null;
  }
}

export async function refreshPrintGuard(): Promise<void> {
  const printerId = state.isAuthenticated && state.authToken ? getCurrentContextId() : null;
  if (printerId !== contextId) resetPrintGuard();
  if (!printerId || statusRequest || document.hidden) return;
  const panel = $('printguard-panel');
  if (!panel) return;
  contextId = printerId;
  const request = new AbortController();
  statusRequest = request;
  const timeout = window.setTimeout(() => request.abort(), 10_000);
  const query = new URLSearchParams({ contextId: printerId });
  try {
    const { ok, data } = await apiRequestWithMetadata<PrintGuardStatus>(
      `/api/printguard/status?${query}`,
      {
        signal: request.signal,
      }
    );
    if (statusRequest === request && getCurrentContextId() === printerId) {
      render(panel, ok ? data : { available: false }, printerId);
    }
  } catch {
    if (statusRequest === request && getCurrentContextId() === printerId && !panel.hidden) {
      render(panel, { available: true, state: 'unavailable' }, printerId);
    }
  } finally {
    window.clearTimeout(timeout);
    if (statusRequest === request) statusRequest = null;
  }
}

export function setupPrintGuard(): void {
  $('printguard-evidence')?.addEventListener('close', clearEvidence);
  document.addEventListener('visibilitychange', () => {
    void refreshPrintGuard();
  });
  window.setInterval(() => {
    void refreshPrintGuard();
  }, 10_000);
}
