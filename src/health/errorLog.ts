/** In-memory ring buffer of recent errors/warnings for the web UI. */

export type ErrorLevel = 'error' | 'warn';

export interface ErrorEntry {
    id: number;
    at: number;
    level: ErrorLevel;
    message: string;
}

const MAX_ENTRIES = 100;

let nextId = 1;
const entries: ErrorEntry[] = [];

export function recordError(message: string, level: ErrorLevel = 'error'): void {
    const text = String(message ?? '').trim();
    if (!text) return;
    entries.push({
        id: nextId++,
        at: Date.now(),
        level,
        message: text.length > 2000 ? `${text.slice(0, 2000)}…` : text,
    });
    if (entries.length > MAX_ENTRIES) {
        entries.splice(0, entries.length - MAX_ENTRIES);
    }
}

/** Newest first. */
export function listRecentErrors(limit = 50): ErrorEntry[] {
    const capped = Math.max(1, Math.min(limit, MAX_ENTRIES));
    return entries.slice(-capped).reverse();
}

/** Test helper: clear the buffer. */
export function clearErrorLog(): void {
    entries.length = 0;
}
