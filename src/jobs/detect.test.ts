import { describe, it, expect } from 'vitest';
import {
    calculateCurviness,
    getCirclingSegment,
    getRecentCentroidSegment,
    RECENT_CENTROID_MS,
} from './detect';

describe('calculateCurviness', () => {
    it('returns 0 for empty segment', () => {
        expect(calculateCurviness([])).toBe(0);
    });

    it('returns 0 for single point', () => {
        expect(calculateCurviness([{ lat: 34, lon: -118 }])).toBe(0);
    });

    it('returns 0 for two points (no curvature)', () => {
        expect(
            calculateCurviness([
                { lat: 34, lon: -118 },
                { lat: 34.01, lon: -118 },
            ]),
        ).toBe(0);
    });

    it('returns 0 for collinear points', () => {
        const segment = [
            { lat: 34, lon: -118 },
            { lat: 34.01, lon: -118 },
            { lat: 34.02, lon: -118 },
        ];
        expect(calculateCurviness(segment)).toBe(0);
    });

    it('returns positive curviness for turning path', () => {
        // Three points: north then east -> right turn ~90°
        const segment = [
            { lat: 34, lon: -118 },
            { lat: 34.01, lon: -118 },
            { lat: 34.01, lon: -117.99 },
        ];
        const c = calculateCurviness(segment);
        expect(c).toBeGreaterThan(0);
        expect(c).toBeLessThanOrEqual(180);
    });

    it('returns high curviness for path that wraps (circling)', () => {
        // Approximate square: multiple segments with turning -> high cumulative heading change
        const segment = [
            { lat: 34, lon: -118 },
            { lat: 34.01, lon: -118 },
            { lat: 34.01, lon: -117.99 },
            { lat: 34, lon: -117.99 },
            { lat: 34, lon: -118 },
        ];
        const c = calculateCurviness(segment);
        expect(c).toBeGreaterThan(200);
        expect(c).toBeLessThanOrEqual(400);
    });
});

function withAlt(
    coords: { lat: number; lon: number; timestamp: number; r: string }[],
    alt: number,
): { lat: number; lon: number; timestamp: number; r: string; alt_baro: number | null }[] {
    return coords.map((c) => ({ ...c, alt_baro: alt }));
}

describe('getCirclingSegment', () => {
    const timeWindow = 60000; // 1 min

    it('returns null for fewer than 2 coords', () => {
        expect(getCirclingSegment([], timeWindow)).toBeNull();
        expect(
            getCirclingSegment(withAlt([{ lat: 34, lon: -118, timestamp: 0, r: 'N1' }], 1000), timeWindow),
        ).toBeNull();
    });

    it('returns null when all points are on ground', () => {
        const coords = withAlt(
            [
                { lat: 34, lon: -118, timestamp: 0, r: 'N1' },
                { lat: 34.01, lon: -118, timestamp: 30000, r: 'N1' },
            ],
            0,
        );
        expect(getCirclingSegment(coords, timeWindow)).toBeNull();
    });

    it('returns null for straight line (no window meets circling threshold)', () => {
        const coords = withAlt(
            [
                { lat: 34, lon: -118, timestamp: 0, r: 'N1' },
                { lat: 34.01, lon: -118, timestamp: 30000, r: 'N1' },
                { lat: 34.02, lon: -118, timestamp: 60000, r: 'N1' },
            ],
            1000,
        );
        const result = getCirclingSegment(coords, timeWindow);
        expect(result).toBeNull();
    });

    it('returns most-curvy segment when path has enough curvature (airborne)', () => {
        const base = Date.now() - 660000;
        const n = 60;
        const pts: { lat: number; lon: number; timestamp: number; r: string }[] = [];
        const r = 0.005;
        for (let i = 0; i <= n; i++) {
            const t = (i / n) * 2 * Math.PI * 4;
            pts.push({
                lat: 34 + r * Math.cos(t),
                lon: -118 + r * Math.sin(t),
                timestamp: base + i * 10000,
                r: 'N1',
            });
        }
        const coords = withAlt(pts, 1000);
        const result = getCirclingSegment(coords, 660000);
        expect(result).not.toBeNull();
        expect(result!.segment.length).toBeGreaterThanOrEqual(2);
        expect(result!.curviness).toBeGreaterThanOrEqual(1440);
    });
});

