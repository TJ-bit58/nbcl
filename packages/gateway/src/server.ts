import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { decodeModelId, type HostId } from '@nbcl/adapters';
import { loadProfiles, resolveProfiles, type ProfileSet, type Resolved } from '@nbcl/core';
import { firstHeaderValue, parseRequestToIR, serializeIR, type CanonicalRequestIR } from './canonical-ir.js';
import { normalizeRequest } from './normalizer.js';
import { ReasoningStateStore, type ReasoningStateStoreOptions } from './reasoning-store.js';
import { createResponseCapture } from './response-capture.js';
import { decompressZstdRequestBody } from './zstd.js';

export interface ThinGatewayOptions {
  /** Upstream base URL (e.g. http://127.0.0.1:15721 or https://api.deepseek.com). */
  upstreamUrl: string;
  /** Bind port; defaults to 0 (ephemeral random free port on 127.0.0.1). */
  port?: number;
  /** Default host ID used for capability resolution when not inferred from protocol. */
  host?: HostId;
  /** Endpoint preset name or URL for Capability Registry / Overlay lookup. */
  endpoint?: string;
  /** Optional explicit model ID override when request body omits model. */
  model?: string;
  /** Preloaded ProfileSet (defaults to loading from cwd/env). */
  profiles?: ProfileSet;
  /** Optional working directory & env for profile loading when profiles is omitted. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Pure-memory LRU Reasoning State Store options (TTL, capacity caps, injectable clock). */
  reasoningStore?: ReasoningStateStoreOptions | ReasoningStateStore;
}

export interface ThinGateway {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly url: string;
  readonly upstreamUrl: string;
  readonly reasoningStore: ReasoningStateStore;
  close(): Promise<void>;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

function cloneHeaders(incoming: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    out[lower] = Array.isArray(v) ? [...v] : v;
  }
  return out;
}

function mergeQueryStrings(baseSearch: string, reqSearch: string): string {
  if (!baseSearch && !reqSearch) return '';
  if (!baseSearch) return reqSearch;
  if (!reqSearch) return baseSearch;
  const merged = new URLSearchParams(baseSearch);
  const incoming = new URLSearchParams(reqSearch);
  for (const [k, v] of incoming.entries()) {
    merged.set(k, v);
  }
  const s = merged.toString();
  return s ? `?${s}` : '';
}

/**
 * Joins an upstream base path + optional base query (e.g. "/v1?api-version=2025-01-01")
 * with an incoming request path (e.g. "/v1/messages", "/responses") without duplicating overlapping segments.
 */
export function joinUpstreamPath(basePathname: string, requestUrl: string, baseSearch = ''): string {
  const qIdx = requestUrl.indexOf('?');
  const reqPath = qIdx === -1 ? requestUrl : requestUrl.slice(0, qIdx);
  const reqQuery = qIdx === -1 ? '' : requestUrl.slice(qIdx);
  const query = mergeQueryStrings(baseSearch, reqQuery);

  const cleanBase = basePathname.replace(/\/+$/, '');
  const cleanReq = reqPath.startsWith('/') ? reqPath : `/${reqPath}`;

  if (!cleanBase || cleanBase === '/') {
    return `${cleanReq}${query}`;
  }

  if (cleanReq === cleanBase || cleanReq.startsWith(`${cleanBase}/`)) {
    return `${cleanReq}${query}`;
  }

  const baseParts = cleanBase.split('/').filter(Boolean);
  const reqParts = cleanReq.split('/').filter(Boolean);
  const maxOverlap = Math.min(baseParts.length, reqParts.length);
  for (let overlap = maxOverlap; overlap >= 1; overlap--) {
    const baseTail = baseParts.slice(baseParts.length - overlap);
    const reqHead = reqParts.slice(0, overlap);
    if (baseTail.every((seg, i) => seg === reqHead[i])) {
      const merged = [...baseParts, ...reqParts.slice(overlap)].join('/');
      return `/${merged}${query}`;
    }
  }

  return `${cleanBase}${cleanReq}${query}`;
}

function sendGatewayError(hostRes: http.ServerResponse, status: number, message: string): void {
  if (hostRes.headersSent) {
    hostRes.end();
    return;
  }
  const payload = JSON.stringify({ error: { type: 'nbcl_gateway_error', message } });
  hostRes.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(payload)),
  });
  hostRes.end(payload);
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function resolveForRequest(
  profiles: ProfileSet,
  ir: CanonicalRequestIR,
  opts: ThinGatewayOptions,
): Resolved | undefined {
  const host: HostId =
    ir.protocol === 'anthropic-messages'
      ? 'claude'
      : ir.protocol === 'openai-responses'
        ? 'codex'
        : opts.host ?? 'claude';
  const rawModel = ir.model ?? opts.model;
  const decodedModel = rawModel ? decodeModelId(rawModel).canonical ?? rawModel : undefined;
  try {
    return resolveProfiles(profiles, {
      host,
      model: decodedModel,
      endpoint: opts.endpoint ?? opts.upstreamUrl,
      baseUrl: opts.upstreamUrl,
    });
  } catch {
    return undefined;
  }
}

/**
 * Starts a local Thin Gateway bound exclusively to 127.0.0.1 (port 0 by default).
 * Uses direct node:http / node:https requests to bypass Windows WinINET / system proxy.
 * Never performs reactive 400/429/500 retries or failover (orthogonal to CC Switch :15721).
 */
