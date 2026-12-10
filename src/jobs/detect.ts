import { fetchAircraftData } from '../adsb/adsb';
import {
    insertFlightData,
    getRecentCoordinates,
    clearAircraft,
    wasPostedRecently,
    recordPosted,
} from '../database/database';
import { insertCirclingEvent } from '../database/circlingHistory';
import {
    calculateCentroid,
    computeBearing,
    distanceMeters,
    getBoundsZoomCenter,
} from '../helpers/coordinateUtils';
import { isNearbyAirport, reverse, getClosestLandmark } from '../pelias/pelias';
import { postToBluesky } from '../bluesky/bluesky';
import { TAR1090_URL, TOTAL_CHANGE, TIME_WINDOW } from '../constants';
import { captureScreenshot } from '../screenshot/screenshot';
import { buildCirclingMessage, buildScreenshotAlt, type ReverseGeoProperties } from '../generation/message';
import { getRecord as getAircraftInfo } from '../aircraftInfo/aircraftInfo';
import { getAircraftPhoto } from '../aircraftPhoto/getAircraftPhoto';
import { incrementCircling } from '../health/metrics';
import { formatLocalTime } from '../helpers/dateUtils';
import * as log from '../log';

/** Altitude (ft) below which we consider aircraft on ground; excluded from curviness. */
const GROUND_ALT_FT = 0;

/** Min window (ms) for a segment to count as circling; avoids tiny wiggles. */
const MIN_CIRCLE_WINDOW_MS = 5 * 60 * 1000;
/** Step (ms) when sliding to find most curvy segment. */
const CIRCLE_WINDOW_STEP_MS = 2 * 60 * 1000;
/**
 * Circling windows / circular cores farther than this from the live aircraft are ignored.
 * a0de7f posted ~22km from the real path (Lambs Canyon vs actual orbit) — this guards that miss.
 */
const MAX_ANCHOR_DISTANCE_M = 12_000;

export interface CurvyPeriodLogInfo {
    minutes: number;
    seconds: string;
}

function hasValidLatLon(c: { lat: number | null; lon: number | null }): c is { lat: number; lon: number } {
    return (
        typeof c.lat === 'number' &&
        typeof c.lon === 'number' &&
        Number.isFinite(c.lat) &&
        Number.isFinite(c.lon)
    );
}

/** Filter to airborne positions only (alt_baro > 0). */
function filterAirborne<T extends { alt_baro?: number | null }>(coords: T[]): T[] {
    return coords.filter((c) => (c.alt_baro ?? 0) > GROUND_ALT_FT);
}

/**
 * Find the segment within recent coords that meets the circling threshold.
 * Prefer the most recent qualifying window (latest end time); tie-break on higher curviness.
 * When `anchor` is set (live lat/lon), windows whose mean is farther than MAX_ANCHOR_DISTANCE_M
 * are skipped so we don't post a stale orbit while the aircraft is somewhere else.
 */
export function getCirclingSegment(
    coords: { lat: number; lon: number; timestamp: number; r: string | null; alt_baro: number | null }[],
    timeWindow: number,
    anchor?: { lat: number; lon: number },
): {
    segment: { lat: number; lon: number; timestamp: number }[];
    curviness: number;
    logInfo?: CurvyPeriodLogInfo;
} | null {
    const airborne = filterAirborne(coords).filter(hasValidLatLon);
    if (airborne.length < 2) return null;

    const segment = airborne.map((c) => ({ lat: c.lat, lon: c.lon, timestamp: c.timestamp }));
    const anchorPt = anchor && hasValidLatLon(anchor) ? anchor : segment[segment.length - 1];

    let best: {
        segment: typeof segment;
        curviness: number;
        logInfo: CurvyPeriodLogInfo;
        endTs: number;
    } | null = null;

    for (let i = 0; i < segment.length - 1; i++) {
        const t0 = segment[i].timestamp;
        for (
            let durationMs = MIN_CIRCLE_WINDOW_MS;
            durationMs <= timeWindow;
            durationMs += CIRCLE_WINDOW_STEP_MS
        ) {
            const tEnd = t0 + durationMs;
            let j = i;
            while (j < segment.length && segment[j].timestamp <= tEnd) j++;
            if (j > i) j--;
            if (j <= i) continue;
            const window = segment.slice(i, j + 1);
            if (window.length < 2) continue;
            const curviness = calculateCurviness(window);
            if (curviness < TOTAL_CHANGE) continue;
            const first = window[0];
            const last = window[window.length - 1];
            // Require the whole window near the aircraft (not a span from an old far orbit to now).
            if (
                distanceMeters(first.lat, first.lon, anchorPt.lat, anchorPt.lon) > MAX_ANCHOR_DISTANCE_M ||
                distanceMeters(last.lat, last.lon, anchorPt.lat, anchorPt.lon) > MAX_ANCHOR_DISTANCE_M
            ) {
                continue;
            }
            const windowMs = last.timestamp - first.timestamp;
            const logInfo: CurvyPeriodLogInfo = {
                minutes: Math.floor(windowMs / 60000),
                seconds: ((windowMs % 60000) / 1000).toFixed(0),
            };
            const endTs = last.timestamp;
            if (!best || endTs > best.endTs || (endTs === best.endTs && curviness > best.curviness)) {
                best = { segment: window, curviness, logInfo, endTs };
            }
        }
    }

    return best;
}

