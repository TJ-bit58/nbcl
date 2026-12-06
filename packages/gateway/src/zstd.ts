import zlib from 'node:zlib';
import { decompress as fzstdDecompress } from 'fzstd';

export type ZstdCodec = 'native' | 'fzstd';

export interface NativeZstdModule {
  zstdDecompressSync?: (buf: Uint8Array) => Buffer;
}

/**
 * Runtime capability detection for Zstandard decompression:
 * - Node >= 22.15 exposes native `zlib.zstdDecompressSync`
 * - Node < 22.15 (e.g. Windows Node 20.19.5) falls back to pure-JS `fzstd` (zero node-gyp)
 */
export function detectZstdCodec(zlibModule: NativeZstdModule = zlib as unknown as NativeZstdModule): ZstdCodec {
  return typeof zlibModule.zstdDecompressSync === 'function' ? 'native' : 'fzstd';
}

export function decompressZstd(
  input: Uint8Array,
  zlibModule: NativeZstdModule = zlib as unknown as NativeZstdModule,
): { buffer: Buffer; codec: ZstdCodec } {
  if (typeof zlibModule.zstdDecompressSync === 'function') {
    const out = zlibModule.zstdDecompressSync(input);
    return { buffer: Buffer.isBuffer(out) ? out : Buffer.from(out), codec: 'native' };
  }
  const decoded = fzstdDecompress(input);
  return { buffer: Buffer.from(decoded.buffer, decoded.byteOffset, decoded.byteLength), codec: 'fzstd' };
}

/**
 * Decompresses Codex CLI `Content-Encoding: zstd` request bodies using runtime capability detection.
 * Non-zstd encodings are left untouched for lossless passthrough.
 */
export function decompressZstdRequestBody(
  raw: Buffer,
  contentEncoding: string | undefined,
  zlibModule: NativeZstdModule = zlib as unknown as NativeZstdModule,
): { body: Buffer; decompressed: boolean; codec?: ZstdCodec } {
  if (!contentEncoding || raw.byteLength === 0) {
    return { body: raw, decompressed: false };
  }
  const tokens = contentEncoding
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((t) => t.length > 0 && t !== 'identity');

  if (tokens.length === 1 && (tokens[0] === 'zstd' || tokens[0] === 'x-zstd')) {
    const res = decompressZstd(raw, zlibModule);
    return { body: res.buffer, decompressed: true, codec: res.codec };
  }
  return { body: raw, decompressed: false };
}
