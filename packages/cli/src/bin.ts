#!/usr/bin/env node
import { writeSync } from 'node:fs';
import { run } from './main.js';

const fd = { stdout: 1, stderr: 2 } as const;
const code = await run(process.argv.slice(2), process.env, process.cwd(), {
  isTTY: !!process.stdout.isTTY,
  write(stream, text) {
    // Synchronous write: output is complete before the process exits.
    const buf = Buffer.from(text, 'utf8');
    let off = 0;
    while (off < buf.length) {
      try {
        off += writeSync(fd[stream], buf, off);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EAGAIN') throw e;
      }
    }
  },
});
process.exitCode = code;