export function calculateCurviness(segment: { lat: number; lon: number }[]): number {
    let totalChange = 0;

    for (let i = 1; i < segment.length; i++) {
        const { lat: lat1, lon: lon1 } = segment[i - 1];
        const { lat: lat2, lon: lon2 } = segment[i];

        const bearing1 = computeBearing(lat1, lon1, lat2, lon2);
        const bearing2 = i > 1 ? computeBearing(segment[i - 2].lat, segment[i - 2].lon, lat1, lon1) : 0;

        let diff = bearing2 - bearing1;
        if (diff > 180) diff -= 360;
        if (diff < -180) diff += 360;

        totalChange += diff;
    }

    return Math.abs(totalChange);
}

/**
 * Advisory Circular's `recent_centroid`: mean/frame from airborne positions in the last 5 minutes.
 * Keeps location + screenshot on where the aircraft is now, not an older high-curviness orbit.
 */
export const RECENT_CENTROID_MS = 5 * 60 * 1000;

/**
 * Positions used for centroid and screenshot framing (AC `recent_centroid`).
 * Falls back to the latest valid airborne points if nothing falls inside the window.
 */
export function getRecentCentroidSegment(
    coords: { lat: number; lon: number; timestamp: number; alt_baro?: number | null }[],
    now: number,
    windowMs: number = RECENT_CENTROID_MS,
): { lat: number; lon: number; timestamp: number }[] {
    const airborne = filterAirborne(coords).filter(hasValidLatLon);
    if (airborne.length === 0) return [];

    const cutoff = now - windowMs;
    const recent = airborne
        .filter((c) => c.timestamp > cutoff)
        .map((c) => ({ lat: c.lat, lon: c.lon, timestamp: c.timestamp }));
    if (recent.length > 0) return recent;

    // Clock skew / sparse history: use the newest points we have.
    return airborne.slice(-Math.min(airborne.length, 30)).map((c) => ({
        lat: c.lat,
        lon: c.lon,
        timestamp: c.timestamp,
    }));
}

/**
 * Determines whether a flight is circling based on its curviest time period.
 * @param segment Segment of the flight path with timestamps.
 * @returns Whether the flight is circling based on its curviness.
 */
function isCircling(segment: { lat: number; lon: number }[]): boolean {
    const curviness = calculateCurviness(segment);
    return curviness >= TOTAL_CHANGE;
}

