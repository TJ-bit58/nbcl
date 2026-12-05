// PROTOTYPE - THROWAWAY (Ticket 11 Smoke Test: Thin Gateway)
// Purpose: Verify 127.0.0.1:0 ephemeral proxy, Reasoning State Store backfill,
//          SSE Sanitizer (index renumbering, tool-block lossless repair, truncated JSON rejection),
//          and Node v20 zstd capability check on Windows.

import http from 'node:http';
import zlib from 'node:zlib';

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name} — ${detail}`);
};

// 1. Check Node zstd support
const hasNativeZstd = typeof zlib.zstdDecompress === 'function';
record(
  'Node zlib.zstdDecompress check',
  true,
  `node=${process.version}, nativeZstd=${hasNativeZstd} (if false, spec MUST use pure-JS fzstd on Node < 22.15)`
);

// 2. Mock Fault Upstream
const upstream = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    // Verify x-nbcl-* headers were stripped before reaching upstream
    const leakedNbclHeaders = Object.keys(req.headers).filter((h) => h.startsWith('x-nbcl-'));
    if (leakedNbclHeaders.length > 0) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `leaked headers: ${leakedNbclHeaders.join(',')}` }));
      return;
    }

    if (req.url === '/turn1-sse-repair') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frames = [
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1' } })}\n\n`,
        // Thinking block at index 0
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me inspect file.' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_abc123' } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
        // Sparse index jump (0 -> 5) + trailing comma + stringified int "10"
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 5, content_block: { type: 'tool_use', id: 'toolu_01', name: 'read_file', input: {} } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 5, delta: { type: 'input_json_delta', partial_json: '{"path":"src/a.ts","limit":"10",}' } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 5 })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ];
      for (const f of frames) res.write(f);
      res.end();
      return;
    }

    if (req.url === '/turn2-backfill-check') {
      const assistantMsg = (body.messages || []).find((m) => m.role === 'assistant');
      const hasThinking =
        assistantMsg &&
        Array.isArray(assistantMsg.content) &&
        assistantMsg.content.some((b) => b.type === 'thinking' && b.signature === 'sig_abc123');
      if (!hasThinking) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing thinking block for tool_use turn' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, backfilled: true }));
      return;
    }

    if (req.url === '/truncated-tool-sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_bad', name: 'edit_file', input: {} } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"src/a.ts' } })}\n\n`);
      // Abrupt close without content_block_stop or message_stop
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });
});

// 3. Minimal Thin Gateway Prototype (Pure-memory Reasoning State Store + SSE Sanitizer)
const reasoningStore = new Map(); // tool_use_id -> { type: 'thinking', thinking, signature }

