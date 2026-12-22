// Window manager for the nettenzOS desktop: windows, dock, menu bar, level meter.
// Load order (all `defer`): dompurify -> analytics.js -> projects-data.js -> terminal-engine.js -> readme-viewer.js -> macos.js.

const MOBILE_QUERY = '(max-width: 768px)';

// Default window sizes per app (clamped to the viewport in positionWindow)
const APP_SIZES = {
    welcome:  [560, 370],
    about:    [760, 640],
    projects: [820, 640],
    terminal: [820, 520],
    contact:  [520, 470],
    readme:   [760, 640]
};

// Smallest resizable size: keeps the traffic lights and a truncated title readable
const MIN_WINDOW = [360, 220];
const MENU_H = 32;
const DOCK_SPACE = 88; // matches positionWindow / maximize: keep windows clear of the dock
const SVG_NS = 'http://www.w3.org/2000/svg';

// Window motion (Web Animations API). Easings read the --ease-* tokens in main.css.
const WINDOW_HIDDEN = { opacity: 0, transform: 'translateY(12px) scale(0.96)' };
const WINDOW_SHOWN = { opacity: 1, transform: 'none' };
function easeToken(name, fallback) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
}
const RESIZE_EDGES = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

// Messages for ReadmeViewer failure reasons. Each ends by pointing at the fallback below it.
const README_FAILURES = {
    'rate-limit': "GitHub's rate limit for this browser is used up. The summary is below; the full README is on GitHub.",
    'not-found':  'This repository has no README on GitHub. The summary is below.',
    'offline':    'GitHub could not be reached. Check your connection and reopen this window; the summary is below.',
    'default':    'The README could not be loaded here. The summary is below; the full README is on GitHub.'
};

// http(s) only. new URL(undefined, base) resolves to ".../undefined", so reject non-strings first.
function safeUrl(url) {
    if (typeof url !== 'string' || !url) return '';
    try {
        const u = new URL(url, window.location.href);
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : '';
    } catch { return ''; }
}

class MacOSInterface {
    constructor() {
        this.windows = new Map();
        this.zIndex = 100;
        this.activeWindow = null;
        this.terminalEngines = new Map();
        this.mobile = window.matchMedia(MOBILE_QUERY);
        this.readmeSlug = null;   // slug shown in the README window, for ?readme=<slug> and analytics
        this.ignorePop = false;   // set while our own history.back() is in flight

        this.detectRenderingMode();
        this.templates = {
            window:   document.getElementById('window-template'),
            about:    document.getElementById('about-app'),
            projects: document.getElementById('projects-app'),
            terminal: document.getElementById('terminal-app'),
            welcome:  document.getElementById('welcome-app'),
            contact:  document.getElementById('contact-app'),
            readme:   document.getElementById('readme-app')
        };

        this.init();
    }

    detectRenderingMode() {
        // WebGL-based GPU detection
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');

        let isSoftwareRendering = false;

        if (!gl) {
            // No WebGL support - likely software rendering
            isSoftwareRendering = true;
        } else {
            // Check for software renderer indicators
            const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
            if (debugInfo) {
                const renderer = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL).toLowerCase();
                isSoftwareRendering = renderer.includes('swiftshader')
                    || renderer.includes('software')
                    || renderer.includes('llvmpipe')
                    || renderer.includes('virtualbox');
            }
            // Probe done: release the context instead of waiting for GC
            gl.getExtension('WEBGL_lose_context')?.loseContext();
        }

        // Also check for reduced motion preference
        const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

        if (isSoftwareRendering || prefersReducedMotion) {
            document.documentElement.classList.add('software-rendering');
        }

        this.isSoftwareRendering = isSoftwareRendering;

