import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { decodeModelId, type HostId } from '@nbcl/adapters';
import { loadProfiles, redact, resolveProfiles, type ProfileSet, type Resolved } from '@nbcl/core';
import { firstHeaderValue, parseRequestToIR, serializeIR, type CanonicalRequestIR } from './canonical-ir.js';
import { normalizeRequest } from './normalizer.js';
import { ReasoningStateStore, type ReasoningStateStoreOptions } from './reasoning-store.js';
import { createResponseCapture } from './response-capture.js';
import {
  buildErrorPayload,
  createSseSanitizer,
  isSanitizableProtocol,
  keepaliveWireFrame,
  resolveSseSanitizationConfig,
  type SanitizableProtocol,
  type SseSanitizerOverrides,
} from './sse-sanitizer.js';
import { extractToolSchemas } from './tool-json-repair.js';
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
  /** Optional SSE Sanitizer overrides (e.g. short keepaliveHeartbeatMs for deterministic tests). */
  sseSanitizer?: SseSanitizerOverrides;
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

function writeSseErrorAndEnd(
  hostRes: http.ServerResponse,
  protocol: SanitizableProtocol,
  err: { type: string; code?: string; message: string },
): void {
  const { sseFrame } = buildErrorPayload(protocol, err);
  if (!hostRes.writableEnded) {
    hostRes.write(sseFrame);
    hostRes.end();
  }
}

