/** @fileoverview Sends dashboard job commands and reports printer-confirmed outcomes. */

import type { PrinterCommandResponse, PrinterStatus } from '../app.js';
import { getCurrentContextId, state } from '../core/AppState.js';
import { apiRequest } from '../core/Transport.js';
import { $, showToast } from '../shared/dom.js';
import {
  canRequestJobCommand,
  evaluateJobCommand,
  type JobCommand,
  type JobObservation,
} from './job-command-verification.js';

const MAX_STATUS_AGE_MS = 15_000;
const CONFIRMATION_TIMEOUT_MS = 30_000;
const RESULT_DISPLAY_MS = 8_000;

const COMMANDS = {
  pause: {
    id: 'btn-pause',
    feature: 'canPause',
    requested: 'Pause requested',
    confirmed: 'Paused',
  },
  resume: {
    id: 'btn-resume',
    feature: 'canResume',
    requested: 'Resume requested',
    confirmed: 'Resumed',
  },
  cancel: {
    id: 'btn-cancel',
    feature: 'canCancel',
    requested: 'Stop requested',
    confirmed: 'Stopped',
  },
} as const;

interface PendingCommand {
  command: JobCommand;
  before: JobObservation;
  requestedAt?: number;
  timer?: number;
}

let observation: JobObservation | null = null;
let expiryTimer: number | undefined;
let expiresAt = 0;
const pending = new Map<string, PendingCommand>();
const results = new Map<string, string>();

export function getFreshJobObservation(): JobObservation | null {
  return state.isConnected &&
    observation &&
    observation.contextId === getCurrentContextId() &&
    Date.now() < expiresAt
    ? observation
    : null;
}

function canSend(command: JobCommand, sample: JobObservation | null): sample is JobObservation {
  return Boolean(
    sample &&
      !pending.has(sample.contextId) &&
      state.printerFeatures?.[COMMANDS[command].feature] !== false &&
      canRequestJobCommand(command, sample.printerState)
  );
}

export function renderJobCommandControls(): void {
  const sample = getFreshJobObservation();
  const contextId = getCurrentContextId();
  const current = contextId ? pending.get(contextId) : undefined;
  for (const command of Object.keys(COMMANDS) as JobCommand[]) {
    const button = $(COMMANDS[command].id) as HTMLButtonElement | null;
    if (button) button.disabled = !canSend(command, sample);
  }

  const activeJob = Boolean(
    (sample && canRequestJobCommand('cancel', sample.printerState)) || current
  );
  $('job-actions')?.classList.toggle('has-active-job', activeJob);
  const status = $('job-command-status');
  if (status) {
    const message = current
      ? COMMANDS[current.command].requested
      : (contextId && results.get(contextId)) || '';
    if (status.textContent !== message) status.textContent = message;
    status.hidden = !message;
  }
}

/** Called by the transport for incoming samples, including loss of telemetry. */
export function trackJobTelemetry(status: PrinterStatus | null): void {
  const contextId = getCurrentContextId();
  if (contextId && status?.contextId && status.contextId !== contextId) return;

  window.clearTimeout(expiryTimer);
  if (
    !status?.contextId ||
    status.printerConnected === false ||
    typeof status.observedAt !== 'number' ||
    typeof status.statusAgeMs !== 'number' ||
    status.statusAgeMs >= MAX_STATUS_AGE_MS
  ) {
    observation = null;
    expiresAt = 0;
    renderJobCommandControls();
    return;
  }

  const sample: JobObservation = {
    contextId: status.contextId,
    printerState: status.printerState,
    fileName: status.jobName?.trim() || null,
    observedAt: status.observedAt,
    elapsedSeconds:
      status.elapsedTimeSeconds && status.elapsedTimeSeconds > 0
        ? status.elapsedTimeSeconds
        : undefined,
  };
  const remaining = MAX_STATUS_AGE_MS - status.statusAgeMs;
  observation = sample;
  expiresAt = Date.now() + remaining;
  expiryTimer = window.setTimeout(renderJobCommandControls, remaining);
  const current = pending.get(sample.contextId);
  if (current) checkConfirmation(current, sample);
  renderJobCommandControls();
}

function finish(request: PendingCommand, message: string, type: 'success' | 'error'): void {
  const contextId = request.before.contextId;
  if (pending.get(contextId) !== request) return;
  pending.delete(contextId);
  window.clearTimeout(request.timer);
  results.set(contextId, message);
  renderJobCommandControls();
  if (getCurrentContextId() === contextId && !$('job-command-status')) showToast(message, type);
  window.setTimeout(() => {
    if (results.get(contextId) === message) {
      results.delete(contextId);
      renderJobCommandControls();
    }
  }, RESULT_DISPLAY_MS);
}

function checkConfirmation(request: PendingCommand, sample: JobObservation): void {
  if (request.requestedAt === undefined) return;
  const result = evaluateJobCommand(request.command, request.before, sample, request.requestedAt);
  if (result === 'confirmed') finish(request, COMMANDS[request.command].confirmed, 'success');
  if (result === 'unconfirmed')
    finish(request, 'Printer state changed before the command could be confirmed', 'error');
}

export async function requestJobCommand(command: JobCommand): Promise<void> {
  const before = getFreshJobObservation();
  if (!canSend(command, before)) {
    renderJobCommandControls();
    return;
  }
  if (
    command === 'cancel' &&
    !window.confirm(
      before.fileName ? `Stop printing ${before.fileName}?` : 'Stop the current print?'
    )
  )
    return;

  const latest = getFreshJobObservation();
  if (
    !canSend(command, latest) ||
    latest.contextId !== before.contextId ||
    latest.fileName !== before.fileName
  ) {
    showToast('The printer job or state has changed', 'error');
    return;
  }
  const request: PendingCommand = { command, before: latest };
  results.delete(latest.contextId);
  pending.set(latest.contextId, request);
  request.timer = window.setTimeout(
    () => finish(request, 'Printer did not confirm the command', 'error'),
    CONFIRMATION_TIMEOUT_MS
  );
  if (!$('job-command-status')) showToast(COMMANDS[command].requested);
  renderJobCommandControls();

  try {
    const result = await apiRequest<PrinterCommandResponse>(`/api/printer/control/${command}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contextId: latest.contextId,
        expectedJob: {
          fileName: latest.fileName,
          observedAt: latest.observedAt,
          elapsedSeconds: latest.elapsedSeconds,
        },
      }),
    });
    if (pending.get(latest.contextId) !== request) return;
    if (!result.success) {
      finish(request, result.error || 'Printer command failed', 'error');
      return;
    }
    if (typeof result.requestedAt === 'number') {
      request.requestedAt = result.requestedAt;
      const sample = getFreshJobObservation();
      if (sample) checkConfirmation(request, sample);
    }
  } catch (error) {
    console.error('Printer job command request failed:', error);
    finish(request, 'Could not verify that the printer received the command', 'error');
  }
}
