import { describe, it, expect, beforeEach } from 'vitest';
import { clearErrorLog, listRecentErrors, recordError } from './errorLog';

describe('errorLog', () => {
    beforeEach(() => {
        clearErrorLog();
    });

    it('records errors newest-first', () => {
        recordError('first', 'error');
        recordError('second', 'warn');
        const rows = listRecentErrors(10);
        expect(rows).toHaveLength(2);
        expect(rows[0].message).toBe('second');
        expect(rows[0].level).toBe('warn');
        expect(rows[1].message).toBe('first');
        expect(rows[1].level).toBe('error');
        expect(rows[0].id).toBeGreaterThan(rows[1].id);
    });

    it('ignores empty messages', () => {
        recordError('   ');
        expect(listRecentErrors()).toHaveLength(0);
    });

    it('caps listRecentErrors', () => {
        for (let i = 0; i < 5; i++) recordError(`e${i}`);
        expect(listRecentErrors(2)).toHaveLength(2);
        expect(listRecentErrors(2)[0].message).toBe('e4');
    });
});