        // Listen for reduced motion preference changes
        window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', (e) => {
            if (e.matches) {
                document.documentElement.classList.add('software-rendering');
            } else if (!this.isSoftwareRendering) {
                document.documentElement.classList.remove('software-rendering');
            }
        });
    }

    init() {
        // history.state survives a reload, so a { nz: 1 } here was pushed by the previous page
        // load. Clear it before anything opens: pushSentinel would otherwise never push, and
        // dropSentinelIfIdle's back() would leave this document instead of firing popstate.
        try {
            if (history.state && history.state.nz) history.replaceState(null, '', window.location.href);
        } catch { /* history unavailable */ }

        // The clock shows minutes. Re-aim at the next minute boundary on every tick, so sleep or
        // background throttling can't leave the phase (and the minute shown) behind
        const tick = () => {
            this.updateTime();
            setTimeout(tick, 60000 - (Date.now() % 60000) + 50);
        };
        tick();
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) this.updateTime();
        });
        this.setupEventListeners();
        this.meterRest = 3;
        this.meterLevel = this.meterRest;
        this.setMeter(this.meterRest);
        this.initSplash();
    }

    initSplash() {
        const splash = document.getElementById('splash-screen');
        const params = new URLSearchParams(window.location.search);
        const hasDeepLink = params.get('open') || params.get('readme');

        let seen = false;
        try { seen = sessionStorage.getItem('seenSplash') === '1'; } catch { /* storage blocked */ }

        // Skip on deep links, reduced motion / software rendering, or after the first view this session
        if (!splash || hasDeepLink || seen || !this.motionOK()) {
            if (splash) splash.remove();
            if (!hasDeepLink) this.openApp('welcome', { auto: true, trigger: 'auto' });
            return;
        }

        try { sessionStorage.setItem('seenSplash', '1'); } catch { /* storage blocked */ }

        // ~0.9s meter fill + boot log, short hold, 0.3s fade = ~1.4s total
        setTimeout(() => {
            splash.classList.add('splash-exit');
            setTimeout(() => {
                splash.remove();
                this.openApp('welcome', { auto: true, trigger: 'auto' });
            }, 300);
        }, 1100);
    }

    motionOK() {
        return !window.matchMedia('(prefers-reduced-motion: reduce)').matches
            && !document.documentElement.classList.contains('software-rendering');
    }

    // Runs keyframes with no fill, so nothing to clear afterwards. Resolves on finish or cancel
    // (and at once when WAAPI is missing), so callers waiting on it can never get stuck.
    animate(el, keyframes, duration, easing) {
        return new Promise(resolve => {
            let animation;
            try {
                animation = el.animate(keyframes, { duration, easing });
            } catch {
                resolve(null);
                return;
            }
            animation.onfinish = () => resolve(animation);
            animation.oncancel = () => resolve(animation);
        });
    }

    // ---- Level meter (signature element) ----
    // Static at rest; bumps in response to input and decays back one segment per tick.
    setMeter(level) {
        document.querySelectorAll('.level-meter').forEach(meter => {
            Array.from(meter.children).forEach((seg, i) => seg.classList.toggle('is-lit', i < level));
        });
    }

    bumpMeter(level = 5) {
        if (!this.motionOK()) return;
        const target = Math.max(this.meterRest, Math.min(8, Math.round(level)));
        if (target <= this.meterLevel && this.meterTimer) return;
        this.meterLevel = target;
        this.setMeter(target);

        clearInterval(this.meterTimer);
        this.meterTimer = setInterval(() => {
            if (this.meterLevel <= this.meterRest) {
                clearInterval(this.meterTimer);
                this.meterTimer = null;
                return;
            }
            this.meterLevel -= 1;
            this.setMeter(this.meterLevel);
        }, 70);
    }

    updateTime() {
        const now = new Date();
        const timeString = now.toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            hour12: true
        });
        const timeElement = document.getElementById('current-time');
        if (timeElement && timeElement.textContent !== timeString) {
            timeElement.textContent = timeString;
        }
    }

    setupEventListeners() {
        // Menu bar and desktop icons are <button data-app> with direct listeners
        document.querySelectorAll('.menu-item, .desktop-icon').forEach(item => {
            const trigger = item.classList.contains('desktop-icon') ? 'desktop' : 'menu';
            item.addEventListener('click', () => this.openApp(item.dataset.app, { trigger }));
        });
        // Dock clicks are delegated, so transient items (README) need no listener of their own
        const dock = document.querySelector('.dock');
        if (dock) {
            dock.addEventListener('click', (e) => {
                const item = e.target.closest && e.target.closest('.dock-item');
                if (item && dock.contains(item)) this.openApp(item.dataset.app, { trigger: 'dock' });
            });
        }

        window.addEventListener('popstate', (e) => this.onPopState(e));

        // Keep windows on screen when the viewport changes (one update per frame)
        let resizeFrame = 0;
        window.addEventListener('resize', () => {
            if (resizeFrame) return;
            resizeFrame = requestAnimationFrame(() => {
                resizeFrame = 0;
                this.fitWindowsToViewport();
            });
        });

        // Meter reacts to link hover (throttled)
        let lastHover = 0;
        document.addEventListener('pointerover', (e) => {
            if (!e.target.closest || !e.target.closest('a, .btn')) return;
            const now = performance.now();
            if (now - lastHover < 150) return;
            lastHover = now;
            this.bumpMeter(5);
        });

        // Esc closes the active window, except while typing in the terminal
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || e.defaultPrevented) return;
            if (e.target.closest && e.target.closest('.terminal-input')) return;
            if (!this.activeWindow) return;
            e.preventDefault();
            this.requestClose(this.activeWindow, { restoreFocus: true });
        });
    }

    // auto: opened without a user gesture (Welcome at load, deep links), so it never pushes history.
    // trigger: analytics origin ('auto' suppresses app_open for boot Welcome and README windows).
    openApp(appName, { auto = false, trigger = 'unknown' } = {}) {
        if (appName === 'work') appName = 'projects';
        if (!this.templates[appName]) return;
        this.bumpMeter(6);

        // Already open: restore if minimized, then just focus it
        if (this.windows.has(appName)) {
            const existing = this.windows.get(appName);
            const wasMinimized = existing.classList.contains('minimized');
            this.cancelClose(existing);
            if (wasMinimized) this.restoreWindow(appName);
            if (!auto) this.pushSentinel();
            this.focusWindow(appName);
            // Emit app_open on restore from minimized, never on plain re-focus of a visible window.
            // README is excluded by name: its dock item restores it with trigger 'dock'.
            if (wasMinimized && trigger !== 'auto' && appName !== 'readme') {
                window.Analytics?.track('app_open', { app_name: appName, open_trigger: trigger });
            }
            return;
        }

        const windowElement = this.createWindow(appName);
        if (!windowElement) return;
        this.windows.set(appName, windowElement);

        const [w, h] = APP_SIZES[appName] || [820, 600];
        windowElement.style.width = `${w}px`;
        windowElement.style.height = `${h}px`;
        if (appName === 'welcome') {
            this.centerWindow(windowElement);
        } else {
            this.positionWindow(windowElement);
        }

        document.getElementById('windows-container').appendChild(windowElement);

        if (this.motionOK()) {
            this.animate(windowElement, [WINDOW_HIDDEN, WINDOW_SHOWN], 250, easeToken('--ease-decel', 'cubic-bezier(0, 0, 0.2, 1)'));
        }

        this.setupWindowEvents(windowElement, appName);
        // Before focusWindow: its syncUrl then writes this window's URL onto the sentinel,
        // and the entry below keeps the URL it had before the window opened
        if (!auto) this.pushSentinel();
        this.focusWindow(appName);
        this.setDockState(appName, true);
        if (trigger !== 'auto') {
            window.Analytics?.track('app_open', { app_name: appName, open_trigger: trigger });
        }
    }

    createWindow(appName) {
        const template = this.templates.window;
        const contentTemplate = this.templates[appName];
        if (!template || !contentTemplate) return null;

        const windowElement = template.content.cloneNode(true).querySelector('.window');
        const title = windowElement.querySelector('.window-title');
        windowElement.dataset.app = appName;
        title.textContent = this.getAppTitle(appName);
        title.id = `window-title-${appName}`;
        windowElement.setAttribute('aria-labelledby', title.id);

        windowElement.querySelector('.window-content').appendChild(contentTemplate.content.cloneNode(true));
        // Welcome has no dock item to restore it from, so it can't be minimized
        if (appName === 'welcome') windowElement.querySelector('.window-minimize').hidden = true;
        return windowElement;
    }

    getAppTitle(appName) {
        const titles = {
            about:    'about.md',
            projects: 'Work',
            terminal: 'Terminal',
            welcome:  'Welcome',
            contact:  'Contact',
            readme:   'README.md'
        };
        return titles[appName] || appName;
    }

    // Fit a rect (px numbers) inside the desktop: below the menu bar, above the dock.
    // Size shrinks to the viewport first, then the origin moves so the whole window is visible.
    clampRect({ left, top, width, height }) {
        const maxW = window.innerWidth - 32;
        const maxH = window.innerHeight - MENU_H - DOCK_SPACE - 16;
        const w = Math.min(width || 820, maxW);
        const h = Math.min(height || 600, maxH);
        const l = Math.max(0, Math.min(left || 0, window.innerWidth - w));
        const t = Math.max(MENU_H, Math.min(top || 0, window.innerHeight - DOCK_SPACE - h));
        return { left: l, top: t, width: w, height: h };
    }

    // Reads and writes the inline px styles, which stay the source of truth for window geometry
    clampWindow(windowElement) {
        const s = windowElement.style;
        const r = this.clampRect({
            left: parseFloat(s.left), top: parseFloat(s.top),
            width: parseFloat(s.width), height: parseFloat(s.height)
        });
        s.left = `${r.left}px`;
        s.top = `${r.top}px`;
        s.width = `${r.width}px`;
        s.height = `${r.height}px`;
    }

    // The desktop between the menu bar and the dock
    maximizedRect() {
        const top = MENU_H + 8;
        return {
            left: '8px',
            top: `${top}px`,
            width: `${window.innerWidth - 16}px`,
            height: `${window.innerHeight - top - DOCK_SPACE}px`
        };
    }

    fitWindowsToViewport() {
        if (this.mobile.matches) return; // sheets are sized by CSS
        this.windows.forEach(el => {
            if (el.classList.contains('maximized')) Object.assign(el.style, this.maximizedRect());
            else this.clampWindow(el);
        });
    }

    // Cascade new windows and keep them inside the viewport (above the dock)
    positionWindow(windowElement) {
        this.clampWindow(windowElement);
        const w = parseFloat(windowElement.style.width);
        const h = parseFloat(windowElement.style.height);

        const offset = Math.min(this.windows.size * 28, 168);
        const left = Math.min(120 + offset, Math.max(16, window.innerWidth - w - 16));
        const top = Math.min(MENU_H + 24 + offset, Math.max(MENU_H + 8, window.innerHeight - DOCK_SPACE - h));
        windowElement.style.left = `${left}px`;
        windowElement.style.top = `${top}px`;
    }

    centerWindow(windowElement) {
        const w = Math.min(parseInt(windowElement.style.width, 10) || 560, window.innerWidth - 32);
        const h = parseInt(windowElement.style.height, 10) || 330;
        windowElement.style.width = `${w}px`;
        windowElement.style.left = `${Math.max(16, (window.innerWidth - w) / 2)}px`;
        windowElement.style.top = `${Math.max(40, (window.innerHeight - h) / 2 - 24)}px`;
    }

    setupWindowEvents(windowElement, appName) {
        const header = windowElement.querySelector('.window-header');

        this.makeDraggable(windowElement, header);
        this.makeResizable(windowElement);

        windowElement.querySelector('.window-close').addEventListener('click', (e) => {
            e.stopPropagation();
            this.requestClose(appName);
        });
        windowElement.querySelector('.window-minimize').addEventListener('click', (e) => {
            e.stopPropagation();
            this.minimizeWindow(appName);
        });
        windowElement.querySelector('.window-maximize').addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleMaximizeWindow(appName);
        });

        windowElement.addEventListener('pointerdown', () => this.focusWindow(appName, { keepFocus: true }));

        if (appName === 'terminal') {
            this.setupTerminalWithEngine(windowElement, '~');
        } else if (appName === 'projects') {
            this.renderWork(windowElement);
        } else if (appName === 'welcome') {
            this.setupWelcomeEvents(windowElement);
        } else if (appName === 'readme') {
            this.setupReadmeEvents(windowElement);
        }
    }

    // Pointer Events + pointer capture: works for mouse, pen and touch, and
    // attaches no document-level listeners. Disabled on the mobile sheet layout.
    makeDraggable(windowElement, handle) {
        let startX = 0, startY = 0, originLeft = 0, originTop = 0, dragging = false;

        handle.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || e.target.closest('.window-control')) return;
            if (this.mobile.matches || windowElement.classList.contains('maximized')) return;
            dragging = true;
            startX = e.clientX;
            startY = e.clientY;
            originLeft = windowElement.offsetLeft;
            originTop = windowElement.offsetTop;
            handle.setPointerCapture(e.pointerId);
            windowElement.classList.add('dragging');
        });

        handle.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            const maxX = window.innerWidth - windowElement.offsetWidth;
            const maxY = window.innerHeight - 40; // keep the header reachable
            const x = Math.max(0, Math.min(originLeft + e.clientX - startX, maxX));
            const y = Math.max(32, Math.min(originTop + e.clientY - startY, maxY));
            windowElement.style.left = `${x}px`;
            windowElement.style.top = `${y}px`;
        });

        const end = (e) => {
            if (!dragging) return;
            dragging = false;
            windowElement.classList.remove('dragging');
            if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
        };
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
    }

    // Eight edge/corner handles, same Pointer Events + capture pattern as dragging.
    // Handles are siblings of the header, so they never trigger the header drag.
    makeResizable(windowElement) {
        RESIZE_EDGES.forEach(edge => {
            const handle = document.createElement('div');
            handle.className = 'window-resize';
            handle.dataset.edge = edge;
            handle.setAttribute('aria-hidden', 'true');
            windowElement.appendChild(handle);

            let start = null;

            handle.addEventListener('pointerdown', (e) => {
                if (e.button !== 0) return;
                if (this.mobile.matches || windowElement.classList.contains('maximized')) return;
                e.preventDefault(); // no text selection / native drag
                start = {
                    x: e.clientX, y: e.clientY,
                    left: windowElement.offsetLeft, top: windowElement.offsetTop,
                    width: windowElement.offsetWidth, height: windowElement.offsetHeight
                };
                handle.setPointerCapture(e.pointerId);
                windowElement.classList.add('resizing');
                this.bumpMeter(4);
            });

            handle.addEventListener('pointermove', (e) => {
                if (!start) return;
                const dx = e.clientX - start.x;
                const dy = e.clientY - start.y;
                const [minW, minH] = MIN_WINDOW;
                const right = start.left + start.width;
                const bottom = start.top + start.height;
                let { left, top, width, height } = start;

                // East/south grow from a fixed origin; cap at the viewport edge.
                if (edge.includes('e')) width = Math.max(minW, Math.min(start.width + dx, window.innerWidth - start.left));
                if (edge.includes('s')) {
                    // Stop above the dock, but never force-shrink a window already dragged past that line
                    const maxBottom = Math.max(window.innerHeight - DOCK_SPACE, bottom);
                    height = Math.max(minH, Math.min(start.height + dy, maxBottom - start.top));
                }
                // West/north move the origin and keep the opposite edge pinned:
                // clamp the new origin between the screen edge and (opposite edge - min size).
                if (edge.includes('w')) {
                    left = Math.max(0, Math.min(start.left + dx, right - minW));
                    width = right - left;
                }
                if (edge.includes('n')) {
                    top = Math.max(MENU_H, Math.min(start.top + dy, bottom - minH));
                    height = bottom - top;
                }

                // Inline px: positionWindow/maximize-restore read these back as strings
                windowElement.style.left = `${left}px`;
                windowElement.style.top = `${top}px`;
                windowElement.style.width = `${width}px`;
                windowElement.style.height = `${height}px`;
            });

            const end = (e) => {
                if (!start) return;
                start = null;
                windowElement.classList.remove('resizing');
                if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
            };
            handle.addEventListener('pointerup', end);
            handle.addEventListener('pointercancel', end);
        });
    }

    renderWork(windowElement) {
        const list = windowElement.querySelector('.work-list');
        if (!list) return;
        const projects = Array.isArray(window.PROJECTS) ? window.PROJECTS : [];
        const el = (tag, className, text) => {
            const node = document.createElement(tag);
            if (className) node.className = className;
            if (text !== undefined) node.textContent = text;
            return node;
        };
        const trackProjectLink = (a, slug, isLive) => {
            a.addEventListener('click', () => {
                window.Analytics?.track('select_content', {
                    content_type: isLive ? 'project_demo' : 'project_source',
                    item_id: slug,
                    project_slug: slug,
                    source_surface: 'work_window'
                });
            });
        };
        const link = (label, url, project, isLive) => {
            const a = el('a', 'work-link', label);
            a.href = url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.setAttribute('aria-label', `${label}: ${project.name}`);
            trackProjectLink(a, project.slug, isLive);
            return a;
        };

        list.replaceChildren();
        projects.forEach(project => {
            const row = el('li', 'work-row');

            const main = el('div', 'work-row-main');
            const live = safeUrl(project.live);
            const repo = safeUrl(project.repo);
            const home = live || repo;
            const heading = el('h2', 'work-name');
            if (home) {
                const a = el('a', '', project.name);
                a.href = home;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.setAttribute('aria-label', `${project.name}: open ${live ? 'live demo' : 'source on GitHub'}`);
                trackProjectLink(a, project.slug, Boolean(live));
                heading.append(a);
            } else {
                heading.textContent = project.name;
            }
            main.append(heading);
            main.append(el('p', 'work-summary', project.summary));
            if (project.stack && project.stack.length) {
                const tags = el('ul', 'tag-row work-stack');
                tags.setAttribute('aria-label', 'Stack');
                project.stack.forEach(t => tags.append(el('li', 'tag', t)));
                main.append(tags);
            }

            const links = el('div', 'work-links');
            if (live) links.append(link('Live demo', live, project, true));
            if (repo) links.append(link('Source', repo, project, false));
            const readme = el('button', 'work-link work-link--action', 'README');
            readme.type = 'button';
            readme.setAttribute('aria-label', `Read the ${project.name} README`);
            readme.addEventListener('click', () => this.openReadme(project.slug, { sourceSurface: 'work_window' }));
            links.append(readme);

            row.append(main, links);
            list.append(row);
        });
    }

    // ---- README window: one reused instance showing a project's GitHub README ----
    setupReadmeEvents(windowElement) {
        // In-page links (#section) scroll inside the window; they never change the page URL.
        windowElement.querySelector('.readme-body').addEventListener('click', (e) => {
            const a = e.target.closest && e.target.closest('a[href^="#"]');
            if (!a) return;
            e.preventDefault();
            let id = a.getAttribute('href').slice(1);
            try { id = decodeURIComponent(id); } catch { /* keep raw */ }
            const body = e.currentTarget;
            const target = [`user-content-${id}`, id]
                .map(candidate => body.querySelector(`[id="${CSS.escape(candidate)}"]`))
                .find(Boolean);
            if (target) target.scrollIntoView({ behavior: this.motionOK() ? 'smooth' : 'auto', block: 'start' });
        });

        // Attach once on the reused README window element so opening different READMEs never stacks listeners
        const gh = windowElement.querySelector('.readme-github');
        if (gh) {
            gh.addEventListener('click', () => {
                if (this.readmeSlug) {
                    window.Analytics?.track('select_content', {
                        content_type: 'project_source',
                        item_id: this.readmeSlug,
                        project_slug: this.readmeSlug,
                        source_surface: 'readme_footer'
                    });
                }
            });
        }
    }

    openReadme(slug, { auto = false, sourceSurface = 'work_window' } = {}) {
        const projects = Array.isArray(window.PROJECTS) ? window.PROJECTS : [];
        const project = projects.find(p => p.slug === slug);
        if (!project) return;

        this.readmeSlug = project.slug; // before openApp, so its syncUrl already writes ?readme=<slug>
        // README opens are reported as select_content below, so pass trigger: 'auto' to avoid a duplicate app_open
        this.openApp('readme', { auto, trigger: 'auto' });
        const win = this.windows.get('readme');
        if (!win) return;

        window.Analytics?.track('select_content', {
            content_type: 'project_readme',
            item_id: project.slug,
            project_slug: project.slug,
            source_surface: sourceSurface
        });

        const token = (this.readmeToken = (this.readmeToken || 0) + 1);
        const status = win.querySelector('.readme-status');
        const body = win.querySelector('.readme-body');
        const fallback = win.querySelector('.readme-fallback');
        const gh = win.querySelector('.readme-github');
        const scroller = win.querySelector('.window-content');

        win.querySelector('.window-title').textContent = `${project.slug}/README.md`;
        this.syncUrl();
        body.replaceChildren();
        fallback.replaceChildren();
        fallback.hidden = true;
        status.textContent = 'Loading README from GitHub\u2026';
        scroller.scrollTop = 0;

        const repo = safeUrl(project.repo);
        gh.hidden = !repo;
        if (repo) {
            gh.href = repo;
            gh.setAttribute('aria-label', `View ${project.name} on GitHub`);
        }

        const viewer = window.ReadmeViewer;
        const result = viewer ? viewer.load(project) : Promise.resolve({ ok: false, reason: 'error' });
        result.catch(() => ({ ok: false, reason: 'error' })).then((res) => {
            // Drop stale results: a newer request started, or the window was closed
            if (token !== this.readmeToken || this.windows.get('readme') !== win) return;

            if (res.ok) {
                status.textContent = '';
                body.append(res.fragment);
                return;
            }

            window.Analytics?.track('readme_load_error', {
                project_slug: project.slug,
                error_reason: res.reason || 'error'
            });
            status.textContent = README_FAILURES[res.reason] || README_FAILURES.default;
            const summary = document.createElement('p');
            summary.className = 'readme-summary';
            summary.textContent = project.summary || '';
            fallback.append(summary);
            if (Array.isArray(project.readme) && project.readme.length) {
                const list = document.createElement('ul');
                list.className = 'md-list';
                project.readme.forEach(line => {
                    const li = document.createElement('li');
                    li.textContent = line;
                    list.append(li);
                });
                fallback.append(list);
            }
            fallback.hidden = false;
        });
    }

    setupWelcomeEvents(windowElement) {
        windowElement.querySelectorAll('[data-open]').forEach(btn => {
            btn.addEventListener('click', () => {
                const target = btn.dataset.open;
                if (target) {
                    // keepSentinel: openApp right after decides about history itself
                    this.closeWindow('welcome', { keepSentinel: true });
                    this.openApp(target, { trigger: 'welcome_cta' });
                }
            });
        });
    }

    // Synchronous: the window is already in the DOM, so the engine is usable immediately.
    setupTerminalWithEngine(windowElement, initialPath) {
        const content = windowElement.querySelector('.window-content .terminal-content');
        if (!content || typeof TerminalEngine === 'undefined') return;

        const appName = windowElement.dataset.app;
        const terminal = new TerminalEngine();
        this.terminalEngines.set(appName, terminal);
        terminal.createTerminal(content, initialPath);

        // Startup transcript's neofetch comes from the engine, so the skills have one source (SKILLS)
        const neofetchSlot = content.querySelector('[data-startup="neofetch"]');
        if (neofetchSlot) neofetchSlot.innerHTML = terminal.neofetchCommand();

        if (content.querySelector('#terminal-typing')) {
            terminal.runTypingEffect('terminal-typing', window.TERMINAL_ABOUT_PHRASES);
        }

        // Clicking anywhere in the terminal (except links/buttons) focuses the prompt
        const focusInput = (e) => {
            if (e && e.target.closest && e.target.closest('a, button')) return;
            const input = content.querySelector('.terminal-input');
            if (input) {
                input.focus({ preventScroll: true });
                input.setSelectionRange(input.value.length, input.value.length);
            }
        };
        windowElement.addEventListener('click', focusInput);
        setTimeout(() => focusInput(), 50);
    }

    requestClose(appName, { restoreFocus = false } = {}) {
        const windowElement = this.windows.get(appName);
        if (!windowElement) return;
        // One close at a time; reopening the app during the animation clears the flag (cancelClose)
        if (windowElement.dataset.closing) return;
        const done = () => {
            // Skip if the close was cancelled by a reopen, or this element is no longer the app's window
            if (!windowElement.dataset.closing || this.windows.get(appName) !== windowElement) return;
            this.closeWindow(appName);
            if (restoreFocus) this.focusDockItem(appName);
        };
        windowElement.dataset.closing = '1';
        if (this.motionOK()) {
            const closing = this.animate(windowElement, [WINDOW_SHOWN, WINDOW_HIDDEN], 180, easeToken('--ease-accel', 'cubic-bezier(0.4, 0, 1, 1)'));
            // No fill: hold the end state inline so the window doesn't flash back before removal.
            // The running animation overrides this until it ends.
            windowElement.style.opacity = '0';
            closing.then(done);
        } else {
            done();
        }
    }

    // The app was reopened while its close animation was running: keep the window.
    // Clear the flag first, so the animation's completion (cancel resolves it too) does nothing.
    cancelClose(windowElement) {
        if (!windowElement.dataset.closing) return;
        delete windowElement.dataset.closing;
        windowElement.style.opacity = '';
        windowElement.getAnimations?.().forEach(animation => animation.cancel());
    }

    // keepSentinel: skip dropping the mobile Back sentinel (Back handler, Welcome buttons)
    closeWindow(appName, { keepSentinel = false } = {}) {
        const windowElement = this.windows.get(appName);
        if (!windowElement) return;

        windowElement.remove();
        this.terminalEngines.delete(appName);
        this.windows.delete(appName);
        if (appName === 'readme') this.readmeSlug = null;
        this.setDockState(appName, false);
        if (this.activeWindow === appName) this.focusTopWindow();
        if (!keepSentinel) this.dropSentinelIfIdle();
    }

    // Minimize hides the window; the dock keeps its running dot and restores it.
    minimizeWindow(appName) {
        const windowElement = this.windows.get(appName);
        if (!windowElement) return;
        windowElement.classList.add('minimized');
        if (this.activeWindow === appName) this.focusTopWindow();
        this.dropSentinelIfIdle();
        this.focusDockItem(appName);
    }

    restoreWindow(appName) {
        const windowElement = this.windows.get(appName);
        if (!windowElement) return;
        windowElement.classList.remove('minimized');
        if (this.motionOK()) {
            this.animate(windowElement, [WINDOW_HIDDEN, WINDOW_SHOWN], 200, easeToken('--ease-decel', 'cubic-bezier(0, 0, 0.2, 1)'));
        }
    }

    toggleMaximizeWindow(appName) {
        const windowElement = this.windows.get(appName);
        if (!windowElement || this.mobile.matches) return;

        const isMaximized = windowElement.classList.contains('maximized');
        let target;

        if (!isMaximized) {
            windowElement.dataset.originalLeft = windowElement.style.left;
            windowElement.dataset.originalTop = windowElement.style.top;
            windowElement.dataset.originalWidth = windowElement.style.width;
            windowElement.dataset.originalHeight = windowElement.style.height;
            target = this.maximizedRect();
        } else {
            // The viewport may have changed while maximized: restore into the current desktop
            const d = windowElement.dataset;
            const r = this.clampRect({
                left: parseFloat(d.originalLeft), top: parseFloat(d.originalTop),
                width: parseFloat(d.originalWidth), height: parseFloat(d.originalHeight)
            });
            target = { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` };
        }

        // Start from what is on screen now (computed, so a running maximize is picked up mid-way)
        const cs = getComputedStyle(windowElement);
        const from = { left: cs.left, top: cs.top, width: cs.width, height: cs.height };

        windowElement.classList.toggle('maximized', !isMaximized);
        // Inline px stay the source of truth (resize handles, clampWindow and restore read them back),
        // so set the end state first and only animate the visual path to it.
        Object.assign(windowElement.style, target);
        // A later animation overrides an earlier one, so a double click needs no cancel bookkeeping
        if (this.motionOK()) {
            this.animate(windowElement, [from, target], 300, easeToken('--ease-decel', 'cubic-bezier(0, 0, 0.2, 1)'));
        }
    }

    focusWindow(appName, { keepFocus = false } = {}) {
        const windowElement = this.windows.get(appName);
        if (!windowElement) return;

        windowElement.style.zIndex = ++this.zIndex;
        this.activeWindow = appName;
        this.windows.forEach((el, name) => el.classList.toggle('is-active', name === appName));

        this.syncUrl();

        if (keepFocus) return;
        const input = windowElement.querySelector('.terminal-input');
        setTimeout(() => (input || windowElement).focus({ preventScroll: true }), 10);
    }

    // After a close/minimize, the highest visible window becomes active
    focusTopWindow() {
        let top = null;
        let topZ = -1;
        this.windows.forEach((el, name) => {
            const z = parseInt(el.style.zIndex, 10) || 0;
            if (!el.classList.contains('minimized') && z > topZ) {
                top = name;
                topZ = z;
            }
        });
        this.activeWindow = null;
        this.windows.forEach(el => el.classList.remove('is-active'));
        if (top) {
            this.activeWindow = top;
            this.windows.get(top).classList.add('is-active');
        }
        this.syncUrl();
    }

    // ---- URL and history ----
    // Desktop: the query mirrors the active window via replaceState only, so history never grows.
    // Mobile (<=768px): at most one sentinel entry ({ nz: 1 }) sits on top while a window is
    // visible, so the Back button closes the active sheet instead of leaving the site.
    // Every history call is wrapped: they throw in some sandboxed and file:// contexts.

    // Load-time deep links: ?readme=<slug> (validated by openReadme) or ?open=<app>
    openFromUrl() {
        const params = new URLSearchParams(window.location.search);
        const readme = params.get('readme');
        const open = params.get('open');
        if (readme) this.openReadme(readme, { auto: true, sourceSurface: 'deep_link' });
        else if (open && open !== 'readme') this.openApp(open, { auto: true, trigger: 'deep_link' });
        this.syncUrl(); // an unknown slug or app falls back to the bare path
    }

    urlForState() {
        const params = new URLSearchParams(window.location.search);
        params.delete('open');
        params.delete('readme');
        const app = this.activeWindow;
        if (app === 'readme' && this.readmeSlug) params.set('readme', this.readmeSlug);
        else if (app === 'projects') params.set('open', 'work');
        else if (app === 'about' || app === 'terminal' || app === 'contact') params.set('open', app);
        const query = params.toString();
        return `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
    }

    syncUrl() {
        try {
            const url = this.urlForState();
            const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
            if (url !== current) history.replaceState(history.state, '', url);
        } catch { /* history unavailable */ }
    }

    hasVisibleWindows() {
        for (const el of this.windows.values()) {
            if (!el.classList.contains('minimized')) return true;
        }
        return false;
    }

    // User-initiated opens only (never at load), mobile only, and never stacked
    pushSentinel() {
        if (!this.mobile.matches) return;
        try {
            if (history.state && history.state.nz) return;
            history.pushState({ nz: 1 }, '', this.urlForState());
        } catch { /* history unavailable */ }
    }

    // The last visible window went away through the UI: remove our sentinel so Back leaves the site.
    // ignorePop makes the handler skip the popstate this back() causes; the guard also stops a
    // second close (e.g. Esc twice during the close animation) from going back two entries.
    dropSentinelIfIdle() {
        if (this.ignorePop || this.hasVisibleWindows()) return;
        try {
            if (!(history.state && history.state.nz)) return;
            this.ignorePop = true;
            history.back();
        } catch {
            this.ignorePop = false;
        }
    }

    onPopState(e) {
        if (this.ignorePop) {
            // Our own back(). A window may have opened before it landed (back() is async and
            // openApp saw the old sentinel), so restore the invariant for the current state.
            this.ignorePop = false;
            this.syncUrl();
            if (this.hasVisibleWindows()) this.returnToSentinel();
            return;
        }
        // Forward onto a sentinel entry: nothing to close
        if (e.state && e.state.nz) {
            this.syncUrl();
            return;
        }
        // Back from the sentinel: close the active sheet without animation
        const name = this.activeWindow;
        if (!name) return;
        this.closeWindow(name, { keepSentinel: true }); // focusTopWindow syncs the URL
        if (this.hasVisibleWindows()) this.returnToSentinel();
    }

    // Step back onto the sentinel we just left. forward() reuses the existing entry, so no entry
    // is added without a user gesture (browsers may skip script-added entries on Back).
    // It lands as a popstate with { nz: 1 }, which only syncs the URL.
    returnToSentinel() {
        try { history.forward(); } catch { /* history unavailable */ }
    }

    setDockState(appName, running) {
        if (appName === 'readme') this.setTransientDockItem(appName, running);
        const dockItem = document.querySelector(`.dock-item[data-app="${appName}"]`);
        if (!dockItem) return;
        dockItem.classList.toggle('active', running);
        // The running dot is visual only; say it to assistive tech too
        const label = dockItem.querySelector('.dock-label');
        if (running && label) dockItem.setAttribute('aria-label', `${label.textContent}, open`);
        else dockItem.removeAttribute('aria-label');
    }

    // README has no fixed dock item: one exists (after a divider) only while its window is open,
    // so a minimized README can always be restored. Static markup only; clicks are delegated on .dock.
    setTransientDockItem(appName, present) {
        const dock = document.querySelector('.dock');
        if (!dock) return;
        const existing = dock.querySelector(`.dock-item--transient[data-app="${appName}"]`);
        if (!present) {
            if (existing) existing.remove();
            if (!dock.querySelector('.dock-item--transient')) {
                const divider = dock.querySelector('.dock-divider');
                if (divider) divider.remove();
            }
            return;
        }
        if (existing) return;

        if (!dock.querySelector('.dock-divider')) {
            const divider = document.createElement('div');
            divider.className = 'dock-divider';
            divider.setAttribute('aria-hidden', 'true');
            dock.append(divider);
        }

        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'dock-item dock-item--transient';
        item.dataset.app = appName;

        // Document icon, same shape as the resume link icon
        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.5');
        const page = document.createElementNS(SVG_NS, 'path');
        page.setAttribute('d', 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z');
        const fold = document.createElementNS(SVG_NS, 'polyline');
        fold.setAttribute('points', '14 2 14 8 20 8');
        const lines = document.createElementNS(SVG_NS, 'path');
        lines.setAttribute('d', 'M8 13h8M8 17h5');
        svg.append(page, fold, lines);

        const label = document.createElement('span');
        label.className = 'dock-label';
        label.textContent = 'README';

        item.append(svg, label);
        dock.append(item);
    }

    // Falls back to the window that is now active, then the first dock item, so focus never
    // drops to <body> when the closed app had no dock item (Welcome) or lost it (README)
    focusDockItem(appName) {
        const dockItem = document.querySelector(`.dock-item[data-app="${appName}"]`)
            || (this.activeWindow && this.windows.get(this.activeWindow))
            || document.querySelector('.dock-item');
        if (dockItem) dockItem.focus({ preventScroll: true });
    }
}

document.addEventListener('DOMContentLoaded', () => {
    window.macOS = new MacOSInterface();
    window.macOS.openFromUrl();
});
