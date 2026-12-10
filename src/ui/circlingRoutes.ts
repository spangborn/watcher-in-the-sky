import express from 'express';
import path from 'path';
import {
    listRecentCircling,
    resolveCirclingMediaPath,
    type CirclingEventRow,
} from '../database/circlingHistory';
import { listRecentErrors } from '../health/errorLog';
import { metrics } from '../health/metrics';

function mediaUrl(filename: string | null): string | null {
    return filename ? `/media/${encodeURIComponent(filename)}` : null;
}

function serializeEvent(row: CirclingEventRow) {
    return {
        id: row.id,
        detectedAt: row.detected_at,
        hex: row.hex,
        registration: row.registration,
        flight: row.flight,
        aircraftType: row.aircraft_type,
        operator: row.operator,
        isMilitary: row.is_military === 1,
        altBaro: row.alt_baro,
        gs: row.gs,
        squawk: row.squawk,
        lat: row.lat,
        lon: row.lon,
        locality: row.locality,
        neighbourhood: row.neighbourhood,
        locationLabel: row.location_label,
        landmarkName: row.landmark_name,
        landmarkMiles: row.landmark_miles,
        curviness: row.curviness,
        message: row.message,
        viewUrl: row.view_url,
        screenshotUrl: mediaUrl(row.screenshot_path),
        photoUrl: mediaUrl(row.photo_path),
        posted: row.posted === 1,
    };
}

export function registerCirclingUiRoutes(app: express.Express): void {
    const publicDir = path.join(process.cwd(), 'public');

    app.get('/api/circling/recent', async (req, res, next) => {
        try {
            const raw = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 50;
            const limit = Number.isFinite(raw) ? raw : 50;
            const rows = await listRecentCircling(limit);
            res.json({ events: rows.map(serializeEvent) });
        } catch (err) {
            next(err);
        }
    });

    app.get('/api/errors/recent', (req, res) => {
        const raw = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 50;
        const limit = Number.isFinite(raw) ? raw : 50;
        res.json({
            errors429: metrics.errors429,
            errorsNon429: metrics.errorsNon429,
            entries: listRecentErrors(limit),
        });
    });

    app.get('/media/:filename', (req, res) => {
        const full = resolveCirclingMediaPath(req.params.filename);
        if (!full) {
            res.status(404).send('Not found');
            return;
        }
        res.sendFile(full);
    });

    app.use(express.static(publicDir));
}
