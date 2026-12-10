/**
 * @fileoverview WebSocket server manager for real-time bidirectional WebUI communication.
 *
 * Manages all WebSocket connections for the WebUI providing real-time printer status updates,
 * command execution, and bidirectional communication between browser clients and the main process.
 * Implements connection authentication via token validation, automatic reconnection handling,
 * keep-alive ping/pong mechanisms, and efficient message broadcasting to all connected clients.
 * Integrates with WebUIManager to receive polling updates from the main process and forwards
 * formatted status data to clients. Supports multi-tab sessions per authentication token with
 * proper client tracking and cleanup. All messages follow a type-safe protocol with discriminated
 * union types for robust error handling.
 *
 * Key exports:
 * - WebSocketManager class: Main WebSocket server with singleton pattern
 * - getWebSocketManager(): Singleton accessor function
 * - Connection management: initialize, shutdown, getClientCount, disconnectToken
 * - Broadcasting: broadcastPrinterStatus, broadcastToToken
 * - Message types: AUTH_SUCCESS, STATUS_UPDATE, ERROR, COMMAND_RESULT, PONG
 */

import type { Duplex } from 'node:stream';
import { EventEmitter } from 'events';
import type * as http from 'http';
import { type RawData, WebSocket, WebSocketServer } from 'ws';
import { getPrinterBackendManager } from '../../managers/PrinterBackendManager';
import { getPrinterContextManager } from '../../managers/PrinterContextManager';
import type { SpoolmanChangedEvent } from '../../services/SpoolmanIntegrationService';
import { getSpoolmanIntegrationService } from '../../services/SpoolmanIntegrationService';
import type { PollingData } from '../../types/polling';
import type { RebootStatusPayload } from '../../types/printer-power';
import { AppError, ErrorCode, toAppError } from '../../utils/error.utils';
import { createValidationError, WebSocketCommandSchema } from '../schemas/web-api.schemas';
import type { PrinterStatusData, WebSocketCommand, WebSocketMessage } from '../types/web-api.types';
import { getAuthManager } from './AuthManager';
import { getWebUIManager } from './WebUIManager';

/**
 * Branded type for WebSocketManager singleton
 */
type WebSocketManagerBrand = { readonly __brand: 'WebSocketManager' };
type WebSocketManagerInstance = WebSocketManager & WebSocketManagerBrand;

/**
 * Extended HTTP request interface that includes wsToken
 */
interface ExtendedIncomingMessage extends http.IncomingMessage {
  wsToken?: string | null;
  wsContextId?: string | null;
}

/**
 * Client information stored for each WebSocket connection
 */
interface ClientInfo {
  readonly token: string | null;
  contextId?: string | null;
  readonly connectedAt: Date;
  lastActivity: Date; // Mutable for updates
  readonly clientId: string;
}

/**
 * WebSocket Manager - Handles real-time communication
 */
export class WebSocketManager extends EventEmitter {
  private static instance: WebSocketManagerInstance | null = null;

  // Manager dependencies
  private readonly authManager = getAuthManager();
  private readonly backendManager = getPrinterBackendManager();

  // WebSocket server
  private wss: WebSocketServer | null = null;

  // Client tracking
  private readonly clients: Map<WebSocket, ClientInfo> = new Map();
  private readonly clientsByToken: Map<string, Set<WebSocket>> = new Map();

  // Latest polling data storage by context
  private readonly latestPollingDataByContext = new Map<string, PollingData>();

  // Server state
  private isRunning: boolean = false;

  private constructor() {
    super();
  }

  /**
   * Get singleton instance
   */
  public static getInstance(): WebSocketManagerInstance {
    if (!WebSocketManager.instance) {
      WebSocketManager.instance = new WebSocketManager() as WebSocketManagerInstance;
    }
    return WebSocketManager.instance;
  }

