import { parseArgs } from 'node:util';
import type { HostId } from '@nbcl/adapters';
import { ConfigError, DEFAULT_HOST, EXIT_OK, loadProfiles } from '@nbcl/core';
import { createThinGateway, detectZstdCodec, resolveGatewayUpstream } from '@nbcl/gateway';
import { heading, toAscii } from './format.js';

export const DEFAULT_GATEWAY_PORT = 15722;

export const GATEWAY_HELP = `Usage: nbcl gateway start [--port <port>] [--host claude|codex]

Manage the local NBCL Thin Gateway (same-protocol lossless passthrough,
Request Normalizer, and pure-memory LRU Reasoning State Store).

Subcommands:
  start       Start a local thin gateway bound to 127.0.0.1

Run "nbcl gateway start --help" for options.
`;

export const GATEWAY_START_HELP = `Usage: nbcl gateway start [--port <port>] [--host claude|codex]

Start a local NBCL Thin Gateway bound to 127.0.0.1.
Bypasses Windows system proxy via direct node:http / node:https forwarding,
never stores secrets on disk, and destroys in-memory reasoning state on exit.

Options:
  --port <port>           Loopback bind port on 127.0.0.1 (0 for random free port; default: 15722)
  --host <claude|codex>   Target host for upstream detection & capability resolution (default: claude)
  -h, --help              Show this help
`;

export interface GatewayContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  color: boolean;
  writeStdout: (text: string) => void;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_GATEWAY_PORT;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ConfigError(`Invalid --port "${raw}". Expected an integer between 0 and 65535.`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0 || n > 65535) {
    throw new ConfigError(`Invalid --port "${raw}". Expected an integer between 0 and 65535.`);
  }
  return n;
}

function parseStartArgs(argv: string[]): {
  port: number;
  host?: string;
  help: boolean;
} {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        port: { type: 'string' },
        host: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (positionals.length > 0) {
      throw new ConfigError(`Unexpected argument: ${positionals[0]}`);
    }
    return {
      port: parsePort(values.port),
      host: values.host,
      help: values.help === true,
    };
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(`${(e as Error).message}\nRun "nbcl gateway start --help" for usage.`);
  }
}

function isSelfLoop(upstreamUrl: string, boundPort: number): boolean {
  try {
    const u = new URL(upstreamUrl);
    const host = u.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    return isLoopback && port === boundPort;
  } catch {
    return false;
  }
}

export async function runGateway(argv: string[], ctx: GatewayContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    ctx.writeStdout(GATEWAY_HELP);
    return EXIT_OK;
  }
  if (!sub) {
    throw new ConfigError(`Missing gateway subcommand.\n\n${GATEWAY_HELP}`);
  }
  if (sub !== 'start') {
    throw new ConfigError(`Unknown gateway subcommand "${sub}".\n\n${GATEWAY_HELP}`);
  }

  const args = parseStartArgs(rest);
  if (args.help) {
    ctx.writeStdout(GATEWAY_START_HELP);
    return EXIT_OK;
  }

  const profiles = loadProfiles({ repoDir: ctx.cwd, env: ctx.env });
  const rawHost = args.host ?? profiles.config.host ?? DEFAULT_HOST;
  if (rawHost !== 'claude' && rawHost !== 'codex') {
    throw new ConfigError(`Invalid --host "${rawHost}". Expected one of: claude, codex.`);
  }
  const host: HostId = rawHost;

  const target = await resolveGatewayUpstream({
    host,
    profiles,
    endpoint: profiles.config.endpoint,
    env: ctx.env,
  });

  if (args.port > 0 && isSelfLoop(target.upstreamUrl, args.port)) {
    throw new ConfigError(
      `Refusing to start gateway on port ${args.port} with upstream ${target.displayUpstreamUrl} (self-loop detected).`,
    );
  }

  const gateway = await createThinGateway({
    upstreamUrl: target.upstreamUrl,
    port: args.port,
    host,
    endpoint: target.endpoint,
    model: profiles.config.model ?? target.detectedModel,
    profiles,
    cwd: ctx.cwd,
    env: ctx.env,
  });

  if (isSelfLoop(target.upstreamUrl, gateway.port)) {
    await gateway.close();
    throw new ConfigError(
      `Refusing to forward gateway ${gateway.url} to itself (${target.displayUpstreamUrl}).`,
    );
  }

  const zstdCodec = detectZstdCodec();
  const lines = [
    heading('NBCL Thin Gateway', ctx.color),
    `Listening: ${gateway.url}`,
    `Host:      ${host}`,
    `Upstream:  ${toAscii(target.displayUpstreamUrl)} (${toAscii(target.source)})`,
    `Endpoint:  ${toAscii(target.endpoint)}`,
    `Zstd:      ${zstdCodec} (Node ${process.version})`,
    'Reasoning: pure-memory LRU (zero disk persistence; destroyed on exit)',
    'Press Ctrl+C to stop.',
  ];
  ctx.writeStdout(lines.join('\n') + '\n');

  await new Promise<void>((resolve) => {
    let stopping = false;
    const shutdown = (): void => {
      if (stopping) return;
      stopping = true;
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      void gateway.close().finally(() => resolve());
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

  return EXIT_OK;
}
