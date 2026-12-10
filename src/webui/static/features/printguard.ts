/** @fileoverview Renders the independent PrintGuard panel and automatic stop controls. */

import { getCurrentSettings, state } from '../core/AppState.js';
import { apiRequestWithMetadata, buildAuthHeaders } from '../core/Transport.js';
import { $ } from '../shared/dom.js';
import { hydrateLucideIcons } from '../shared/icons.js';
import type { PrintGuardAction, PrintGuardStatus, PrintGuardStop } from '../shared/printguard.js';
import { getCurrentContextId } from './context-switching.js';
import { updatePrintGuardAvailability } from './layout-theme.js';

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
  blocked: 'Auto-stop blocked before dispatch',
};

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const sampleTime = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
const percentage = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
let contextId: string | null = null;
let statusRequest: AbortController | null = null;
let actionRequest: AbortController | null = null;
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
  actionRequest?.abort();
  actionRequest = null;
  contextId = null;
  updatePrintGuardAvailability(false);
  clearEvidence();
  ($('printguard-evidence') as HTMLDialogElement | null)?.close();
  const panel = $('printguard-panel');
  if (panel) {
    panel.hidden = true;
    panel.replaceChildren();
  }
}

async function showEvidence(id: string, printerId: string, kind: 'alert' | 'stop'): Promise<void> {
  const dialog = $('printguard-evidence') as HTMLDialogElement | null;
  const message = $('printguard-evidence-status');
  const image = $('printguard-evidence-image') as HTMLImageElement | null;
  if (!dialog || !message || !image || printerId !== getCurrentContextId()) return;
  clearEvidence();
  const request = new AbortController();
  evidenceRequest = request;
  const title = $('printguard-evidence-title');
  if (title)
    title.textContent = kind === 'alert' ? 'PrintGuard alert snapshot' : 'PrintGuard stop snapshot';
  message.textContent = 'Loading snapshot…';
  dialog.showModal();

  try {
    const query = new URLSearchParams({ contextId: printerId, id, kind });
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

async function changeAutoStop(
  panel: HTMLElement,
  status: Extract<PrintGuardStatus, { available: true }>,
  printerId: string,
  button: HTMLButtonElement
): Promise<void> {
  if (actionRequest || printerId !== getCurrentContextId()) return;
  const action: PrintGuardAction =
    status.action === 'cancel' || status.armingPending ? 'alert' : 'cancel';
  if (action === 'cancel' && (!status.canArm || !status.runId)) return;
  const request = new AbortController();
  actionRequest = request;
  statusRequest?.abort();
  statusRequest = null;
  button.disabled = true;
  const message = panel.querySelector<HTMLElement>('[data-printguard="action-error"]');
  if (message) message.hidden = true;
  const timeout = window.setTimeout(() => request.abort(), 10_000);
  const query = new URLSearchParams({ contextId: printerId });
  try {
    const { ok, data } = await apiRequestWithMetadata<{
      action?: PrintGuardAction;
      error?: string;
    }>(`/api/printguard/action?${query}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action === 'cancel' ? { action, runId: status.runId } : { action }),
      signal: request.signal,
    });
    if (!ok || data.action !== action) throw new Error(data.error || 'Could not change Auto-stop.');
    if (actionRequest === request)
      render(
        panel,
        {
          ...status,
          action: 'alert',
          armingPending: action === 'cancel',
          canArm: false,
        },
        printerId
      );
  } catch (error) {
    if (actionRequest === request && message) {
      message.textContent = error instanceof Error ? error.message : 'Could not change Auto-stop.';
      message.hidden = false;
    }
  } finally {
    window.clearTimeout(timeout);
    if (actionRequest === request) {
      actionRequest = null;
      button.disabled = false;
      void refreshPrintGuard();
    }
  }
}

function render(panel: HTMLElement, status: PrintGuardStatus, printerId: string): void {
  panel.hidden = !status.available;
  if (!status.available) return;
  if (!panel.firstElementChild) {
    if (panel.parentElement) hydrateLucideIcons(['shield-check'], panel.parentElement);
    panel.innerHTML = `<div class="printguard-status">
        <span data-printguard="state" role="status"></span>
        <span data-printguard="policy"></span>
      </div>
      <div class="printguard-reading" data-printguard="reading" hidden>
        <div>
          <span class="printguard-label">Latest defect score</span>
          <strong data-printguard="sample"></strong>
        </div>
        <div class="printguard-reading-meta">
          <span data-printguard="threshold"></span>
          <time data-printguard="sample-time"></time>
        </div>
      </div>
      <div class="printguard-actions">
        <button type="button" class="secondary-btn" data-printguard="auto-stop" data-control-only hidden></button>
        <button type="button" class="secondary-btn" data-printguard="alert-evidence" hidden>View alert snapshot</button>
        <button type="button" class="secondary-btn" data-printguard="evidence" hidden>View stop snapshot</button>
      </div>
      <p data-printguard="action-error" role="status" hidden></p>
      <details data-printguard="history" hidden>
        <summary>Recent defect scores</summary>
        <ol data-printguard="samples" role="list"></ol>
      </details>
      <p data-printguard="alert" hidden></p>
      <p data-printguard="stop" hidden></p>`;
  }

  function setField(field: string, text: string): void {
    const element = panel.querySelector<HTMLElement>(`[data-printguard="${field}"]`);
    if (!element) return;
    if (element.textContent !== text) element.textContent = text;
    element.hidden = !text;
  }

  const policy = status.armingPending
    ? 'Arming for this print…'
    : status.action === 'cancel'
      ? 'Auto-stop armed for this print'
      : 'Alerts only';
  panel.dataset.monitor = status.state;
  setField('policy', policy);
  setField('state', statusLabels[status.state] ?? 'Monitor status unknown');
  const latestScore = status.score ?? status.recentScores?.[0]?.score;
  const sampledAt = status.sampledAt ?? status.recentScores?.[0]?.sampledAt;
  const reading = panel.querySelector<HTMLElement>('[data-printguard="reading"]');
  if (reading) reading.hidden = latestScore === undefined && status.threshold === undefined;
  setField('sample', latestScore === undefined ? '—' : percentage.format(latestScore));
  setField(
    'threshold',
    status.threshold === undefined ? '' : `Threshold ${percentage.format(status.threshold)}`
  );
  const sampleDate = sampledAt ? new Date(sampledAt * 1000) : null;
  const sampleTimeElement = panel.querySelector<HTMLTimeElement>('[data-printguard="sample-time"]');
  if (sampleTimeElement && sampleDate) {
    sampleTimeElement.dateTime = sampleDate.toISOString();
  }
  setField('sample-time', sampleDate ? sampleTime.format(sampleDate) : '');
  const history = panel.querySelector<HTMLDetailsElement>('[data-printguard="history"]');
  const list = panel.querySelector<HTMLOListElement>('[data-printguard="samples"]');
  if (history && list) {
    const scores = status.recentScores ?? [];
    history.hidden = scores.length === 0;
    const renderedScores = JSON.stringify(scores);
    if (list.dataset.scores !== renderedScores) {
      list.dataset.scores = renderedScores;
      list.replaceChildren(
        ...scores.map(({ score, sampledAt }) => {
          const row = document.createElement('li');
          const time = document.createElement('time');
          const date = new Date(sampledAt * 1000);
          time.dateTime = date.toISOString();
          time.textContent = sampleTime.format(date);
          const value = document.createElement('span');
          value.textContent = percentage.format(score);
          row.append(time, value);
          return row;
        })
      );
    }
  }
  const stop = status.lastStop;
  const alert = status.lastAlert;
  setField(
    'alert',
    alert
      ? [
          'Possible print defect',
          alert.job,
          alert.score === undefined ? '' : percentage.format(alert.score),
          dateTime.format(alert.at * 1000),
        ]
          .filter(Boolean)
          .join(' · ')
      : ''
  );
  setField(
    'stop',
    stop
      ? [stopLabels[stop.state], stop.job, dateTime.format(stop.at * 1000)]
          .filter(Boolean)
          .join(' · ')
      : ''
  );
  const autoStop = panel.querySelector<HTMLButtonElement>('[data-printguard="auto-stop"]');
  if (autoStop) {
    const canDisarm = status.action === 'cancel' || status.armingPending;
    autoStop.hidden = !status.canChangeAutoStop || (!status.canArm && !canDisarm);
    autoStop.disabled = actionRequest !== null;
    autoStop.textContent = canDisarm ? 'Disarm Auto-stop' : 'Arm Auto-stop for this print';
    autoStop.onclick = () => {
      void changeAutoStop(panel, status, printerId, autoStop);
    };
  }
  for (const [field, kind, id] of [
    ['evidence', 'stop', stop?.evidenceId],
    ['alert-evidence', 'alert', alert?.evidenceId],
  ] as const) {
    const button = panel.querySelector<HTMLButtonElement>(`[data-printguard="${field}"]`);
    if (!button) continue;
    button.hidden = !id;
    button.onclick = id
      ? () => {
          void showEvidence(id, printerId, kind);
        }
      : null;
  }
}

export async function refreshPrintGuard(): Promise<void> {
  const printerId = state.isAuthenticated && state.authToken ? getCurrentContextId() : null;
  if (printerId !== contextId) resetPrintGuard();
  if (!printerId || statusRequest || actionRequest || document.hidden) return;
  contextId = printerId;
  const request = new AbortController();
  statusRequest = request;
  const timeout = window.setTimeout(() => request.abort(), 10_000);
  const includeHistory = getCurrentSettings().visibleComponents.includes('printguard');
  const query = new URLSearchParams({
    contextId: printerId,
    includeHistory: includeHistory ? '1' : '0',
  });
  try {
    const { ok, data } = await apiRequestWithMetadata<PrintGuardStatus>(
      `/api/printguard/status?${query}`,
      {
        signal: request.signal,
      }
    );
    if (statusRequest === request && getCurrentContextId() === printerId) {
      const status = ok ? data : ({ available: false } as const);
      updatePrintGuardAvailability(status.available);
      const panel = $('printguard-panel');
      if (panel) render(panel, status, printerId);
    }
  } catch {
    const panel = $('printguard-panel');
    if (
      statusRequest === request &&
      getCurrentContextId() === printerId &&
      panel &&
      !panel.hidden
    ) {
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