describe('getRecentCentroidSegment', () => {
    it('keeps only airborne points from the last 5 minutes', () => {
        const now = 1_000_000;
        const coords = withAlt(
            [
                { lat: 40.73, lon: -111.645, timestamp: now - 20 * 60 * 1000, r: 'N1' },
                { lat: 40.72, lon: -111.64, timestamp: now - 10 * 60 * 1000, r: 'N1' },
                { lat: 40.57, lon: -111.8, timestamp: now - 3 * 60 * 1000, r: 'N1' },
                { lat: 40.571, lon: -111.801, timestamp: now - 30 * 1000, r: 'N1' },
            ],
            5000,
        );
        const recent = getRecentCentroidSegment(coords, now, RECENT_CENTROID_MS);
        expect(recent).toHaveLength(2);
        expect(recent[0].lat).toBeCloseTo(40.57);
        expect(recent[1].lat).toBeCloseTo(40.571);
    });

    it('excludes ground points inside the window', () => {
        const now = 1_000_000;
        const coords = [
            { lat: 40.57, lon: -111.8, timestamp: now - 60_000, r: 'N1', alt_baro: 0 },
            { lat: 40.571, lon: -111.801, timestamp: now - 30_000, r: 'N1', alt_baro: 5000 },
        ];
        const recent = getRecentCentroidSegment(coords, now);
        expect(recent).toHaveLength(1);
        expect(recent[0].lat).toBeCloseTo(40.571);
    });

    it('ignores a far stale orbit outside the 5-minute window (a0de7f-style)', () => {
        const now = Date.now();
        const coords: {
            lat: number;
            lon: number;
            timestamp: number;
            r: string;
            alt_baro: number | null;
        }[] = [];
        // Stale Lambs Canyon orbit 20+ minutes ago
        for (let i = 0; i < 40; i++) {
            const t = (i / 10) * 2 * Math.PI;
            coords.push({
                lat: 40.7301 + 0.01 * Math.cos(t),
                lon: -111.6454 + 0.01 * Math.sin(t),
                timestamp: now - 25 * 60 * 1000 + i * 5000,
                r: 'N1',
                alt_baro: 6000,
            });
        }
        // Live southern orbit in the last few minutes
        for (let i = 0; i < 30; i++) {
            const t = (i / 12) * 2 * Math.PI;
            coords.push({
                lat: 40.57 + 0.015 * Math.cos(t),
                lon: -111.8 + 0.015 * Math.sin(t),
                timestamp: now - 4 * 60 * 1000 + i * 5000,
                r: 'N1',
                alt_baro: 5975,
            });
        }
        const recent = getRecentCentroidSegment(coords, now);
        const meanLat = recent.reduce((s, p) => s + p.lat, 0) / recent.length;
        const meanLon = recent.reduce((s, p) => s + p.lon, 0) / recent.length;
        expect(Math.hypot(meanLat - 40.57, meanLon - -111.8)).toBeLessThan(0.03);
        expect(Math.hypot(meanLat - 40.7301, meanLon - -111.6454)).toBeGreaterThan(0.1);
    });
});

describe('getCirclingSegment anchoring', () => {
    it('prefers a recent nearby orbit over an older far one', () => {
        const base = Date.now() - 30 * 60 * 1000;
        const pts: { lat: number; lon: number; timestamp: number; r: string }[] = [];
        // Old far orbit (enough turn to qualify on its own)
        for (let i = 0; i <= 50; i++) {
            const t = (i / 50) * 2 * Math.PI * 5;
            pts.push({
                lat: 40.73 + 0.008 * Math.cos(t),
                lon: -111.645 + 0.008 * Math.sin(t),
                timestamp: base + i * 10000,
                r: 'N1',
            });
        }
        // Transit then recent nearby orbit
        const liveBase = base + 20 * 60 * 1000;
        for (let i = 0; i <= 50; i++) {
            const t = (i / 50) * 2 * Math.PI * 5;
            pts.push({
                lat: 40.57 + 0.008 * Math.cos(t),
                lon: -111.8 + 0.008 * Math.sin(t),
                timestamp: liveBase + i * 10000,
                r: 'N1',
            });
        }
        const live = pts[pts.length - 1];
        const result = getCirclingSegment(withAlt(pts, 5000), 40 * 60 * 1000, {
            lat: live.lat,
            lon: live.lon,
        });
        expect(result).not.toBeNull();
        const meanLat = result!.segment.reduce((s, p) => s + p.lat, 0) / result!.segment.length;
        const meanLon = result!.segment.reduce((s, p) => s + p.lon, 0) / result!.segment.length;
        expect(Math.hypot(meanLat - 40.57, meanLon - -111.8)).toBeLessThan(0.05);
    });
});
