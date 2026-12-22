// Hostname-gated GA4 wrapper for nettenzOS (shared stream G-0L5LLER0MH).
// Load order (all `defer`): analytics.js before projects-data.js in index.html, and in earthquakes_pr.html.
(function () {
    'use strict';

    const EVENT_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
    const PARAM_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
    const MAX_STRING_LEN = 100;

    // Shared stream G-0L5LLER0MH maps `file_name` to web-audio-app's "Track Title" dimension;
    // block it here so portfolio events can never collide with sibling repo reporting.
    const BLOCKED_PARAMS = new Set(['file_name']);

    const cfg = window.__GA_CONFIG__ || { enabled: false, isDebug: false, isProd: false };
    const enabled = Boolean(cfg.enabled);
    const debug = Boolean(cfg.isDebug);
    const isProd = Boolean(cfg.isProd);

    function sanitizeParams(params) {
        const clean = {};
        if (!params || typeof params !== 'object') return clean;

        for (const [key, value] of Object.entries(params)) {
            if (!PARAM_KEY_RE.test(key) || BLOCKED_PARAMS.has(key)) continue;
            if (value === null || value === undefined) continue;

            if (typeof value === 'string') {
                if (value === '') continue;
                clean[key] = value.slice(0, MAX_STRING_LEN);
            } else if (typeof value === 'number') {
                if (!Number.isFinite(value)) continue;
                clean[key] = value;
            } else if (typeof value === 'boolean') {
                clean[key] = value;
            }
        }
        return clean;
    }

    function track(eventName, params = {}) {
        if (typeof eventName !== 'string' || !EVENT_NAME_RE.test(eventName)) return;
        const cleanParams = sanitizeParams(params);

        // Non-production hosts without ?ga_debug=1 stay in dry-run mode instead of firing beacons.
        if (!enabled) {
            console.debug('[analytics:dry-run]', eventName, cleanParams);
            return;
        }

        if (typeof window.gtag === 'function') {
            window.gtag('event', eventName, cleanParams);
        }
    }

    document.addEventListener('click', (e) => {
        const el = e.target && e.target.closest ? e.target.closest('[data-track]') : null;
        if (!el) return;

        const event = el.dataset.track;
        if (event === 'download_resume') {
            track('download_resume', { source_surface: el.dataset.surface });
        } else if (event === 'contact_click') {
            track('contact_click', {
                contact_channel: el.dataset.channel,
                source_surface: el.dataset.surface
            });
        }
    });

    window.Analytics = { track, enabled, debug, isProd };
})();
