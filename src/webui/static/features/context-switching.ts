/**
 * @fileoverview Multi-printer context management utilities.
 *
 * Handles context discovery, selector population, and switching logic with
 * optional hooks so the orchestrator can run follow-up tasks (feature reloads,
 * camera refreshes, etc.) without embedding those concerns into this module.
 */

import type { ContextsResponse, PrinterContext } from '../app.js';
import {
  contextById,
  DEMO_SERIAL,
  getCurrentContextId as getStoredContextId,
  setCurrentContextId as storeContextId,
  setCurrentPrinterSerial,
  state,
} from '../core/AppState.js';
import { apiRequest, sendCommand } from '../core/Transport.js';
import { $, hideElement, showElement, showToast } from '../shared/dom.js';
import { teardownCameraStreamElements } from './camera.js';
import { loadLayoutForCurrentPrinter, saveCurrentLayoutSnapshot } from './layout-theme.js';

export interface ContextSwitchHandlers {
  onContextChanging?: () => void;
  onContextSwitched?: (contextId: string) => Promise<void> | void;
}

let contextHandlers: ContextSwitchHandlers = {};

export function setupContextEventHandlers(handlers: ContextSwitchHandlers): void {
  contextHandlers = handlers;

  const printerSelect = $('printer-select') as HTMLSelectElement | null;
  printerSelect?.addEventListener('change', (event) => {
    const selectedContextId = (event.target as HTMLSelectElement).value;
    void switchPrinterContext(selectedContextId);
  });
}

export { getStoredContextId as getCurrentContextId };

export async function fetchPrinterContexts(): Promise<void> {
  if (state.authRequired && !state.authToken) {
    return;
  }

  try {
    const result = await apiRequest<ContextsResponse>('/api/contexts');

    if (!result.success || !result.contexts) {
      console.error('[Contexts] Failed to fetch contexts:', result.error);
      return;
    }

    contextById.clear();
    result.contexts.forEach((context) => {
      contextById.set(context.id, context);
    });

    const fallbackContext =
      result.contexts.find((context) => context.isActive) ?? result.contexts[0] ?? null;

    const storedContextId = getStoredContextId();
    const selectedContextId =
      storedContextId && contextById.has(storedContextId)
        ? storedContextId
        : result.activeContextId || fallbackContext?.id || '';

    updatePrinterSelector(result.contexts, selectedContextId);

    const activeContext = selectedContextId ? contextById.get(selectedContextId) : fallbackContext;
    storeContextId(activeContext?.id ?? null);
    const serial = resolveSerialForContext(activeContext) ?? DEMO_SERIAL;
    setCurrentPrinterSerial(serial);
    loadLayoutForCurrentPrinter();
  } catch (error) {
    console.error('[Contexts] Error fetching contexts:', error);
  }
}

export function updatePrinterSelector(contexts: PrinterContext[], activeContextId: string): void {
  const selector = $('printer-selector');
  const select = $('printer-select') as HTMLSelectElement | null;

  if (!selector || !select) {
    console.error('[Contexts] Printer selector elements not found');
    return;
  }

  select.replaceChildren();
  if (contexts.length > 1) {
    showElement('printer-selector');
  } else {
    hideElement('printer-selector');
    return;
  }

  contexts.forEach((context) => {
    const option = document.createElement('option');
    option.value = context.id;
    option.textContent = `${context.name} (${context.ipAddress})`;
    if (context.id === activeContextId) {
      option.selected = true;
    }
    select.appendChild(option);
  });
}

/**
 * One-shot guard so URL-based selection only runs on the initial page load and
 * never re-fires on the context re-fetch that follows every manual switch.
 */
let hasAppliedUrlSelection = false;

/**
 * Selects a printer context from URL query parameters (e.g. `?ip=192.168.1.100`
 * or `?serial=ABCD1234`). Intended for embedding the WebUI in another tool
 * (such as OrcaSlicer's Device tab) so the displayed printer stays in sync with
 * the host application.
 *
 * Matches against connected context data (not the DOM selector), so it works
 * even when the printer selector is hidden in single-printer mode. Uses exact
 * matching to avoid `192.168.1.1` colliding with `192.168.1.10`. Runs at most
 * once per page load and no-ops when the target is already active.
 */
export async function applyUrlPrinterSelection(): Promise<void> {
  if (hasAppliedUrlSelection) {
    return;
  }
  hasAppliedUrlSelection = true;

  const params = new URLSearchParams(window.location.search);
  const ip = params.get('ip')?.trim();
  const serial = params.get('serial')?.trim();
  if (!ip && !serial) {
    return;
  }

  const match = Array.from(contextById.values()).find(
    (context) =>
      (ip !== undefined && ip !== '' && context.ipAddress === ip) ||
      (serial !== undefined &&
        serial !== '' &&
        context.serialNumber?.toLowerCase() === serial.toLowerCase())
  );

  if (!match) {
    showToast(`No connected printer matches ${ip ?? serial}`, 'error');
    return;
  }

  if (match.id === getStoredContextId()) {
    return;
  }

  await switchPrinterContext(match.id);
}

export async function switchPrinterContext(contextId: string): Promise<void> {
  if (state.authRequired && !state.authToken) {
    showToast('Not authenticated', 'error');
    return;
  }

  const context = contextById.get(contextId);
  if (!context || contextId === getStoredContextId()) return;

  saveCurrentLayoutSnapshot();
  teardownCameraStreamElements();
  storeContextId(context.id);
  setCurrentPrinterSerial(resolveSerialForContext(context));
  state.printerFeatures = null;
  state.spoolmanConfig = null;
  state.activeSpool = null;
  contextHandlers.onContextChanging?.();
  const select = $('printer-select') as HTMLSelectElement | null;
  if (select) select.value = context.id;
  loadLayoutForCurrentPrinter();
  if (state.isConnected) sendCommand({ command: 'REQUEST_STATUS' });
  await contextHandlers.onContextSwitched?.(context.id);
}

export function resolveSerialForContext(context: PrinterContext | undefined): string | null {
  if (!context) {
    return null;
  }
  if (context.serialNumber && context.serialNumber.trim().length > 0) {
    return context.serialNumber;
  }
  return context.id || null;
}