function createDecompressedSseSource(
  proxyRes: http.IncomingMessage,
  encoding: string,
): { supported: boolean; source: Readable } {
  if (!encoding || encoding === 'identity') {
    return { supported: true, source: proxyRes };
  }
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    const gunzip = zlib.createGunzip();
    proxyRes.pipe(gunzip);
    return { supported: true, source: gunzip };
  }
  if (encoding === 'deflate') {
    const inflate = zlib.createInflate();
    proxyRes.pipe(inflate);
    return { supported: true, source: inflate };
  }
  if (encoding === 'br') {
    const brotli = zlib.createBrotliDecompress();
    proxyRes.pipe(brotli);
    return { supported: true, source: brotli };
  }
  return { supported: false, source: proxyRes };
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
    throw new Error(`Invalid upstreamUrl "${redact(options.upstreamUrl)}"`);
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
  const activeTimers = new Set<NodeJS.Timeout>();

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
      const toolSchemas = extractToolSchemas(ir.protocol, ir.rawBody);
      const sseConfig = resolveSseSanitizationConfig(resolved, options.sseSanitizer);
      const sanitizableProto = isSanitizableProtocol(ir.protocol) ? ir.protocol : null;
      const outboundBytes = serializeIR(ir);

      const outHeaders: http.OutgoingHttpHeaders = { ...ir.headers };
      delete outHeaders['content-length'];
      if (outboundBytes.byteLength > 0 || method === 'POST' || method === 'PUT' || method === 'PATCH') {
        outHeaders['content-length'] = String(outboundBytes.byteLength);
      }
      outHeaders.host = upstreamParsed.host;

      const targetPath = joinUpstreamPath(upstreamParsed.pathname, ir.path, upstreamParsed.search);

      let sseStreamOpened = false;
      let responseFinalized = false;
      let silenceTimer: NodeJS.Timeout | null = null;
      let activeDecompressor: Readable | null = null;
      let sseHeadersTemplate: http.OutgoingHttpHeaders = {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
      };

      const clearSilenceTimer = (): void => {
        if (silenceTimer !== null) {
          clearTimeout(silenceTimer);
          activeTimers.delete(silenceTimer);
          silenceTimer = null;
        }
      };

      const ensureSseOpen = (): void => {
        if (sseStreamOpened || hostRes.headersSent || responseFinalized) return;
        sseStreamOpened = true;
        hostRes.writeHead(200, sseHeadersTemplate);
      };

      // Reset silence timer strictly on downstream host activity (writeSse / keepalive)
      // so slow TTFB after headers or long buffered tool blocks still receive heartbeats.
      const resetSilenceTimer = (): void => {
        clearSilenceTimer();
        if (!sanitizableProto || sseConfig.keepaliveHeartbeatMs <= 0 || responseFinalized || hostRes.writableEnded) {
          return;
        }
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          if (silenceTimer === timer) silenceTimer = null;
          if (responseFinalized || hostRes.writableEnded) return;
          ensureSseOpen();
          if (!hostRes.writableEnded) {
            hostRes.write(keepaliveWireFrame(sanitizableProto));
          }
          resetSilenceTimer();
        }, sseConfig.keepaliveHeartbeatMs);
        silenceTimer = timer;
        activeTimers.add(timer);
      };

      const ensureSilenceTimerRunning = (): void => {
        if (silenceTimer === null) resetSilenceTimer();
      };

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

          const resContentType = (firstHeaderValue(proxyRes.headers, 'content-type') ?? '').toLowerCase();
          const isSseResponse =
            statusCode >= 200 && statusCode < 300 && resContentType.includes('text/event-stream');
          const resEnc = (firstHeaderValue(proxyRes.headers, 'content-encoding') ?? '').toLowerCase();
          const decompressed = sanitizableProto && isSseResponse ? createDecompressedSseSource(proxyRes, resEnc) : null;

          if (sanitizableProto && isSseResponse && decompressed?.supported) {
            const cleanSseHeaders: http.OutgoingHttpHeaders = {};
            for (const [k, v] of Object.entries(resHeaders)) {
              const lower = k.toLowerCase();
              if (lower === 'content-length' || lower === 'content-encoding') continue;
              cleanSseHeaders[k] = v;
            }
            if (!cleanSseHeaders['cache-control']) cleanSseHeaders['cache-control'] = 'no-cache';
            sseHeadersTemplate = cleanSseHeaders;

            const source = decompressed.source;
            if (source !== proxyRes) activeDecompressor = source;
            let sourcePaused = false;

            const sanitizer = createSseSanitizer({
              protocol: sanitizableProto,
              config: sseConfig,
              toolSchemas,
              sessionKey: normActions.effectiveSessionKey,
              reasoningStore,
              sink: {
                ensureStreamOpen: ensureSseOpen,
                isStreamOpen: () => sseStreamOpened || hostRes.headersSent,
                writeSse(chunk: string) {
                  if (hostRes.writableEnded) return;
                  resetSilenceTimer();
                  const ok = hostRes.write(chunk);
                  if (!ok && !sourcePaused) {
                    sourcePaused = true;
                    source.pause();
                    hostRes.once('drain', () => {
                      sourcePaused = false;
                      source.resume();
                    });
                  }
                },
                sendHttpError(status: number, body: Record<string, unknown>) {
                  clearSilenceTimer();
                  responseFinalized = true;
                  if (!hostRes.headersSent) {
                    const payload = JSON.stringify(body);
                    hostRes.writeHead(status, {
                      'content-type': 'application/json',
                      'content-length': String(Buffer.byteLength(payload)),
                    });
                    hostRes.end(payload);
                  } else if (!hostRes.writableEnded) {
                    hostRes.end();
                  }
                },
                endStream() {
                  clearSilenceTimer();
                  responseFinalized = true;
                  if (!hostRes.writableEnded) {
                    hostRes.end();
                  }
                },
                abortUpstream() {
                  if (activeDecompressor) {
                    activeDecompressor.destroy();
                    activeDecompressor = null;
                  }
                  proxyRes.destroy();
                  proxyReq.destroy();
                },
              },
            });

            // Start silence timer if not already running (preserve pre-header elapsed time!)
            ensureSilenceTimerRunning();

            source.on('data', (chunk: Buffer) => {
              if (sanitizer.terminated) return;
              sanitizer.onChunk(chunk);
            });
            source.on('end', () => {
              clearSilenceTimer();
              sanitizer.onEnd();
            });
            source.on('error', (err) => {
              clearSilenceTimer();
              sanitizer.onUpstreamError(err.message);
            });
            if (source !== proxyRes) {
              proxyRes.on('error', (err) => {
                clearSilenceTimer();
                sanitizer.onUpstreamError(err.message);
              });
            }
            return;
          }

          clearSilenceTimer();

          // If a pre-header keepalive already opened an SSE stream, convert non-2xx/non-SSE upstream response into SSE error
          if (sseStreamOpened && sanitizableProto) {
            const errChunks: Buffer[] = [];
            let totalErrBytes = 0;
            proxyRes.on('data', (c: Buffer) => {
              if (totalErrBytes < 65536) {
                errChunks.push(c);
                totalErrBytes += c.byteLength;
              }
            });
            proxyRes.on('end', () => {
              if (responseFinalized) return;
              responseFinalized = true;
              const rawText = Buffer.concat(errChunks).toString('utf8').trim();
              writeSseErrorAndEnd(hostRes, sanitizableProto, {
                type: 'api_error',
                code: String(statusCode),
                message: rawText || `Upstream returned HTTP ${statusCode}`,
              });
            });
            proxyRes.on('error', (err) => {
              if (responseFinalized) return;
              responseFinalized = true;
              writeSseErrorAndEnd(hostRes, sanitizableProto, {
                type: 'api_error',
                code: 'upstream_error',
                message: err.message,
              });
            });
            return;
          }

          const capture = createResponseCapture({
            protocol: ir.protocol,
            statusCode,
            contentType: resContentType,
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
            responseFinalized = true;
            if (!hostRes.writableEnded) {
              hostRes.end();
            }
          });
          proxyRes.on('error', () => {
            capture.onEnd();
            responseFinalized = true;
            if (!hostRes.writableEnded) {
              hostRes.end();
            }
          });
        },
      );

      proxyReq.on('error', (err) => {
        clearSilenceTimer();
        if (responseFinalized) return;
        responseFinalized = true;
        if (sseStreamOpened && sanitizableProto) {
          writeSseErrorAndEnd(hostRes, sanitizableProto, {
            type: 'api_error',
            code: 'upstream_error',
            message: `Upstream request failed: ${err.message}`,
          });
          return;
        }
        sendGatewayError(hostRes, 502, `Upstream request failed: ${err.message}`);
      });

      // Use hostRes 'close' (not req 'close', which fires on body completion in Node 20/22)
      hostRes.on('close', () => {
        clearSilenceTimer();
        if (!hostRes.writableEnded) {
          responseFinalized = true;
          if (activeDecompressor) {
            activeDecompressor.destroy();
            activeDecompressor = null;
          }
          proxyReq.destroy();
        }
      });

      if (outboundBytes.byteLength > 0) {
        proxyReq.write(outboundBytes);
      }
      proxyReq.end();

      // Start pre-header keepalive silence timer for slow-thinking streaming requests
      if (sanitizableProto && ir.stream && sseConfig.keepaliveHeartbeatMs > 0) {
        resetSilenceTimer();
      }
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
      for (const t of activeTimers) clearTimeout(t);
      activeTimers.clear();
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
