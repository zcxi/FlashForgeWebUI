/** @fileoverview Displays Creator 5 Pro door/lid readings while telemetry is fresh. */

import type { PrinterStatus } from '../app.js';
import { getCurrentContextId, state } from '../core/AppState.js';
import { $ } from '../shared/dom.js';

const MAX_STATUS_AGE_MS = 15_000;
let observation: PrinterStatus | null = null;
let expiresAt = 0;
let expiryTimer: number | undefined;

export function updateDoorStatus(status: PrinterStatus | null): void {
  // Layout refreshes may render the same stored sample again.
  if (status !== observation) {
    window.clearTimeout(expiryTimer);
    observation = status;
    const age = status?.statusAgeMs;
    const remaining = typeof age === 'number' && age >= 0 ? MAX_STATUS_AGE_MS - age : 0;
    expiresAt = remaining > 0 ? performance.now() + remaining : 0;
    if (expiresAt > 0 && status?.doorStatus && status.doorStatus !== 'unknown') {
      expiryTimer = window.setTimeout(renderDoorStatus, remaining);
    }
  }

  renderDoorStatus();
}

function renderDoorStatus(): void {
  const row = $('printer-door-row');
  const value = $('printer-door-status');
  if (!row || !value) return;

  const contextId = getCurrentContextId();
  const status = contextId && contextId === observation?.contextId ? observation : null;
  row.hidden = !(state.printerFeatures?.isCreator5Pro ?? status?.doorStatus !== undefined);
  const reading =
    state.isConnected && status?.printerConnected === true && performance.now() < expiresAt
      ? status.doorStatus
      : undefined;
  const text =
    reading === 'open' ? 'Door or lid open' : reading === 'closed' ? 'Closed' : 'Unknown';
  if (value.textContent !== text) value.textContent = text;
}
