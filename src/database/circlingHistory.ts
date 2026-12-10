import * as fs from 'fs';
import * as path from 'path';
import sqlite3 from 'sqlite3';
import { CIRCLING_HISTORY_DB, CIRCLING_MEDIA_DIR } from '../constants';
import * as log from '../log';

const dir = path.dirname(CIRCLING_HISTORY_DB);
if (dir && dir !== '.') {
    fs.mkdirSync(dir, { recursive: true });
}
fs.mkdirSync(CIRCLING_MEDIA_DIR, { recursive: true });

const db = new sqlite3.Database(CIRCLING_HISTORY_DB);

db.serialize(() => {
    db.run(`
        CREATE TABLE IF NOT EXISTS circling_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            detected_at INTEGER NOT NULL,
            hex TEXT NOT NULL,
            registration TEXT,
            flight TEXT,
            aircraft_type TEXT,
            operator TEXT,
            is_military INTEGER NOT NULL DEFAULT 0,
            alt_baro REAL,
            gs REAL,
            squawk TEXT,
            lat REAL,
            lon REAL,
            locality TEXT,
            neighbourhood TEXT,
            location_label TEXT,
            landmark_name TEXT,
            landmark_miles REAL,
            curviness REAL,
            message TEXT NOT NULL,
            view_url TEXT NOT NULL,
            screenshot_path TEXT,
            photo_path TEXT,
            posted INTEGER NOT NULL DEFAULT 1
        );
    `);
    db.run(`CREATE INDEX IF NOT EXISTS idx_circling_detected_at ON circling_events(detected_at DESC);`);
});

export interface CirclingEventInput {
    detectedAt: number;
    hex: string;
    registration?: string | null;
    flight?: string | null;
    aircraftType?: string | null;
    operator?: string | null;
    isMilitary?: boolean;
    altBaro?: number | null;
    gs?: number | null;
    squawk?: string | null;
    lat?: number | null;
    lon?: number | null;
    locality?: string | null;
    neighbourhood?: string | null;
    locationLabel?: string | null;
    landmarkName?: string | null;
    landmarkMiles?: number | null;
    curviness?: number | null;
    message: string;
    viewUrl: string;
    screenshot?: Uint8Array | null;
    photo?: Uint8Array | null;
    photoMimeType?: string | null;
    posted?: boolean;
}

export interface CirclingEventRow {
    id: number;
    detected_at: number;
    hex: string;
    registration: string | null;
    flight: string | null;
    aircraft_type: string | null;
    operator: string | null;
    is_military: number;
    alt_baro: number | null;
    gs: number | null;
    squawk: string | null;
    lat: number | null;
    lon: number | null;
    locality: string | null;
    neighbourhood: string | null;
    location_label: string | null;
    landmark_name: string | null;
    landmark_miles: number | null;
    curviness: number | null;
    message: string;
    view_url: string;
    screenshot_path: string | null;
    photo_path: string | null;
    posted: number;
}

function extForMime(mime: string | null | undefined): string {
    if (mime === 'image/png') return 'png';
    if (mime === 'image/webp') return 'webp';
    return 'jpg';
}

function writeMedia(basename: string, data: Uint8Array, ext: string): string {
    const filename = `${basename}.${ext}`;
    const full = path.join(CIRCLING_MEDIA_DIR, filename);
    fs.writeFileSync(full, data);
    return filename;
}

/** Persist a circling detection for the web UI history. Returns the new row id. */
export function insertCirclingEvent(event: CirclingEventInput): Promise<number> {
    return new Promise((resolve, reject) => {
        let screenshotPath: string | null = null;
        let photoPath: string | null = null;
        const stem = `${event.hex}-${event.detectedAt}`;

        try {
            if (event.screenshot && event.screenshot.length > 0) {
                screenshotPath = writeMedia(`${stem}-map`, event.screenshot, 'jpg');
            }
            if (event.photo && event.photo.length > 0) {
                photoPath = writeMedia(`${stem}-photo`, event.photo, extForMime(event.photoMimeType));
            }
        } catch (err) {
            log.warn(`Failed to write circling media for ${event.hex}: ${err}`);
        }

        db.run(
            `INSERT INTO circling_events (
                detected_at, hex, registration, flight, aircraft_type, operator, is_military,
                alt_baro, gs, squawk, lat, lon, locality, neighbourhood, location_label,
                landmark_name, landmark_miles, curviness, message, view_url,
                screenshot_path, photo_path, posted
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                event.detectedAt,
                event.hex,
                event.registration ?? null,
                event.flight ?? null,
                event.aircraftType ?? null,
                event.operator ?? null,
                event.isMilitary ? 1 : 0,
                event.altBaro ?? null,
                event.gs ?? null,
                event.squawk ?? null,
                event.lat ?? null,
                event.lon ?? null,
                event.locality ?? null,
                event.neighbourhood ?? null,
                event.locationLabel ?? null,
                event.landmarkName ?? null,
                event.landmarkMiles ?? null,
                event.curviness ?? null,
                event.message,
                event.viewUrl,
                screenshotPath,
                photoPath,
                event.posted === false ? 0 : 1,
            ],
            function (this: sqlite3.RunResult, err: Error | null) {
                if (err) {
                    log.err(`Circling history insert error: ${err.message}`);
                    reject(err);
                    return;
                }
                resolve(this.lastID);
            },
        );
    });
}

/** Most recent circling events, newest first. */
export function listRecentCircling(limit = 50): Promise<CirclingEventRow[]> {
    const capped = Math.max(1, Math.min(limit, 200));
    return new Promise((resolve, reject) => {
        db.all(
            `SELECT * FROM circling_events ORDER BY detected_at DESC LIMIT ?`,
            [capped],
            (err: Error | null, rows: CirclingEventRow[]) => {
                if (err) reject(err);
                else resolve(rows ?? []);
            },
        );
    });
}

/** Resolve a media filename to an absolute path under CIRCLING_MEDIA_DIR, or null if unsafe/missing. */
export function resolveCirclingMediaPath(filename: string): string | null {
    if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
        return null;
    }
    const full = path.join(CIRCLING_MEDIA_DIR, filename);
    if (!fs.existsSync(full)) return null;
    return full;
}
