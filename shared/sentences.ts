/**
 * Turns a stream of text chunks into whole sentences, so speech can start
 * after the first sentence instead of waiting for the full reply.
 */
export async function* toSentences(chunks: AsyncIterable<string>, minLength = 25): AsyncIterable<string> {
  let buf = '';
  for await (const chunk of chunks) {
    buf += chunk;
    let cut: number;
    while ((cut = findBoundary(buf, minLength)) > 0) {
      const s = clean(buf.slice(0, cut));
      buf = buf.slice(cut);
      if (s) yield s;
    }
  }
  const rest = clean(buf);
  if (rest) yield rest;
}

/** Index just after a sentence end (. ! ? followed by space/newline), skipping very short fragments like "St." */
function findBoundary(s: string, minLength: number): number {
  const re = /[.!?…]["')\]]?(\s+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const end = m.index + m[0].length;
    const before = s.slice(0, m.index + 1);
    if (before.trim().length < minLength) continue;
    if (/\b(St|Mr|Mrs|Dr|ca|approx|e\.g|i\.e)\.$/i.test(before.trim())) continue;
    return end;
  }
  // Also cut at a paragraph break.
  const nl = s.indexOf('\n\n');
  return nl > minLength ? nl + 2 : -1;
}

function clean(s: string): string {
  return s.replace(/[*_#`]/g, '').replace(/\s+/g, ' ').trim();
}