  /**
   * Initialize WebSocket server.
   * Runs in noServer mode; WebUIManager dispatches HTTP upgrade requests for
   * the /ws path to handleUpgrade so multiple WebSocket endpoints can share
   * the same HTTP server (e.g. the camera stream proxy).
   */
  public initialize(): void {
    if (this.wss) {
      console.warn('WebSocket server already initialized');
      return;
    }

    this.wss = new WebSocketServer({
      noServer: true,
      verifyClient: this.verifyClient.bind(this),
    });

    this.wss.on('connection', this.handleConnection.bind(this));

    try {
      const spoolmanService = getSpoolmanIntegrationService();
      spoolmanService.on('spoolman-changed', this.handleSpoolmanChanged.bind(this));
      console.log('WebSocket server subscribed to Spoolman events');
    } catch (error) {
      console.warn(
        'Spoolman integration service not available for WebSocket broadcasting:',
        toAppError(error).message
      );
    }

    this.isRunning = true;
    console.log('WebSocket server initialized');
  }

  /**
   * Complete an HTTP upgrade for the /ws endpoint.
   * Called by WebUIManager's shared upgrade dispatcher.
   */
  public handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.wss) {
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss?.emit('connection', ws, req);
    });
  }

  /**
   * Verify client during WebSocket upgrade
   */
  private verifyClient(
    info: { origin: string; secure: boolean; req: http.IncomingMessage },
    callback: (res: boolean, code?: number, message?: string) => void
  ): void {
    try {
      const url = new URL(info.req.url || '', `http://${info.req.headers.host}`);
      const request = info.req as ExtendedIncomingMessage;
      if (url.searchParams.has('contextId')) {
        request.wsContextId = url.searchParams.get('contextId')?.trim() || null;
      }
      if (!this.authManager.isAuthenticationRequired()) {
        request.wsToken = url.searchParams.get('token') || null;
        callback(true);
        return;
      }

      const token =
        url.searchParams.get('token') || info.req.headers.authorization?.replace('Bearer ', '');

      if (!token) {
        callback(false, 401, 'Unauthorized: No token provided');
        return;
      }

      const validation = this.authManager.validateToken(token);

      if (!validation.isValid) {
        callback(false, 401, 'Unauthorized: Invalid token');
        return;
      }

      request.wsToken = token;
      callback(true);
    } catch (error) {
      console.error('WebSocket verify client error:', error);
      callback(false, 500, 'Internal server error');
    }
  }

  /**
   * Handle new WebSocket connection
   */
  private handleConnection(ws: WebSocket, req: http.IncomingMessage): void {
    const extendedReq = req as ExtendedIncomingMessage;
    const token = extendedReq.wsToken;

    if (this.authManager.isAuthenticationRequired() && !token) {
      console.error('WebSocket connection without token');
      ws.close(1008, 'Token required');
      return;
    }

    const clientId = this.generateClientId();

    const clientInfo: ClientInfo = {
      token: token ?? null,
      contextId: extendedReq.wsContextId,
      connectedAt: new Date(),
      lastActivity: new Date(),
      clientId,
    };

    this.clients.set(ws, clientInfo);

    // Add to token-based map for multi-tab support
    if (clientInfo.token) {
      let tokenClients = this.clientsByToken.get(clientInfo.token);
      if (!tokenClients) {
        tokenClients = new Set();
        this.clientsByToken.set(clientInfo.token, tokenClients);
      }
      tokenClients.add(ws);
    }

    this.updateClientCount();

    console.log(`WebSocket client connected: ${clientId} - Total clients: ${this.clients.size}`);

    const authMessage: WebSocketMessage = {
      type: 'AUTH_SUCCESS',
      timestamp: new Date().toISOString(),
      clientId,
    };
    this.sendToClient(ws, authMessage);

    this.sendCurrentStatus(ws, clientInfo);

    ws.on('message', (data) => this.handleMessage(ws, data));
    ws.on('close', () => this.handleDisconnect(ws));
    ws.on('error', (error) => this.handleError(ws, error));
    ws.on('pong', () => this.handlePong(ws));

    this.startPingInterval(ws);
  }

  /**
   * Handle incoming message from client
   */
  private async handleMessage(ws: WebSocket, data: RawData): Promise<void> {
    try {
      const clientInfo = this.clients.get(ws);
      if (!clientInfo) {
        console.error('Message from unknown client');
        return;
      }

      clientInfo.lastActivity = new Date();

      let parsedData: unknown;
      try {
        parsedData = JSON.parse(data.toString());
      } catch (parseError) {
        console.error('Failed to parse WebSocket message:', parseError);
        const errorMessage: WebSocketMessage = {
          type: 'ERROR',
          timestamp: new Date().toISOString(),
          error: 'Invalid JSON format',
        };
        this.sendToClient(ws, errorMessage);
        return;
      }

      const validation = WebSocketCommandSchema.safeParse(parsedData);

      if (!validation.success) {
        const errorMessage: WebSocketMessage = {
          type: 'ERROR',
          timestamp: new Date().toISOString(),
          error: createValidationError(validation.error).error,
        };
        this.sendToClient(ws, errorMessage);
        return;
      }

      const command = validation.data;

      await this.handleCommand(ws, clientInfo, command);
    } catch (error) {
      console.error('Error handling WebSocket message:', error);
      const errorMessage: WebSocketMessage = {
        type: 'ERROR',
        timestamp: new Date().toISOString(),
        error: 'Failed to process message',
      };
      this.sendToClient(ws, errorMessage);
    }
  }

  /**
   * Handle WebSocket command
   */
  private async handleCommand(
    ws: WebSocket,
    client: ClientInfo,
    command: WebSocketCommand
  ): Promise<void> {
    try {
      switch (command.command) {
        case 'REQUEST_STATUS':
          if (command.contextId !== undefined) client.contextId = command.contextId;
          this.sendCurrentStatus(ws, client);
          break;

        case 'EXECUTE_GCODE': {
          if (!command.gcode) {
            throw new AppError('G-code command required', ErrorCode.VALIDATION);
          }

          const contextId = this.getClientContextId(client);

          if (!contextId) {
            throw new AppError('No active printer context', ErrorCode.PRINTER_NOT_CONNECTED);
          }

          const result = await this.backendManager.executeGCodeCommand(contextId, command.gcode);

          const response: WebSocketMessage = {
            type: 'COMMAND_RESULT',
            timestamp: new Date().toISOString(),
            command: command.command,
            success: result.success,
            error: result.error,
          };
          this.sendToClient(ws, response);
          break;
        }

        case 'PING': {
          const pongMessage: WebSocketMessage = {
            type: 'PONG',
            timestamp: new Date().toISOString(),
          };
          this.sendToClient(ws, pongMessage);
          break;
        }

        default: {
          // Exhaustiveness check
          const _exhaustive: never = command.command;
          throw new AppError(`Unknown command: ${_exhaustive}`, ErrorCode.VALIDATION);
        }
      }
    } catch (error) {
      const appError = toAppError(error);
      const errorMessage: WebSocketMessage = {
        type: 'ERROR',
        timestamp: new Date().toISOString(),
        error: appError.message,
      };
      this.sendToClient(ws, errorMessage);
    }
  }

  /**
   * Handle client disconnect
   */
  private handleDisconnect(ws: WebSocket): void {
    const clientInfo = this.clients.get(ws);
    if (!clientInfo) return;

    console.log(`WebSocket client disconnected: ${clientInfo.clientId}`);

    this.clients.delete(ws);

    if (clientInfo.token) {
      const tokenClients = this.clientsByToken.get(clientInfo.token);
      if (tokenClients) {
        tokenClients.delete(ws);
        if (tokenClients.size === 0) {
          this.clientsByToken.delete(clientInfo.token);
        }
      }
    }

    this.updateClientCount();
  }

  /**
   * Handle WebSocket error
   */
  private handleError(ws: WebSocket, error: Error): void {
    console.error('WebSocket error:', error);
    ws.close();
  }

  /**
   * Handle pong response
   */
  private handlePong(ws: WebSocket): void {
    const clientInfo = this.clients.get(ws);
    if (clientInfo) {
      clientInfo.lastActivity = new Date();
    }
  }

  /**
   * Start ping interval for keep-alive
   */
  private startPingInterval(ws: WebSocket): void {
    const interval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      } else {
        clearInterval(interval);
      }
    }, 30000); // Ping every 30 seconds

    ws.on('close', () => clearInterval(interval));
  }

  private sendCurrentStatus(ws: WebSocket, client: ClientInfo): void {
    const contextId = this.getClientContextId(client);
    const data = contextId ? this.latestPollingDataByContext.get(contextId) : undefined;
    this.sendToClient(ws, {
      type: 'STATUS_UPDATE',
      timestamp: new Date().toISOString(),
      contextId: contextId ?? undefined,
      status: contextId && data ? this.formatPollingData(contextId, data) : null,
    });
  }

  /**
   * Format polling data for WebSocket transmission
   */
  private formatPollingData(contextId: string, data: PollingData): PrinterStatusData | null {
    if (!data.printerStatus) {
      return null;
    }

    const status = data.printerStatus;
    const currentJob = status.currentJob;

    // The library completion time is a Date here; serialize it to an ISO string
    // so the wire payload matches PrinterStatusData (string | null).
    const completionDate = currentJob?.progress.completionTime;

    const bedTemp = status.temperatures?.bed || { current: 0, target: 0 };
    const extruderTemp = status.temperatures?.extruder || { current: 0, target: 0 };

    const rawFiltrationMode = status.filtration?.mode || 'none';
    const filtrationMode: 'external' | 'internal' | 'none' =
      rawFiltrationMode === 'external' || rawFiltrationMode === 'internal'
        ? rawFiltrationMode
        : 'none';

    // Creator 5 series (multi-tool) fields. Undefined/empty on single-nozzle printers.
    const toolTemps = (status.toolTemps ?? []).map((tool) => ({
      current: Math.round(tool.current),
      target: Math.round(tool.target),
    }));
    const chamber = status.temperatures?.chamber;

    return {
      printerState: status.state, // Note: 'state' not 'printerState'
      firmwareState: status.firmwareState,
      doorStatus: status.doorStatus,
      contextId,
      printerConnected: data.isConnected,
      speedPercent: status.speedPercent,
      zOffsetMm: status.zOffsetMm,
      observedAt: status.lastUpdate.getTime(),
      statusAgeMs: Math.max(0, Date.now() - status.lastUpdate.getTime()),
      bedTemperature: Math.round(bedTemp.current),
      bedTargetTemperature: Math.round(bedTemp.target),
      nozzleTemperature: Math.round(extruderTemp.current),
      nozzleTargetTemperature: Math.round(extruderTemp.target),
      // Progress from currentJob if available
      progress: currentJob ? currentJob.progress.percentage : 0,
      currentLayer: currentJob?.progress.currentLayer ?? undefined,
      totalLayers: currentJob?.progress.totalLayers ?? undefined,
      jobName: currentJob?.fileName || null,
      timeElapsed: currentJob?.progress.elapsedTime ?? undefined,
      timeRemaining: currentJob?.progress.timeRemaining ?? undefined,
      formattedEta:
        currentJob?.progress.formattedEta !== undefined
          ? currentJob.progress.formattedEta
          : undefined,
      completionTime: completionDate instanceof Date ? completionDate.toISOString() : null,
      elapsedTimeSeconds:
        currentJob?.progress.elapsedTimeSeconds !== undefined
          ? currentJob.progress.elapsedTimeSeconds
          : undefined,
      filtrationMode: filtrationMode,
      // Weight and length from job progress
      estimatedWeight: currentJob?.progress.weightUsed || undefined,
      estimatedLength: currentJob?.progress.lengthUsed || undefined,
      thumbnailData: data.thumbnailData || null, // Include thumbnail data
      // Backend provides filament usage in meters, same as main UI
      cumulativeFilament: status.cumulativeStats?.totalFilamentUsed || undefined,
      cumulativePrintTime: status.cumulativeStats?.totalPrintTime || undefined,
      // Creator 5 multi-tool + chamber + air-quality fields
      toolTemps: toolTemps.length > 0 ? toolTemps : undefined,
      chamberTemperature: chamber ? Math.round(chamber.current) : undefined,
      chamberTargetTemperature: chamber ? Math.round(chamber.target) : undefined,
      hasChamberControl: chamber !== undefined ? true : undefined,
      tvocLevel: status.filtration?.tvocLevel,
    };
  }

  /**
   * Broadcast printer status to all connected clients
   * Accepts PollingData from the polling service
   */
  public async broadcastPrinterStatus(contextId: string, data: PollingData): Promise<void> {
    this.latestPollingDataByContext.set(contextId, data);
    if (!this.isRunning || this.clients.size === 0) return;

    this.broadcastForContext(contextId, () => ({
      type: 'STATUS_UPDATE',
      timestamp: new Date().toISOString(),
      contextId,
      status: this.formatPollingData(contextId, data),
    }));
  }

  /**
   * Handle Spoolman spool selection changes
   * Broadcasts SPOOLMAN_UPDATE messages to all connected clients
   */
  private handleSpoolmanChanged(event: SpoolmanChangedEvent): void {
    if (!this.isRunning || this.clients.size === 0) {
      return;
    }

    console.log(`[WebSocketManager] Broadcasting Spoolman update for context ${event.contextId}`);

    const spoolmanMessage: WebSocketMessage = {
      type: 'SPOOLMAN_UPDATE',
      timestamp: new Date().toISOString(),
      contextId: event.contextId,
      spool: event.spool,
    };

    this.broadcastForContext(event.contextId, () => spoolmanMessage);
  }

  /**
   * Broadcast a printer reboot lifecycle update to all connected clients.
   * Called by the PrinterRebootService as the reboot progresses so the WebUI
   * reboot overlay can follow along.
   */
  public broadcastRebootStatus(contextId: string, payload: RebootStatusPayload): void {
    if (!this.isRunning || this.clients.size === 0) {
      return;
    }

    this.broadcastForContext(contextId, () => ({
      type: 'REBOOT_STATUS',
      timestamp: new Date().toISOString(),
      contextId,
      reboot: payload,
    }));
  }

  /**
   * Send message to specific client
   */
  private sendToClient(ws: WebSocket, message: WebSocketMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  private broadcastForContext(contextId: string, createMessage: () => WebSocketMessage): void {
    let payload: string | undefined;
    const activeContextId = this.getActiveContextId();
    for (const [ws, client] of this.clients) {
      const selected = client.contextId === undefined ? activeContextId : client.contextId;
      if (selected === contextId && ws.readyState === WebSocket.OPEN) {
        payload ??= JSON.stringify(createMessage());
        ws.send(payload);
      }
    }
  }

  /**
   * Broadcast message to all clients with specific token
   */
  public broadcastToToken(token: string, message: WebSocketMessage): void {
    const clients = this.clientsByToken.get(token);
    if (!clients) return;

    const messageStr = JSON.stringify(message);

    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(messageStr);
      }
    }
  }

  /**
   * Update client count in WebUIManager
   */
  private updateClientCount(): void {
    const webUIManager = getWebUIManager();
    webUIManager.updateClientCount(this.clients.size);
  }

  private getActiveContextId(): string | null {
    const contextManager = getPrinterContextManager();
    return contextManager.getActiveContextId();
  }

  private getClientContextId(client: ClientInfo): string | null {
    return client.contextId === undefined ? this.getActiveContextId() : client.contextId;
  }

  /**
   * Generate unique client ID
   */
  private generateClientId(): string {
    return `client-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Get current client count
   */
  public getClientCount(): number {
    return this.clients.size;
  }

  /**
   * Get clients by token
   */
  public getClientsByToken(token: string): number {
    return this.clientsByToken.get(token)?.size || 0;
  }

  /**
   * Disconnect all clients with specific token
   */
  public disconnectToken(token: string): void {
    const clients = this.clientsByToken.get(token);
    if (!clients) return;

    for (const ws of clients) {
      ws.close(1000, 'Token revoked');
    }
  }

  /**
   * Check if server is running
   */
  public isServerRunning(): boolean {
    return this.isRunning;
  }

  /**
   * Shutdown WebSocket server
   */
  public shutdown(): void {
    if (!this.wss) return;

    for (const [ws] of this.clients) {
      ws.close(1000, 'Server shutting down');
    }

    this.clients.clear();
    this.clientsByToken.clear();
    this.latestPollingDataByContext.clear();

    this.wss.close(() => {
      console.log('WebSocket server shut down');
    });

    this.wss = null;
    this.isRunning = false;
  }

  /**
   * Dispose and cleanup
   */
  public dispose(): void {
    this.shutdown();
    this.removeAllListeners();
    WebSocketManager.instance = null;
  }
}

/**
 * Get singleton instance of WebSocketManager
 */
export function getWebSocketManager(): WebSocketManagerInstance {
  return WebSocketManager.getInstance();
}
