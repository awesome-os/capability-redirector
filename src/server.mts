/**
 * @file src/server.mts
 * @description Zero-dependency HTTP redirector server for Awesome-OS OCI-CAS blobs
 * and GitHub Release capability assets.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { CapabilityRedirector } from './index.mts';

export interface RedirectorServerOptions {
  host?: string;
  port?: number;
}

export interface ServerAddress {
  host: string;
  port: number;
  url: string;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function sendRedirect(
  res: ServerResponse,
  location: string,
  mirrorId: string,
  region: string,
): void {
  res.writeHead(302, {
    location,
    'x-awesome-mirror': mirrorId,
    'x-awesome-region': region,
    'cache-control': 'public, max-age=300',
  });
  res.end();
}

function extractRegion(url: URL, req: IncomingMessage): string | undefined {
  const queryRegion = url.searchParams.get('region');
  if (queryRegion && queryRegion.trim()) return queryRegion.trim();
  const header = req.headers['x-awesome-region'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  return undefined;
}

export class CapabilityRedirectorServer {
  readonly redirector: CapabilityRedirector;
  private readonly host: string;
  private readonly port: number;
  private server: Server | null = null;

  constructor(
    redirector: CapabilityRedirector = new CapabilityRedirector(),
    opts: RedirectorServerOptions = {},
  ) {
    this.redirector = redirector;
    this.host = opts.host ?? '127.0.0.1';
    this.port = opts.port ?? 8787;
  }

  handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    const hostHeader = req.headers.host ?? `${this.host}:${this.port}`;
    const parsedUrl = new URL(req.url ?? '/', `http://${hostHeader}`);
    const pathname = parsedUrl.pathname;

    if (pathname === '/health') {
      const summary = this.redirector.getHealthSummary();
      sendJson(res, summary.status === 'down' ? 503 : 200, summary);
      return;
    }

    if (pathname === '/mirrors') {
      sendJson(res, 200, {
        defaultRegion: this.redirector.defaultRegion,
        mirrors: this.redirector.getMirrors(),
      });
      return;
    }

    const region = extractRegion(parsedUrl, req);
    const requireHealthyParam = parsedUrl.searchParams.get('requireHealthy');
    const requireHealthy = requireHealthyParam === 'false' ? false : true;

    const blobMatch = /^\/cas\/blobs\/sha256\/([^/]+)$/.exec(pathname);
    if (blobMatch) {
      const digest = decodeURIComponent(blobMatch[1]);
      try {
        const resolved = this.redirector.resolveBlobUrl(digest, { region, requireHealthy });
        sendRedirect(res, resolved.url, resolved.mirror.id, resolved.region);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status = message.includes('No healthy mirrors') ? 503 : 400;
        sendJson(res, status, { error: message });
      }
      return;
    }

    const capMatch = /^\/cap\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (capMatch) {
      const repo = decodeURIComponent(capMatch[1]);
      const tag = decodeURIComponent(capMatch[2]);
      const asset = decodeURIComponent(capMatch[3]);
      try {
        const resolved = this.redirector.resolveCapabilityUrl(repo, tag, asset, {
          region,
          requireHealthy,
        });
        sendRedirect(res, resolved.url, resolved.mirror.id, resolved.region);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status = message.includes('No healthy mirrors') ? 503 : 400;
        sendJson(res, status, { error: message });
      }
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  }

  async start(port: number = this.port, host: string = this.host): Promise<ServerAddress> {
    if (this.server) {
      const addr = this.server.address() as AddressInfo;
      return { host: addr.address, port: addr.port, url: `http://${addr.address}:${addr.port}` };
    }
    const srv = createServer((req, res) => this.handleRequest(req, res));
    this.server = srv;

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, host, () => {
        srv.off('error', reject);
        resolve();
      });
    });

    const addr = srv.address() as AddressInfo;
    return {
      host: addr.address,
      port: addr.port,
      url: `http://${addr.address}:${addr.port}`,
    };
  }

  async stop(): Promise<void> {
    const srv = this.server;
    if (!srv) return;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '127.0.0.1';
  const server = new CapabilityRedirectorServer(new CapabilityRedirector(), { host, port });
  const addr = await server.start();
  console.log(JSON.stringify({ ok: true, listening: addr.url }));
}
