/** Deterministic offline token estimate: ~4 chars/token for ASCII, 1 token per CJK character. */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0x3400 && c <= 0x9fff) || (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af)) cjk++;
  }
  return cjk + Math.ceil((text.length - cjk) / 4);
}
