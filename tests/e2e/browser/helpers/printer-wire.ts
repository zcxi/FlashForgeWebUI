/** @fileoverview Records WebUI commands on a loopback proxy in front of the emulator. */

import { once } from 'node:events';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';

interface PrinterRequest {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
  readonly json?: {
    fileName?: string;
    materialMappings?: unknown;
    payload?: { cmd: string; args: Record<string, unknown> };
  };
}

type ResponseOverride = (
  request: PrinterRequest
) =>
  | undefined
  | { code: number; message: string }
  | Promise<undefined | { code: number; message: string }>;

export async function startPrinterWire(emulatorPort: number) {
  const commands: PrinterRequest[] = [];
  let override: ResponseOverride | undefined;
  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);

    if (['/control', '/printGcode', '/uploadGcode'].includes(pathname)) {
      const command: PrinterRequest = {
        path: pathname,
        headers: req.headers,
        body,
        json: pathname === '/uploadGcode' ? undefined : JSON.parse(body.toString('utf8')),
      };
      commands.push(command);
      const replacement = await override?.(command);
      if (replacement) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(replacement));
        return;
      }
    }

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (['connection', 'content-length', 'expect', 'host', 'transfer-encoding'].includes(key))
        continue;
      if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    }
    const response = await fetch(`http://127.0.0.1:${emulatorPort}${pathname}`, {
      method: req.method,
      headers,
      body: body.length ? new Uint8Array(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const responseBody = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, {
      'content-type': response.headers.get('content-type') ?? 'application/octet-stream',
    });
    res.end(responseBody);
  }

  const server = createServer((req, res) => {
    void forward(req, res).catch((error: unknown) => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: -1, message: String(error) }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback proxy port');
  return {
    port: address.port,
    commands,
    setOverride(handler?: ResponseOverride) {
      override = handler;
    },
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