export async function createThinGateway(options: ThinGatewayOptions): Promise<ThinGateway> {
  let upstreamParsed: URL;
  try {
    upstreamParsed = new URL(options.upstreamUrl);
  } catch {
    throw new Error(`Invalid upstreamUrl "${options.upstreamUrl}"`);
  }
  if (upstreamParsed.protocol !== 'http:' && upstreamParsed.protocol !== 'https:') {
    throw new Error(`Unsupported upstreamUrl protocol "${upstreamParsed.protocol}"`);
  }

  const profiles =
    options.profiles ?? loadProfiles({ repoDir: options.cwd ?? process.cwd(), env: options.env ?? process.env });
  const reasoningStore =
    options.reasoningStore instanceof ReasoningStateStore
      ? options.reasoningStore
      : new ReasoningStateStore(options.reasoningStore);
  const isHttps = upstreamParsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const upstreamPort = upstreamParsed.port ? Number(upstreamParsed.port) : isHttps ? 443 : 80;

  const server = http.createServer((req, hostRes) => {
    void (async () => {
      let rawBytes: Buffer;
      try {
        rawBytes = await readRequestBody(req);
      } catch (err) {
        sendGatewayError(hostRes, 400, `Failed to read request body: ${(err as Error).message}`);
        return;
      }

      const headers = cloneHeaders(req.headers);
      const contentEncoding = firstHeaderValue(headers, 'content-encoding');

      let decodedBytes = rawBytes;
      if (contentEncoding) {
        try {
          const decomp = decompressZstdRequestBody(rawBytes, contentEncoding);
          if (decomp.decompressed) {
            decodedBytes = decomp.body;
            delete headers['content-encoding'];
          }
        } catch (err) {
          sendGatewayError(
            hostRes,
            400,
            `Failed to decompress request body (${contentEncoding}): ${(err as Error).message}`,
          );
          return;
        }
      }

      let parsedBody: Record<string, unknown> | null = null;
      const contentType = (firstHeaderValue(headers, 'content-type') ?? '').toLowerCase();
      if (decodedBytes.byteLength > 0 && (contentType.includes('application/json') || contentType === '')) {
        try {
          const parsed: unknown = JSON.parse(decodedBytes.toString('utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedBody = parsed as Record<string, unknown>;
          }
        } catch {
          parsedBody = null;
        }
      }

      const method = req.method ?? 'POST';
      const reqUrl = req.url ?? '/';
      const ir = parseRequestToIR({
        method,
        path: reqUrl,
        headers,
        rawBody: parsedBody,
        rawBytes: decodedBytes,
      });
      const resolved = resolveForRequest(profiles, ir, options);
      const normActions = normalizeRequest(ir, {
        upstreamUrl: options.upstreamUrl,
        resolved,
        reasoningStore,
      });
      const outboundBytes = serializeIR(ir);

      const outHeaders: http.OutgoingHttpHeaders = { ...ir.headers };
      delete outHeaders['content-length'];
      if (outboundBytes.byteLength > 0 || method === 'POST' || method === 'PUT' || method === 'PATCH') {
        outHeaders['content-length'] = String(outboundBytes.byteLength);
      }
      outHeaders.host = upstreamParsed.host;

      const targetPath = joinUpstreamPath(upstreamParsed.pathname, ir.path, upstreamParsed.search);

      const proxyReq = transport.request(
        {
          protocol: upstreamParsed.protocol,
          hostname: upstreamParsed.hostname,
          port: upstreamPort,
          path: targetPath,
          method: ir.method,
          headers: outHeaders,
        },
        (proxyRes) => {
          const statusCode = proxyRes.statusCode ?? 502;
          const resHeaders: http.OutgoingHttpHeaders = {};
          for (const [k, v] of Object.entries(proxyRes.headers)) {
            if (v === undefined) continue;
            if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
            resHeaders[k] = v;
          }

          const capture = createResponseCapture({
            protocol: ir.protocol,
            statusCode,
            contentType: firstHeaderValue(proxyRes.headers, 'content-type') ?? '',
            contentEncoding: firstHeaderValue(proxyRes.headers, 'content-encoding'),
            sessionKey: normActions.effectiveSessionKey,
            store: reasoningStore,
          });

          hostRes.writeHead(statusCode, resHeaders);
          proxyRes.on('data', (chunk: Buffer) => {
            capture.onChunk(chunk);
            if (!hostRes.writableEnded) {
              const ok = hostRes.write(chunk);
              if (!ok) {
                proxyRes.pause();
                hostRes.once('drain', () => proxyRes.resume());
              }
            }
          });
          proxyRes.on('end', () => {
            capture.onEnd();
            if (!hostRes.writableEnded) {
              hostRes.end();
            }
          });
          proxyRes.on('error', () => {
            capture.onEnd();
            if (!hostRes.writableEnded) {
              hostRes.end();
            }
          });
        },
      );

      proxyReq.on('error', (err) => {
        sendGatewayError(hostRes, 502, `Upstream request failed: ${err.message}`);
      });

      // Use hostRes 'close' (not req 'close', which fires on body completion in Node 20/22)
      hostRes.on('close', () => {
        if (!hostRes.writableEnded) {
          proxyReq.destroy();
        }
      });

      if (outboundBytes.byteLength > 0) {
        proxyReq.write(outboundBytes);
      }
      proxyReq.end();
    })();
  });

  const bindPort = options.port ?? 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(bindPort, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  let closed = false;
  return {
    host: '127.0.0.1',
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    upstreamUrl: options.upstreamUrl,
    reasoningStore,
    close() {
      reasoningStore.clear();
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
