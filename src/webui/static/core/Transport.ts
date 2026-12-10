/**
 * @fileoverview REST and WebSocket transport utilities for the WebUI client.
 *
 * Provides fetch helpers with automatic auth header injection plus WebSocket
 * connection management with simple callback registration for status and
 * spoolman updates. Keeps transport concerns isolated from UI orchestration.
 */

import type {
  ActiveSpoolData,
  PrinterStatus,
  RebootStatusPayload,
  WebSocketCommand,
  WebSocketMessage,
} from '../app.js';
import { showToast } from '../shared/dom.js';
import { getCurrentContextId, state } from './AppState.js';
import { isViewMode, requireControlMode } from './PrinterMode.js';

// Session requests and scratch-file cleanup keep working while viewing. Other writes
// can change printer state or shared configuration and require Control mode.
const VIEW_MODE_POSTS = new Set(['/api/auth/login', '/api/auth/logout', '/api/jobs/upload/cancel']);
const PRINTER_ROUTES =
  /^\/api\/(?:printer|jobs|camera|printguard|spoolman|file-manager|calibration|ssh-settings)(?:\/|$)/;
let reconnectTimer: number | undefined;

export function buildAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
  if (state.authRequired && state.authToken) {
    return {
      ...extra,
      Authorization: `Bearer ${state.authToken}`,
    };
  }
  return { ...extra };
}

function normalizeHeaders(headers?: HeadersInit): Record<string, string> {
  if (!headers) {
    return {};
  }

  if (headers instanceof Headers) {
    const result: Record<string, string> = {};
    headers.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }

  if (Array.isArray(headers)) {
    return headers.reduce<Record<string, string>>((acc, [key, value]) => {
      acc[key] = value;
      return acc;
    }, {});
  }

  return { ...headers };
}

type ApiResponseMetadata<T> = {
  data: T;
  status: number;
  ok: boolean;
};

async function performRequest<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<ApiResponseMetadata<T>> {
  const method = options.method?.toUpperCase() ?? 'GET';
  const path = new URL(endpoint, window.location.href).pathname;
  if (method !== 'GET' && method !== 'HEAD') {
    if (method !== 'POST' || !VIEW_MODE_POSTS.has(path)) requireControlMode();
  }
  const { headers, ...rest } = options;
  const requestHeaders = normalizeHeaders(headers);
  if (PRINTER_ROUTES.test(path)) requestHeaders['X-Printer-Context'] = getCurrentContextId() ?? '';
  const response = await fetch(endpoint, {
    ...rest,
    headers: buildAuthHeaders(requestHeaders),
  });

  if (response.status === 204) {
    return { data: {} as T, status: response.status, ok: response.ok };
  }

  const text = await response.text();
  if (!text) {
    return { data: {} as T, status: response.status, ok: response.ok };
  }

  try {
    return {
      data: JSON.parse(text) as T,
      status: response.status,
      ok: response.ok,
    };
  } catch {
    throw new Error('Failed to parse server response');
  }
}

export async function apiRequest<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const result = await performRequest<T>(endpoint, options);
  return result.data;
}

export async function apiRequestWithMetadata<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<ApiResponseMetadata<T>> {
  return performRequest<T>(endpoint, options);
}

type StatusUpdateCallback = (status: PrinterStatus | null) => void;
type SpoolmanUpdateCallback = (contextId: string, spool: ActiveSpoolData | null) => void;
type ConnectionChangeCallback = (connected: boolean) => void;
type RebootStatusCallback = (contextId: string, payload: RebootStatusPayload) => void;

const statusUpdateCallbacks: StatusUpdateCallback[] = [];
const spoolmanUpdateCallbacks: SpoolmanUpdateCallback[] = [];
const connectionCallbacks: ConnectionChangeCallback[] = [];
const rebootStatusCallbacks: RebootStatusCallback[] = [];

export function onStatusUpdate(callback: StatusUpdateCallback): void {
  statusUpdateCallbacks.push(callback);
}

export function onSpoolmanUpdate(callback: SpoolmanUpdateCallback): void {
  spoolmanUpdateCallbacks.push(callback);
}

