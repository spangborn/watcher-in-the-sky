import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'circling-history-'));
const dbPath = path.join(tmpDir, 'circling_history.db');
const mediaDir = path.join(tmpDir, 'media');

describe('circlingHistory', () => {
    let insertCirclingEvent: typeof import('./circlingHistory').insertCirclingEvent;
    let listRecentCircling: typeof import('./circlingHistory').listRecentCircling;
    let resolveCirclingMediaPath: typeof import('./circlingHistory').resolveCirclingMediaPath;

    beforeAll(async () => {
        process.env.CIRCLING_HISTORY_DB = dbPath;
        process.env.CIRCLING_MEDIA_DIR = mediaDir;
        fs.mkdirSync(mediaDir, { recursive: true });
        vi.resetModules();
        const mod = await import('./circlingHistory');
        insertCirclingEvent = mod.insertCirclingEvent;
        listRecentCircling = mod.listRecentCircling;
        resolveCirclingMediaPath = mod.resolveCirclingMediaPath;
    });

    afterAll(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('inserts an event with screenshot and lists it newest-first', async () => {
        const screenshot = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
        const id = await insertCirclingEvent({
            detectedAt: 1_700_000_000_000,
            hex: 'a1b2c3',
            registration: 'N12345',
            flight: 'TEST1',
            aircraftType: 'C172',
            message: 'N12345 is circling over Testville',
            viewUrl: 'https://example.test/?icao=a1b2c3',
            lat: 40.7,
            lon: -111.9,
            screenshot,
            posted: true,
        });
        expect(id).toBeGreaterThan(0);

        await insertCirclingEvent({
            detectedAt: 1_700_000_100_000,
            hex: 'd4e5f6',
            registration: 'N99999',
            message: 'Newer event',
            viewUrl: 'https://example.test/?icao=d4e5f6',
        });

        const rows = await listRecentCircling(10);
        expect(rows.length).toBeGreaterThanOrEqual(2);
        expect(rows[0].hex).toBe('d4e5f6');
        expect(rows[1].hex).toBe('a1b2c3');
        expect(rows[1].registration).toBe('N12345');
        expect(rows[1].screenshot_path).toBeTruthy();

        const media = resolveCirclingMediaPath(rows[1].screenshot_path!);
        expect(media).toBeTruthy();
        expect(fs.existsSync(media!)).toBe(true);
    });

    it('rejects path traversal for media', () => {
        expect(resolveCirclingMediaPath('../etc/passwd')).toBeNull();
        expect(resolveCirclingMediaPath('a/b.jpg')).toBeNull();
    });
});
