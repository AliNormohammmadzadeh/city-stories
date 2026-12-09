/** True when this browser lacked features MapLibre's workers also need (see public/worker-polyfills.js). */
export const needsWorkerPolyfills = typeof (Object as unknown as { hasOwn?: unknown }).hasOwn !== 'function' || typeof (globalThis as { structuredClone?: unknown }).structuredClone !== 'function';

/**
 * Small polyfills for older Android WebViews (Android 8–11 phones that never
 * updated "Android System WebView"). Modern browsers skip all of this.
 */
const AS = AbortSignal as unknown as {
  any?: (signals: AbortSignal[]) => AbortSignal;
  timeout?: (ms: number) => AbortSignal;
};

if (!AS.timeout) {
  AS.timeout = (ms: number) => {
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms);
    return c.signal;
  };
}

if (!AS.any) {
  AS.any = (signals: AbortSignal[]) => {
    const c = new AbortController();
    for (const s of signals) {
      if (s.aborted) {
        c.abort(s.reason);
        break;
      }
      s.addEventListener('abort', () => c.abort(s.reason), { once: true });
    }
    return c.signal;
  };
}

// structuredClone arrived in Chrome 98. Our data is plain JSON, so a JSON copy is enough.
const g = globalThis as unknown as { structuredClone?: <T>(v: T) => T };
if (!g.structuredClone) g.structuredClone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

// Used by MapLibre; Object.hasOwn is Chrome 93, Array.at 92, findLast 97.
const O = Object as unknown as { hasOwn?: (o: object, k: PropertyKey) => boolean };
if (!O.hasOwn) O.hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const AP = Array.prototype as unknown as Record<string, unknown>;
if (!AP.at) {
  AP.at = function (this: unknown[], i: number) {
    const n = Math.trunc(i) || 0;
    return this[n < 0 ? this.length + n : n];
  };
}
if (!AP.findLast) {
  AP.findLast = function (this: unknown[], f: (v: unknown, i: number, a: unknown[]) => boolean) {
    for (let i = this.length - 1; i >= 0; i--) if (f(this[i], i, this)) return this[i];
    return undefined;
  };
}
if (!AP.findLastIndex) {
  AP.findLastIndex = function (this: unknown[], f: (v: unknown, i: number, a: unknown[]) => boolean) {
    for (let i = this.length - 1; i >= 0; i--) if (f(this[i], i, this)) return i;
    return -1;
  };
}
const SP = String.prototype as unknown as Record<string, unknown>;
if (!SP.at) SP.at = function (this: string, i: number) { const n = Math.trunc(i) || 0; return this.charAt(n < 0 ? this.length + n : n) || undefined; };

// Element.replaceChildren is Chrome 86 (used by our UI and MapLibre).
for (const proto of [Element.prototype, Document.prototype, DocumentFragment.prototype] as unknown as Record<string, unknown>[]) {
  if (!proto.replaceChildren) {
    proto.replaceChildren = function (this: ParentNode & Node, ...nodes: (Node | string)[]) {
      while (this.lastChild) this.removeChild(this.lastChild);
      this.append(...nodes);
    };
  }
}

