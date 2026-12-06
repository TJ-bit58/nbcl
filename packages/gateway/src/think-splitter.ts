export interface ThinkSegment {
  kind: 'thinking' | 'text';
  text: string;
}

const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';

function trailingPrefixLength(str: string, tag: string): number {
  const maxCheck = Math.min(str.length, tag.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (str.endsWith(tag.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Streaming `<think>...</think>` splitter with zero full-block buffering.
 * Only holds up to `tag.length - 1` trailing characters when they form a strict
 * prefix of the next expected tag boundary (`<think>` or `</think>`).
 */
export class ThinkTagSplitter {
  private inThinking = false;
  private pending = '';

  push(chunk: string): ThinkSegment[] {
    if (!chunk) return [];
    this.pending += chunk;
    const out: ThinkSegment[] = [];

    while (this.pending.length > 0) {
      const target = this.inThinking ? CLOSE_TAG : OPEN_TAG;
      const idx = this.pending.indexOf(target);
      if (idx !== -1) {
        if (idx > 0) {
          out.push({
            kind: this.inThinking ? 'thinking' : 'text',
            text: this.pending.slice(0, idx),
          });
        }
        this.pending = this.pending.slice(idx + target.length);
        this.inThinking = !this.inThinking;
        continue;
      }

      const holdLen = trailingPrefixLength(this.pending, target);
      const emitLen = this.pending.length - holdLen;
      if (emitLen > 0) {
        out.push({
          kind: this.inThinking ? 'thinking' : 'text',
          text: this.pending.slice(0, emitLen),
        });
        this.pending = this.pending.slice(emitLen);
      }
      break;
    }

    return out;
  }

  flush(): ThinkSegment[] {
    if (!this.pending) return [];
    const text = this.pending;
    this.pending = '';
    return [{ kind: this.inThinking ? 'thinking' : 'text', text }];
  }

  get insideThinking(): boolean {
    return this.inThinking;
  }
}