export function onConnectionChange(callback: ConnectionChangeCallback): void {
  connectionCallbacks.push(callback);
}

export function onRebootStatus(callback: RebootStatusCallback): void {
  rebootStatusCallbacks.push(callback);
}

function notifyConnectionChange(connected: boolean): void {
  connectionCallbacks.forEach((callback) => {
    callback(connected);
  });
}

export function connectWebSocket(): void {
  if (!state.isAuthenticated || state.websocket) return;
  if (state.authRequired && !state.authToken) {
    console.error('Cannot connect WebSocket without auth token');
    return;
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams({ contextId: getCurrentContextId() ?? '' });
  if (state.authRequired && state.authToken) params.set('token', state.authToken);
  const wsUrl = `${protocol}//${window.location.host}/ws?${params}`;

  try {
    const socket = new WebSocket(wsUrl);
    state.websocket = socket;

    socket.onopen = () => {
      if (state.websocket !== socket) return;
      console.log('WebSocket connected');
      state.isConnected = true;
      state.reconnectAttempts = 0;
      notifyConnectionChange(true);
      sendCommand({ command: 'REQUEST_STATUS' });
    };

    socket.onmessage = (event) => {
      if (state.websocket !== socket) return;
      try {
        const message = JSON.parse(event.data) as WebSocketMessage;
        handleWebSocketMessage(message);
      } catch (error) {
        console.error('Failed to parse WebSocket message:', error);
      }
    };

    socket.onerror = (error) => {
      console.error('WebSocket error:', error);
    };

    socket.onclose = () => {
      if (state.websocket !== socket) return;
      console.log('WebSocket disconnected');
      state.isConnected = false;
      state.websocket = null;
      notifyConnectionChange(false);

      if (state.isAuthenticated && state.reconnectAttempts < state.maxReconnectAttempts) {
        state.reconnectAttempts++;
        reconnectTimer = window.setTimeout(
          connectWebSocket,
          state.reconnectDelay * state.reconnectAttempts
        );
      }
    };
  } catch (error) {
    console.error('Failed to create WebSocket:', error);
  }
}

export function disconnectWebSocket(): void {
  window.clearTimeout(reconnectTimer);
  const socket = state.websocket;
  state.websocket = null;
  socket?.close();
  state.isConnected = false;
  notifyConnectionChange(false);
}

export function sendCommand(command: WebSocketCommand): void {
  if (isViewMode() && command.command !== 'REQUEST_STATUS' && command.command !== 'PING') {
    showToast('Switch to Control mode to change the printer.', 'error');
    return;
  }
  if (!state.websocket || state.websocket.readyState !== WebSocket.OPEN) {
    console.error('WebSocket not connected');
    showToast('Not connected to server', 'error');
    return;
  }

  const contextId = getCurrentContextId();
  state.websocket.send(
    JSON.stringify(command.command === 'REQUEST_STATUS' ? { ...command, contextId } : command)
  );
}

function handleWebSocketMessage(message: WebSocketMessage): void {
  switch (message.type) {
    case 'AUTH_SUCCESS':
      console.log('WebSocket authenticated:', message.clientId);
      break;

    case 'STATUS_UPDATE':
      if (message.contextId && message.contextId !== getCurrentContextId()) break;
      statusUpdateCallbacks.forEach((callback) => {
        callback(message.status ?? null);
      });
      break;

    case 'ERROR':
      console.error('WebSocket error:', message.error);
      showToast(message.error || 'An error occurred', 'error');
      break;

    case 'COMMAND_RESULT':
      if (message.success) {
        showToast('Command executed successfully', 'success');
      } else {
        showToast(message.error || 'Command failed', 'error');
      }
      break;

    case 'PONG':
      break;

    case 'SPOOLMAN_UPDATE':
      if (message.contextId) {
        const contextId = message.contextId;
        spoolmanUpdateCallbacks.forEach((callback) => {
          callback(contextId, message.spool ?? null);
        });
      }
      break;

    case 'REBOOT_STATUS':
      if (message.contextId && message.reboot) {
        const contextId = message.contextId;
        const payload = message.reboot;
        rebootStatusCallbacks.forEach((callback) => {
          callback(contextId, payload);
        });
      }
      break;
  }
}