export async function detectCirclingAircraft(nextCheckInMs?: number, aircraftData?: any[]): Promise<void> {
    log.info('Starting aircraft circling detection...');
    const data = aircraftData ?? (await fetchAircraftData());
    const now = Date.now();
    const cutoff = now - TIME_WINDOW;

    let found = 0;
    for (const ac of data) {
        // Registration: API may use "r" (readsb) or "registration"; we store whatever we have
        const rFromApi = ac.r ?? ac.registration ?? null;
        const { hex, flight, alt_baro, lat, lon } = ac;
        if (hex && lat !== undefined && lon !== undefined && alt_baro !== 'ground') {
            insertFlightData(hex, now, rFromApi, alt_baro, lat, lon);
            found++;

            // Retrieve the recent coordinates from the database
            const recentCoords = await getRecentCoordinates(hex, cutoff);

            const liveAnchor =
                typeof lat === 'number' &&
                typeof lon === 'number' &&
                Number.isFinite(lat) &&
                Number.isFinite(lon)
                    ? { lat, lon }
                    : undefined;
            const curvyPeriod = getCirclingSegment(recentCoords, TIME_WINDOW, liveAnchor);

            if (curvyPeriod?.logInfo && curvyPeriod.curviness > TOTAL_CHANGE / 4) {
                const regFromCoords = recentCoords[0]?.r?.trim();
                const regFromDb = regFromCoords ? null : ((await getAircraftInfo(hex))?.registration ?? null);
                const displayLabel = regFromCoords || regFromDb || hex || '?';
                const curvinessStr = log.curvinessColor(curvyPeriod.curviness, TOTAL_CHANGE);
                const linkPart = hex ? ` ${log.link(`${TAR1090_URL}?icao=${hex}`)}` : '';
                log.dim(
                    `Flight: ${displayLabel} Curviness: ${curvinessStr} Window Length: ${curvyPeriod.logInfo.minutes} minutes and ${curvyPeriod.logInfo.seconds} seconds${linkPart}`,
                );
            }

            if (curvyPeriod && isCircling(curvyPeriod.segment)) {
                incrementCircling();
                // AC-style location: last-5-min airborne centroid. Screenshot: bounds-fit that same segment.
                const recentSegment = getRecentCentroidSegment(recentCoords, now);
                const framingSegment =
                    recentSegment.length > 0
                        ? recentSegment
                        : curvyPeriod.segment.map((c) => ({
                              lat: c.lat,
                              lon: c.lon,
                              timestamp: c.timestamp,
                          }));
                const centroid = calculateCentroid(framingSegment);
                const frame = getBoundsZoomCenter(framingSegment, 1200, 800, 1.25);

                try {
                    const isNearAirport = await isNearbyAirport(centroid.lat, centroid.lon, {});
                    if (isNearAirport) {
                        await clearAircraft(hex);
                        log.warn(`Aircraft ${hex} ${rFromApi} was circling near airport, not posting.`);
                        continue;
                    }
                } catch (err) {
                    log.warn(`Pelias airport check failed (skipping post to be safe): ${err}`);
                    await clearAircraft(hex);
                    continue;
                }

                let reverseGeoProps: ReverseGeoProperties | null = null;
                try {
                    const reverseResult = await reverse(centroid.lat, centroid.lon, {});
                    if (reverseResult?.features?.length > 0) {
                        reverseGeoProps = reverseResult.features[0].properties ?? null;
                    }
                } catch (err) {
                    log.err(`Error attempting to reverse geocode: ${err}`);
                }

                let landmark: { name: string; distanceMiles: number } | null = null;
                try {
                    landmark = await getClosestLandmark(centroid.lat, centroid.lon);
                } catch (err) {
                    log.warn(`Error fetching closest landmark: ${err}`);
                }

                const dateStr = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
                const link = `${TAR1090_URL}?icao=${hex}&showTrace=${dateStr}&zoom=${frame.zoom}&lat=${frame.lat.toFixed(4)}&lon=${frame.lon.toFixed(4)}`;
                const screenshotUrl = `${TAR1090_URL}?icao=${hex}&showTrace=${dateStr}&zoom=${frame.zoom}&lat=${frame.lat.toFixed(4)}&lon=${frame.lon.toFixed(4)}&hideButtons&hideSidebar&screenshot&nowebgl`;

                log.success(`Found circling aircraft ${hex}: ${log.link(link)}`);
                const screenshot_data = await captureScreenshot(hex, screenshotUrl);
                // Use registration from API, or last known from our position history, or Mictronics DB
                const rFromHistory =
                    recentCoords.length > 0
                        ? ([...recentCoords].reverse().find((c) => c.r != null && c.r.trim() !== '')?.r ??
                          null)
                        : null;
                let registration = rFromApi ?? rFromHistory ?? null;
                let operator: string | null = null;
                // Aircraft type: prefer API description (type_desc/desc), then Mictronics description, then type code, then API "t"
                let aircraftType = ac.type_desc ?? ac.desc ?? ac.t ?? null;
                if (hex) {
                    const mictronics = await getAircraftInfo(hex);
                    if (mictronics) {
                        registration = registration ?? mictronics.registration ?? null;
                        operator = mictronics.operator ?? null;
                        const desc = mictronics.description ?? null;
                        const typ = mictronics.type ?? null;
                        aircraftType = aircraftType ?? desc ?? typ ?? ac.t ?? null;
                        if (desc && typ && aircraftType === desc) aircraftType = `${desc} (${typ})`;
                    }
                }
                if (await wasPostedRecently(hex)) {
                    log.warn(`Aircraft ${hex} was posted in the last 30 minutes, skipping.`);
                    await clearAircraft(hex);
                    continue;
                }

                const message = buildCirclingMessage(
                    {
                        hex,
                        r: registration,
                        flight,
                        type: aircraftType,
                        operator,
                        isMilitary: typeof ac.dbFlags === 'number' && (ac.dbFlags & 1) === 1,
                        alt_baro,
                        gs: ac.gs,
                        squawk: ac.squawk,
                    },
                    reverseGeoProps,
                    link,
                    { landmark },
                );
                const imageAlt = buildScreenshotAlt(reverseGeoProps, landmark, ac.flight);
                const photo = await getAircraftPhoto(hex, registration);
                const images = [
                    {
                        data: screenshot_data,
                        mimeType: 'image/jpeg',
                        alt: imageAlt ?? `Screenshot of the flight path of the flight ${ac.flight}`,
                        aspectRatio: { width: 1200, height: 800 },
                    },
                    ...(photo
                        ? [
                              {
                                  data: photo.bytes,
                                  mimeType: photo.mimeType,
                                  alt: `Photo of aircraft ${registration ?? hex}. Source: ${photo.link ? photo.link : 'Aircraft photo provider'}${photo.photographer ? ` (Photo: ${photo.photographer})` : ''}`.trim(),
                              },
                          ]
                        : []),
                ];
                const success = await postToBluesky(ac, message, images);

                if (success) {
                    try {
                        await recordPosted(hex);
                    } catch (err) {
                        log.warn(`Failed to record post time for ${hex}: ${err}`);
                    }
                    try {
                        const altNum =
                            typeof alt_baro === 'number'
                                ? alt_baro
                                : typeof alt_baro === 'string' && alt_baro !== 'ground'
                                  ? Number(alt_baro)
                                  : null;
                        await insertCirclingEvent({
                            detectedAt: Date.now(),
                            hex,
                            registration,
                            flight: flight ?? null,
                            aircraftType,
                            operator,
                            isMilitary: typeof ac.dbFlags === 'number' && (ac.dbFlags & 1) === 1,
                            altBaro: altNum != null && Number.isFinite(altNum) ? altNum : null,
                            gs: typeof ac.gs === 'number' ? ac.gs : null,
                            squawk: ac.squawk ?? null,
                            lat: centroid.lat,
                            lon: centroid.lon,
                            locality: reverseGeoProps?.locality ?? null,
                            neighbourhood: reverseGeoProps?.neighbourhood ?? null,
                            locationLabel: reverseGeoProps?.label ?? reverseGeoProps?.name ?? null,
                            landmarkName: landmark?.name ?? null,
                            landmarkMiles: landmark?.distanceMiles ?? null,
                            curviness: curvyPeriod.curviness,
                            message,
                            viewUrl: link,
                            screenshot: screenshot_data,
                            photo: photo?.bytes ?? null,
                            photoMimeType: photo?.mimeType ?? null,
                            posted: true,
                        });
                    } catch (err) {
                        log.warn(`Failed to record circling history for ${hex}: ${err}`);
                    }
                    log.success(`Posting to Bsky: ${message}`);
                    await clearAircraft(hex);
                }
            }
        }
    }
    const msg = `Aircraft detection completed. ${found} aircraft found. Excluded ${data.length - found} from check.`;
    const nextPart =
        nextCheckInMs != null
            ? ` Next check in ${nextCheckInMs / 1000}s at ${formatLocalTime(new Date(Date.now() + nextCheckInMs)).slice(11, 19)}.`
            : '';
    log.success(msg + nextPart);
}
