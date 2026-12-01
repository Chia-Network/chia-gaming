import { appendDiagnosticEntry } from '../lib/session/historyLimits';

type Listener = (line: string, requestCheckpoint: boolean) => void;
let buffer: { line: string; requestCheckpoint: boolean }[] = [];
const listeners: Set<Listener> = new Set();

function timestamp(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function log(line: string, { requestCheckpoint = true } = {}) {
  const stamped = `[${timestamp()}] ${line}`;
  buffer = appendDiagnosticEntry(buffer, { line: stamped, requestCheckpoint });
  listeners.forEach((fn) => fn(stamped, requestCheckpoint));
}

export function subscribeLog(fn: Listener): () => void {
  buffer.forEach(({ line, requestCheckpoint }) => fn(line, requestCheckpoint));
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function recentLogText(): string {
  return buffer
    .slice(-20)
    .map(({ line }) => line)
    .join('\n')
    .slice(-8000);
}

/** Log a single error-context note. */
export function diagNote(message: string): void {
  console.warn(`[error] ${message}`);
}

function isException(value: unknown): value is Error {
  return value instanceof Error || value instanceof DOMException;
}

/**
 * Log an error with a full stack trace. Uses console.error so tests can spy on
 * and suppress expected error-path output. Non-Error throws are wrapped so the
 * catch site is recorded rather than just an opaque message.
 */
export function diagStack(context: string, e: unknown, { inApp = false } = {}): void {
  let name = 'Error';
  let message: string;
  let stack: string;
  if (isException(e)) {
    name = e.name;
    message = e.message || '(empty message)';
    stack = e.stack ?? '(no stack)';
  } else {
    try {
      message = typeof e === 'string' ? e : JSON.stringify(e);
    } catch {
      message = String(e);
    }
    stack = new Error('(non-Error thrown; stack captured at catch site)').stack ?? '(no stack)';
  }
  const causeStack = isException(e) && isException(e.cause) ? e.cause.stack : undefined;
  const cause = causeStack ? `\nCaused by: ${causeStack}` : '';
  const report = `[error] ${context}: ${name}: ${message}\n${stack}${cause}`;
  console.error(report);
  if (inApp) log(report, { requestCheckpoint: false });
}
