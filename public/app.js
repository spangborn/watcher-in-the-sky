const feed = document.getElementById('feed');
const statusEl = document.getElementById('status');
const errorList = document.getElementById('error-list');
const errorStatusEl = document.getElementById('error-status');

function esc(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
}

function formatWhen(ms) {
    const d = new Date(ms);
    return d.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    });
}

function formatAlt(alt) {
    if (alt == null || !Number.isFinite(alt)) return null;
    return `${Math.round(alt).toLocaleString()} ft`;
}

function formatGs(gs) {
    if (gs == null || !Number.isFinite(gs)) return null;
    return `${Math.round(gs)} kt`;
}

function formatLandmark(name, miles) {
    if (!name) return null;
    if (miles == null || !Number.isFinite(miles)) return name;
    return `${miles.toFixed(1)} mi from ${name}`;
}

function titleFor(event) {
    return event.registration || event.flight || event.hex;
}

function renderEvent(event) {
    const title = titleFor(event);
    const place =
        event.locationLabel ||
        [event.neighbourhood, event.locality].filter(Boolean).join(', ') ||
        null;
    const landmark = formatLandmark(event.landmarkName, event.landmarkMiles);
    const alt = formatAlt(event.altBaro);
    const gs = formatGs(event.gs);
    const typeLine = [event.aircraftType, event.operator].filter(Boolean).join(' · ');

    const details = [];
    if (typeLine) details.push(`<div><strong>${esc(typeLine)}</strong></div>`);
    if (place) details.push(`<div>${esc(place)}</div>`);
    if (landmark) details.push(`<div>${esc(landmark)}</div>`);
    if (alt || gs) {
        details.push(
            `<div>${[alt, gs].filter(Boolean).map(esc).join(' · ')}${
                event.hex ? ` · <span title="ICAO hex">${esc(event.hex)}</span>` : ''
            }</div>`,
        );
    } else if (event.hex) {
        details.push(`<div><span title="ICAO hex">${esc(event.hex)}</span></div>`);
    }

    const shot = event.screenshotUrl
        ? `<img src="${esc(event.screenshotUrl)}" alt="Flight path of ${esc(title)}" loading="lazy" />`
        : `<div class="empty">No screenshot</div>`;

    return `
      <li class="event">
        <div class="shot">${shot}</div>
        <div class="body">
          <div class="meta">
            <span class="reg">${esc(title)}</span>
            ${event.isMilitary ? '<span class="badge">Military</span>' : ''}
            <span class="when">${esc(formatWhen(event.detectedAt))}</span>
          </div>
          <div class="details">${details.join('')}</div>
          <p class="message">${esc(event.message)}</p>
          <div class="actions">
            <a href="${esc(event.viewUrl)}" target="_blank" rel="noopener noreferrer">Open track</a>
            ${
                event.photoUrl
                    ? `<a href="${esc(event.photoUrl)}" target="_blank" rel="noopener noreferrer">Aircraft photo</a>`
                    : ''
            }
          </div>
        </div>
      </li>
    `;
}

function renderError(entry) {
    const level = entry.level === 'warn' ? 'warn' : 'error';
    return `
      <li class="error-item ${level}">
        <span class="level">${level}</span>
        <p class="msg">${esc(entry.message)}</p>
        <span class="when">${esc(formatWhen(entry.at))}</span>
      </li>
    `;
}

async function loadFeed() {
    try {
        const res = await fetch('/api/circling/recent?limit=40');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const events = Array.isArray(data.events) ? data.events : [];

        if (events.length === 0) {
            statusEl.textContent = 'No circling aircraft recorded yet.';
            feed.innerHTML = `<li class="empty-state">Detections will show up here after the next successful circling post.</li>`;
            return;
        }

        statusEl.textContent = `${events.length} recent ${events.length === 1 ? 'detection' : 'detections'}`;
        feed.innerHTML = events.map(renderEvent).join('');
    } catch (err) {
        statusEl.textContent = `Could not load detections: ${err.message || err}`;
        feed.innerHTML = '';
    }
}

async function loadErrors() {
    try {
        const res = await fetch('/api/errors/recent?limit=40');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const entries = Array.isArray(data.entries) ? data.entries : [];
        const n429 = Number(data.errors429) || 0;
        const nOther = Number(data.errorsNon429) || 0;

        if (entries.length === 0) {
            errorStatusEl.textContent = `No recent log errors · 429s: ${n429} · other: ${nOther}`;
            errorList.innerHTML = `<li class="empty-state">Warnings and errors from this process will appear here.</li>`;
            return;
        }

        errorStatusEl.textContent = `${entries.length} recent · 429s: ${n429} · other: ${nOther}`;
        errorList.innerHTML = entries.map(renderError).join('');
    } catch (err) {
        errorStatusEl.textContent = `Could not load errors: ${err.message || err}`;
        errorList.innerHTML = '';
    }
}

async function refresh() {
    await Promise.all([loadFeed(), loadErrors()]);
}

refresh();
setInterval(refresh, 30_000);