function createGateway(upstreamPort) {
  return http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = raw ? JSON.parse(raw) : {};

      // Request Normalizer: backfill missing thinking block by tool_use_id
      if (Array.isArray(body.messages)) {
        for (const msg of body.messages) {
          if (msg.role === 'assistant' && Array.isArray(msg.content)) {
            const hasThinking = msg.content.some((b) => b.type === 'thinking');
            if (!hasThinking) {
              const toolBlock = msg.content.find((b) => b.type === 'tool_use' && reasoningStore.has(b.id));
              if (toolBlock) {
                msg.content.unshift(reasoningStore.get(toolBlock.id));
              }
            }
          }
        }
      }

      // Strip x-nbcl-* headers on egress
      const outHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!k.toLowerCase().startsWith('x-nbcl-') && k.toLowerCase() !== 'host' && k.toLowerCase() !== 'content-length') {
          outHeaders[k] = v;
        }
      }
      const outPayload = JSON.stringify(body);
      outHeaders['content-length'] = Buffer.byteLength(outPayload);

      const proxyReq = http.request(
        { hostname: '127.0.0.1', port: upstreamPort, path: req.url, method: req.method, headers: outHeaders },
        (proxyRes) => {
          const ct = proxyRes.headers['content-type'] || '';
          if (!ct.includes('text/event-stream')) {
            res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
            proxyRes.pipe(res);
            return;
          }

          // SSE Sanitizer
          res.writeHead(proxyRes.statusCode || 200, { 'content-type': 'text/event-stream' });
          let buf = '';
          let nextIndex = 0;
          const indexMap = new Map();
          let activeThinking = null;
          let activeTool = null;
          let sawMessageStop = false;

          const emitFrame = (event, dataObj) => {
            res.write(`event: ${event}\ndata: ${JSON.stringify(dataObj)}\n\n`);
          };

          const processEvent = (event, dataStr) => {
            const data = JSON.parse(dataStr);
            if (typeof data.index === 'number') {
              if (!indexMap.has(data.index)) indexMap.set(data.index, nextIndex++);
              data.index = indexMap.get(data.index);
            }

            if (data.type === 'content_block_start') {
              if (data.content_block?.type === 'thinking') {
                activeThinking = { type: 'thinking', thinking: '', signature: '' };
                emitFrame(event, data); // zero-buffer passthrough
              } else if (data.content_block?.type === 'tool_use') {
                activeTool = { startEvent: event, startData: data, chunks: '' }; // buffer single tool block
              } else {
                emitFrame(event, data);
              }
              return;
            }

            if (data.type === 'content_block_delta') {
              if (data.delta?.type === 'thinking_delta' && activeThinking) {
                activeThinking.thinking += data.delta.thinking;
                emitFrame(event, data); // zero-buffer passthrough
                return;
              }
              if (data.delta?.type === 'signature_delta' && activeThinking) {
                activeThinking.signature += data.delta.signature;
                emitFrame(event, data);
                return;
              }
              if (data.delta?.type === 'input_json_delta' && activeTool) {
                activeTool.chunks += data.delta.partial_json;
                return;
              }
              emitFrame(event, data);
              return;
            }

            if (data.type === 'content_block_stop') {
              if (activeTool && data.index === activeTool.startData.index) {
                // Lossless repair: remove trailing comma + coerce "10" -> 10 for known integer schema field
                const cleaned = activeTool.chunks.replace(/,\s*([}\]])/g, '$1');
                const parsed = JSON.parse(cleaned);
                if (typeof parsed.limit === 'string' && /^\d+$/.test(parsed.limit)) {
                  parsed.limit = Number(parsed.limit);
                }
                if (activeThinking) {
                  reasoningStore.set(activeTool.startData.content_block.id, { ...activeThinking });
                }
                emitFrame(activeTool.startEvent, activeTool.startData);
                emitFrame('content_block_delta', {
                  type: 'content_block_delta',
                  index: activeTool.startData.index,
                  delta: { type: 'input_json_delta', partial_json: JSON.stringify(parsed) },
                });
                emitFrame(event, data);
                activeTool = null;
                return;
              }
              emitFrame(event, data);
              return;
            }

            if (data.type === 'message_stop') sawMessageStop = true;
            emitFrame(event, data);
          };

          proxyRes.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            const parts = buf.split('\n\n');
            buf = parts.pop() || '';
            for (const part of parts) {
              const lines = part.split('\n');
              const ev = (lines.find((l) => l.startsWith('event:')) || '').slice(6).trim();
              const da = (lines.find((l) => l.startsWith('data:')) || '').slice(5).trim();
              if (ev && da) processEvent(ev, da);
            }
          });

          proxyRes.on('end', () => {
            // Abrupt disconnect or unclosed truncated tool block -> emit standard SSE error (never guess-fill!)
            if (activeTool || !sawMessageStop) {
              emitFrame('error', {
                type: 'error',
                error: { type: 'api_error', message: 'Upstream stream truncated before completion' },
              });
            }
            res.end();
          });
        }
      );
      proxyReq.end(outPayload);
    });
  });
}

function postJson(port, path, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...extraHeaders },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, data }));
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

upstream.listen(0, '127.0.0.1', async () => {
  const upstreamPort = upstream.address().port;
  const gateway = createGateway(upstreamPort);
  gateway.listen(0, '127.0.0.1', async () => {
    const gwPort = gateway.address().port;
    try {
      // Test 1: SSE repair + index renumbering + header stripping + reasoning capture
      const t1 = await postJson(gwPort, '/turn1-sse-repair', { model: 'deepseek-v4-pro' }, { 'x-nbcl-trace': 'smoke-1' });
      const hasIndex1 = t1.data.includes('"index":1') && !t1.data.includes('"index":5');
      const hasRepairedJson = t1.data.includes('{\\"path\\":\\"src/a.ts\\",\\"limit\\":10}');
      record(
        'Gateway Turn 1 (SSE renumber + lossless tool JSON repair + x-nbcl-* strip)',
        t1.status === 200 && hasIndex1 && hasRepairedJson && reasoningStore.has('toolu_01'),
        `status=${t1.status}, renumbered=${hasIndex1}, repaired=${hasRepairedJson}, storedReasoning=${reasoningStore.has('toolu_01')}`
      );

      // Test 2: Turn 2 reasoning backfill
      const t2 = await postJson(gwPort, '/turn2-backfill-check', {
        model: 'deepseek-v4-pro',
        messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_01', name: 'read_file', input: {} }] }],
      });
      record(
        'Gateway Turn 2 (Pure-memory Reasoning State Store backfill)',
        t2.status === 200 && t2.data.includes('"backfilled":true'),
        `status=${t2.status}, body=${t2.data}`
      );

      // Test 3: Truncated tool JSON -> standard SSE error (no guess-fill)
      const t3 = await postJson(gwPort, '/truncated-tool-sse', { model: 'deepseek-v4-pro' });
      const hasSseError = t3.data.includes('event: error') && !t3.data.includes('toolu_bad');
      record(
        'Gateway Truncated Tool SSE (Refuse guess-fill -> emit SSE error)',
        t3.status === 200 && hasSseError,
        `status=${t3.status}, convertedToSseError=${hasSseError}`
      );
    } finally {
      gateway.close();
      upstream.close();
    }
  });
});
