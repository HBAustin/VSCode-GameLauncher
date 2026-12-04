const { ipcRenderer, webFrame } = require('electron');
const fs = require('fs');

// --- System Platform Tagging for CSS Glass & Titlebar Offsets ---
if (process.platform === 'darwin') {
    document.body.classList.add('is-mac');
} else if (process.platform === 'win32') {
    document.body.classList.add('is-win');
}

const library = document.getElementById('library');
const contentWrapper = document.getElementById('contentWrapper');
const fullScreenBtn = document.getElementById('fullScreenBtn');
const sortSelect = document.getElementById('sortSelect');
const fullscreenSortSelect = document.getElementById('dpFullscreenSort');
const librarySearch = document.getElementById('librarySearch'); 
const addBtn = document.getElementById('addBtn');

let SAVE_PATH = null;
let currentWindowMaterial = null;

let gameData = {};
let sortedIds = [];
let currentEditingId = null;
let pendingAddGamePath = null;
const iconCache = {}; 

let viewMode = (() => {
    try { return localStorage.getItem('hb-library-layout') === 'list' ? 'list' : 'grid'; }
    catch (_) { return 'grid'; }
})();
document.documentElement.dataset.libraryLayout = viewMode;
let selectedListId = null;
let isFullScreenPreviewActive = false;
let heroImageRequestId = 0;
let steamMediaRequestId = 0;

let isControllerMode = false;
let currentZone = 'library'; 
let focusIndex = 0;
let headerFocusIndex = 0;
let modalFocusIndex = 0;
let customizeActionMode = false;
let customizeActionIndex = 0;
let renameFocusIndex = 0;
let dashFocusIndex = 0;
let lastMoveTime = 0;
let lastButtonState = new Array(20).fill(false);
let lastActiveGamepadIndex = null;
let isWindowFocused = document.hasFocus();
let blockGamepadUntilNeutral = false;
let lastControllerScrollAt = 0;
let controllerLibraryScrollRemainder = 0;
let fullscreenComboStartedAt = 0;
let fullscreenComboTriggered = false;
let controllerMenuReturnZone = 'header';
let controllerMenuFocusIndex = 0;
let launchOptionsReturnZone = 'library';
let launchOptionsFocusIndex = 0;
let steamInstallStates = {};
const libraryFilter = (() => {
    try { return localStorage.getItem('hb-library-filter') === 'installed' ? 'installed' : 'all'; }
    catch (_) { return 'all'; }
})();
document.documentElement.dataset.libraryFilter = libraryFilter;
const libraryView = (() => {
    try {
        const saved = localStorage.getItem('hb-library-view');
        return ['all', 'favorites', 'recent'].includes(saved) ? saved : 'all';
    } catch (_) {
        return 'all';
    }
})();
document.documentElement.dataset.libraryView = libraryView;

function steamAppIdForGame(game) {
    if (!game) return '';
    const pathMatch = String(game.path || '').match(/^steam:\/\/(?:rungameid|run)\/(\d+)/i);
    const appId = game.steamAppId || game.steamMedia?.appId || game.launch?.steamAppId || pathMatch?.[1] || '';
    return /^\d+$/.test(String(appId)) ? String(appId) : '';
}

function isSteamOwnedGame(game) {
    return !!game && (!!game.steamOwned || String(game.source || '').toLowerCase() === 'steam'
        || /^steam:\/\/(?:rungameid|run)\//i.test(String(game.path || ''))
        || (game.steamMedia?.appId && /[\\/]steamapps[\\/]common[\\/]/i.test(String(game.path || ''))));
}

function gameLauncher(game) {
    const source = String(game?.source || '').trim().toLowerCase();
    if (game?.epicLibrarySynced || source === 'epic' || String(game?.path || '').startsWith('epic://')) return 'epic';
    if (isSteamOwnedGame(game) || source === 'steam') return 'steam';
    if (source === 'gog') return 'gog';
    return 'other';
}

function isGameInstalled(game) {
    const appId = steamAppIdForGame(game);
    if (appId && isSteamOwnedGame(game)) return steamInstallStates[appId]?.installed === true;
    if (game?.epicLibrarySynced) return game.epicInstalled === true;

    const target = String(game?.folder || game?.path || '');
    if (!target) return false;
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(target)) return true;
    try { return fs.existsSync(target); }
    catch (error) {
        console.warn(`Could not check installation for "${game.name}":`, error);
        return false;
    }
}

function matchesLibraryFilters(game, query, installedOnly, launcherFilter, view) {
    return (!query || String(game?.name || '').toLowerCase().includes(query))
        && (!installedOnly || isGameInstalled(game))
        && (launcherFilter === 'all' || gameLauncher(game) === launcherFilter)
        && (view !== 'favorites' || !!game?.favorite)
        && (view !== 'recent' || Number(game?.lastPlayed) > 0);
}

function updatePlayButton(game) {
    const button = document.getElementById('dpPlayBtn');
    if (!button) return;
    const label = button.querySelector('span:last-child');
    if (game?.epicLibrarySynced) {
        if (label) label.textContent = game.epicInstalling ? 'INSTALLING' : game.epicInstalled ? 'PLAY' : 'INSTALL';
        button.disabled = !!game.epicInstalling;
        return;
    }
    const appId = steamAppIdForGame(game);
    if (!appId || !isSteamOwnedGame(game)) {
        if (label) label.textContent = 'PLAY';
        button.disabled = false;
        return;
    }

    const state = steamInstallStates[appId];
    if (state?.installed) {
        if (label) label.textContent = 'PLAY';
        button.disabled = false;
    } else if (state?.present) {
        if (label) label.textContent = 'INSTALLING';
        button.disabled = true;
    } else {
        if (label) label.textContent = 'INSTALL';
        button.disabled = false;
    }
}

function ensureSelectedGameVisible() {
    if (selectedListId && sortedIds.includes(selectedListId)) {
        const selectedCard = document.getElementById(selectedListId);
        if (selectedCard?.getClientRects().length) {
            selectedCard.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
        return;
    }
    if (!selectedListId) return;
    if (sortedIds.length) {
        selectListItem(sortedIds[0]);
    } else {
        selectedListId = null;
        localStorage.removeItem('hb-last-selected');
        document.dispatchEvent(new Event('hb-game-selected'));
        document.getElementById('dp-content-state').style.display = 'none';
        document.getElementById('dp-empty-state').style.display = 'flex';
    }
}

document.addEventListener('hb-steam-status-updated', (event) => {
    steamInstallStates = event.detail || {};
    if (document.documentElement.dataset.libraryFilter === 'installed') {
        renderLibrary();
        ensureSelectedGameVisible();
    } else {
        Object.keys(gameData).forEach((id) => {
            const card = document.getElementById(id);
            if (card) card.classList.toggle('not-installed', !isGameInstalled(gameData[id]));
        });
    }
    if (selectedListId && gameData[selectedListId]) updatePlayButton(gameData[selectedListId]);
});
ipcRenderer.on('epic-game-action-result', (event, detail) => {
    document.dispatchEvent(new CustomEvent('epic-game-action-result', { detail }));
});

document.addEventListener('hb-library-filter-changed', () => {
    renderLibrary();
    ensureSelectedGameVisible();
});

document.addEventListener('epic-game-action-result', (event) => {
    const { action, appName, success, error } = event.detail || {};
    const game = Object.values(gameData).find(item => item?.epicAppName === appName);
    if (game) {
        game.epicInstalling = false;
        if (action === 'install' && success) game.epicInstalled = true;
        saveToDisk();
        renderLibrary();
        ensureSelectedGameVisible();
        if (selectedListId && gameData[selectedListId]) updatePlayButton(gameData[selectedListId]);
    }
    const status = document.getElementById('epicSyncStatus');
    if (!success) {
        console.error(`Epic ${action || 'game'} action failed:`, error);
        if (status) status.textContent = error || `Epic ${action || 'game'} action failed.`;
        alert(error || `Epic ${action || 'game'} action failed.`);
        return;
    }
    if (status) status.textContent = action === 'install' ? 'Epic installation finished.' : 'Epic game launched.';
});

function normalizeSteamName(name) {
    return String(name || '').replace(/[\u2122\u00ae\u00a9]/g, '').normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '')
        .replace(/(deluxeedition|standardedition|ultimateedition|completeedition|gameoftheyearedition|goty)$/, '');
}

function mergeSteamLibrary(games) {
    const byAppId = new Map();
    const byName = new Map();
    for (const [id, game] of Object.entries(gameData)) {
        const appId = steamAppIdForGame(game);
        if (appId && !byAppId.has(appId)) byAppId.set(appId, id);
        const name = normalizeSteamName(game?.name);
        if (name && !byName.has(name)) byName.set(name, id);
    }

    let added = 0;
    let linked = 0;
    const addedIds = [];
    for (const steamGame of games) {
        const appId = String(steamGame.appId);
        const gameName = String(steamGame.name || '').trim();
        if (!/^\d+$/.test(appId) || !gameName) continue;

        const titleMatchId = byName.get(normalizeSteamName(gameName));
        const titleMatch = gameData[titleMatchId];
        const titleMatchAppId = steamAppIdForGame(titleMatch);
        const foreignStore = titleMatch && titleMatch.source
            && String(titleMatch.source).toLowerCase() !== 'steam';
        const existingId = byAppId.get(appId)
            || (titleMatchId && !foreignStore && (!titleMatchAppId || titleMatchAppId === appId) ? titleMatchId : null);
        if (existingId) {
            const existing = gameData[existingId];
            existing.steamAppId = appId;
            existing.steamOwned = true;
            existing.steamLibrarySynced = true;
            existing.source ||= 'Steam';
            existing.path ||= `steam://rungameid/${appId}`;
            existing.cover ||= `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/library_600x900.jpg`;
            existing.background ||= `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/header.jpg`;
            if (!existing.icon && steamGame.iconHash) {
                existing.icon = `https://media.steampowered.com/steamcommunity/public/images/apps/${appId}/${steamGame.iconHash}.jpg`;
            }
            byAppId.set(appId, existingId);
            byName.set(normalizeSteamName(gameName), existingId);
            linked++;
            continue;
        }

        let id = `steam-${appId}`;
        let suffix = 1;
        while (Object.prototype.hasOwnProperty.call(gameData, id)) id = `steam-${appId}-${suffix++}`;
        gameData[id] = {
            name: gameName,
            path: `steam://rungameid/${appId}`,
            source: 'Steam',
            steamAppId: appId,
            steamOwned: true,
            steamLibrarySynced: true,
            cover: `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/library_600x900.jpg`,
            background: `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/header.jpg`,
            icon: steamGame.iconHash
                ? `https://media.steampowered.com/steamcommunity/public/images/apps/${appId}/${steamGame.iconHash}.jpg`
                : ''
        };
        byAppId.set(appId, id);
        byName.set(normalizeSteamName(gameName), id);
        addedIds.push(id);
        added++;
    }
    saveToDisk();
    renderLibrary();
    const newSelectionId = addedIds.slice().reverse().find(id => sortedIds.includes(id));
    const nextSelectionId = newSelectionId || (sortedIds.includes(selectedListId) ? selectedListId : null);
    if (nextSelectionId) selectListItem(nextSelectionId);
    document.dispatchEvent(new Event('hb-library-loaded'));
    return { added, linked };
}

function mergeEpicLibrary(games) {
    const byAppName = new Map();
    const byName = new Map();
    for (const [id, game] of Object.entries(gameData)) {
        if (game?.epicAppName) byAppName.set(game.epicAppName.toLowerCase(), id);
        else if (String(game?.source || '').toLowerCase() === 'epic' && !game.epicLibrarySynced) {
            const name = normalizeSteamName(game.name);
            if (name && !byName.has(name)) byName.set(name, id);
        }
    }

    let added = 0;
    let linked = 0;
    for (const epicGame of games) {
        const appName = String(epicGame.appName || '');
        const name = String(epicGame.name || '').trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(appName) || !name) continue;

        const nameKey = normalizeSteamName(name);
        const existingId = byAppName.get(appName.toLowerCase()) || byName.get(nameKey);
        if (existingId) {
            const existing = gameData[existingId];
            byName.delete(nameKey);
            existing.epicAppName = appName;
            existing.epicLibrarySynced = true;
            existing.epicInstalled = !!epicGame.installed;
            existing.epicInstalling = !epicGame.installed && !!existing.epicInstalling;
            existing.epicNamespace = epicGame.namespace || existing.epicNamespace || '';
            existing.epicCatalogItemId = epicGame.catalogItemId || existing.epicCatalogItemId || '';
            existing.source = 'Epic';
            existing.path = `epic://app/${encodeURIComponent(appName)}`;
            existing.cover ||= epicGame.cover || '';
            existing.background ||= epicGame.background || '';
            byAppName.set(appName.toLowerCase(), existingId);
            linked++;
            continue;
        }

        let id = `epic-${appName}`;
        let suffix = 1;
        while (Object.prototype.hasOwnProperty.call(gameData, id)) id = `epic-${appName}-${suffix++}`;
        gameData[id] = {
            name,
            path: `epic://app/${encodeURIComponent(appName)}`,
            source: 'Epic',
            epicAppName: appName,
            epicLibrarySynced: true,
            epicInstalled: !!epicGame.installed,
            epicNamespace: epicGame.namespace || '',
            epicCatalogItemId: epicGame.catalogItemId || '',
            cover: epicGame.cover || '',
            background: epicGame.background || '',
            icon: ''
        };
        byAppName.set(appName.toLowerCase(), id);
        added++;
    }
    saveToDisk();
    renderLibrary();
    if (selectedListId && gameData[selectedListId]) selectListItem(selectedListId);
    document.dispatchEvent(new Event('hb-library-loaded'));
    return { added, linked };
}

async function loadLibrary() {
    try {
        SAVE_PATH = await ipcRenderer.invoke('get-user-data-path');
        if (!SAVE_PATH || !fs.existsSync(SAVE_PATH)) return;

        const parsed = JSON.parse(fs.readFileSync(SAVE_PATH, 'utf-8'));
        if (parsed.gameData) {
            gameData = parsed.gameData;
        } else {
            gameData = parsed;
            if (gameData.gameData) delete gameData.gameData;
        }
        Object.values(gameData).forEach(d => {
            if (d && typeof d === 'object') {
                const appId = steamAppIdForGame(d);
                if (appId && (d.steamOwned || String(d.source || '').toLowerCase() === 'steam'
                    || /^steam:\/\/(?:rungameid|run)\//i.test(String(d.path || '')))) d.steamAppId = appId;
                d.favorite ??= false;
                d.background ??= '';
                d.icon ??= '';
                d.logo ??= '';
                d.lastPlayed ??= 0;
                d.heroLogoScale ??= 100;
                d.heroLogoPosition ??= 'bottom-left';
                d.heroLogoX ??= 50;
                d.heroLogoY ??= 50;
                d.heroLogoSnapToGrid ??= false;
            }
        });
    } catch (e) {
        console.error('Error loading data file:', e);
    } finally {
        renderLibrary();
        document.dispatchEvent(new Event('hb-library-loaded'));
    }
}

const saveToDisk = () => { 
    if (!SAVE_PATH) return;
    fs.writeFileSync(SAVE_PATH, JSON.stringify(gameData, null, 2), 'utf-8');
};

function getArtworkPathsInUse(excludeId = null) {
    return Object.entries(gameData)
        .filter(([id]) => id !== excludeId)
        .flatMap(([, game]) => [game.cover, game.icon, game.background, game.logo])
        .filter(Boolean);
}

function artworkUrl(assetPath, refresh = false) {
    const value = String(assetPath || '');
    const remoteArtwork = /^https:\/\/(?:cdn\.akamai\.steamstatic\.com\/steam\/apps\/\d+\/(?:library_600x900\.jpg|header\.jpg)|media\.steampowered\.com\/steamcommunity\/public\/images\/apps\/\d+\/[a-f0-9]+\.jpg|(?:[a-z0-9-]+\.)*(?:epicgames\.com|unrealengine\.com)\/[^\s"'<>]+)$/i;
    if (remoteArtwork.test(value)) return value;
    return `local-image://asset?path=${encodeURIComponent(value)}${refresh ? `&t=${Date.now()}` : ''}`;
}

const coverObserver = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => {
        entries.forEach(({ target, isIntersecting }) => {
            const imagePath = target.dataset.coverPath;
            if (!isIntersecting || !target.isConnected || !imagePath) return;
            target.style.backgroundImage = `url('${artworkUrl(imagePath, true)}')`;
            coverObserver.unobserve(target);
        });
    }, { root: library, rootMargin: '180px' })
    : null;

let currentSettings = { theme: 'dark', steamGridApiKey: '', customColors: {}, customFonts: {}, customLayout: {} };
let settingsSaveTimer = null;

function ensureSettingsDefaults(settings) {
    if (!settings || typeof settings !== 'object') settings = {};
    settings.theme ??= 'dark';
    settings.steamGridApiKey ??= '';
    settings.customColors = settings.customColors || {};
    settings.customFonts = settings.customFonts || {};
    settings.customLayout = settings.customLayout || {};
    settings.steamLibrary = settings.steamLibrary || {};
    settings.epicLibrary = settings.epicLibrary || {};
    settings.steamLibrary.steamId ??= '';
    settings.steamLibrary.apiKey ??= '';
    settings.steamLibrary.includePlayedFreeGames ??= true;
    settings.epicLibrary.legendaryPath ??= '';
    settings.customColors.background ??= getComputedStyle(document.documentElement).getPropertyValue('--bg') || 'rgba(12, 12, 12, 0.65)';
    settings.customColors.surface ??= getComputedStyle(document.documentElement).getPropertyValue('--card-bg') || 'rgba(255, 255, 255, 0.05)';
    settings.customColors.text ??= getComputedStyle(document.documentElement).getPropertyValue('--text') || '#ffffff';
    settings.customColors.accent ??= getComputedStyle(document.documentElement).getPropertyValue('--accent') || '#fc9677';
    settings.customFonts.family ??= document.body.style.fontFamily || '';
    settings.customFonts.sizeBase ??= document.body.style.fontSize || '';
    settings.customLayout.customScaleEnabled ??= false;
    settings.customLayout.customScale ??= 100;
    settings.customLayout.useLogoOnHero ??= true;
    settings.customLayout.fpsOverlayEnabled ??= false;
    settings.customLayout.presentMonPath ??= '';
    return settings;
}

async function loadSettings() {
    try {
        const loaded = (await ipcRenderer.invoke('get-settings')) || {};
        const preset = await ipcRenderer.invoke('get-theme-preset', loaded.theme || 'dark');
        if (loaded.theme === 'custom') {
            loaded.customColors = { ...(preset.colors || {}), ...(loaded.customColors || {}) };
            loaded.customFonts = { ...(preset.fonts || {}), ...(loaded.customFonts || {}) };
        } else {
            loaded.customColors = { ...(preset.colors || {}) };
            loaded.customFonts = { ...(preset.fonts || {}) };
        }
        currentSettings = ensureSettingsDefaults(loaded);
        applySettings(currentSettings);
        updateColorInputs(); // Populate DOM input fields upon initial load
    } catch (err) {
        console.error('Error loading settings:', err);
        currentSettings = ensureSettingsDefaults(currentSettings);
        applySettings(currentSettings);
        updateColorInputs(); // Populate DOM input fields using defaults if load fails
    }
}

function getAccentTextColor(accentCss) {
    return getLuminance(parseColor(accentCss)) > 0.179 ? '#111111' : '#ffffff';
}

const applySettings = (settings) => {
    const root = document.documentElement;
    const colors = settings.customColors || {};
    
    if (colors.background) root.style.setProperty('--bg', colors.background);

    if (colors.surface) root.style.setProperty('--card-bg', colors.surface);
    if (colors.text) root.style.setProperty('--text', colors.text);
    if (colors.accent) root.style.setProperty('--accent', colors.accent);
    root.style.setProperty('--accent-contrast', getAccentTextColor(colors.accent || getComputedStyle(root).getPropertyValue('--accent').trim()));

    const isAcrylicTheme = settings.theme === 'liquidGlass';
    document.body.classList.toggle('windows-acrylic-theme', isAcrylicTheme);
    const windowMaterial = isAcrylicTheme ? 'acrylic' : 'none';
    if (currentWindowMaterial !== windowMaterial) {
        currentWindowMaterial = windowMaterial;
        ipcRenderer.send('set-window-material', windowMaterial);
    }
    
    const fonts = settings.customFonts || {};
    if (fonts.sizeBase) document.body.style.fontSize = fonts.sizeBase;
    if (fonts.family) document.body.style.fontFamily = fonts.family;
    
    const layout = settings.customLayout || {};
    const customScale = Math.max(75, Math.min(200, Number(layout.customScale) || 100));
    try {
        webFrame.setZoomFactor(layout.customScaleEnabled ? customScale / 100 : 1);
    } catch (e) { console.error('Error applying interface scale:', e); }
    applyHeroLogoSettings();

    try {
        const headerColor = (colors.text || getComputedStyle(root).getPropertyValue('--text') || '#ffffff').trim();
        // Text colours are applied by CSS from this variable (see the "Theme text colour" block in index.html),
        // not as inline styles on every element. Buttons filled with the accent colour keep --accent-contrast.
        root.style.setProperty('--header-text', headerColor);
        root.style.setProperty('--stroke', 'color-mix(in srgb, var(--text) 9%, transparent)');
        root.style.setProperty('--stroke-strong', 'color-mix(in srgb, var(--text) 18%, transparent)');
        root.style.setProperty('--card-bg-hover', 'color-mix(in srgb, var(--card-bg) 88%, var(--text) 12%)');
    } catch (e) { console.error('Error computing derived theme colors:', e); }
    document.dispatchEvent(new Event('hb-settings-applied'));
};

// --- Colour helpers (accept hex, rgb(a), hsl and named colours) ---
const colorCanvasContext = (() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    return canvas.getContext('2d', { willReadFrequently: true });
})();

// Resolve any CSS colour to {r,g,b}. Translucent colours are composited over the dark window base,
// so rgba(255,255,255,0.05) reads as "dark surface" instead of "white".
function parseColor(css, base = [18, 18, 20]) {
    const ctx = colorCanvasContext;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = `rgb(${base.join(',')})`;
    ctx.fillRect(0, 0, 1, 1);
    ctx.fillStyle = String(css || '').trim(); // an invalid value is ignored, leaving the base colour
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return { r, g, b };
}

function getLuminance({ r, g, b }) {
    const [lr, lg, lb] = [r, g, b].map((v) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
}

let activeSettingsTab = 'appearance';
let settingsFocusIndex = 0;
let settingsFocusedElement = null;

function getSettingsFocusableElements() {
    return Array.from(document.querySelectorAll(
        '#settingsModal button:not([disabled]), #settingsModal a[href], #settingsModal summary, #settingsModal input:not([disabled])'
    )).filter((element) => element.getClientRects().length > 0 && !element.closest('[hidden]'));
}

function keepSettingsFocusInView(focusTarget) {
    const scrollContainer = focusTarget.closest('.settings-panels, .settings-tabs');
    if (!scrollContainer) return;

    const containerRect = scrollContainer.getBoundingClientRect();
    const targetRect = focusTarget.getBoundingClientRect();
    const inset = 12;
    if (targetRect.top < containerRect.top + inset) {
        scrollContainer.scrollTop -= containerRect.top + inset - targetRect.top;
    } else if (targetRect.bottom > containerRect.bottom - inset) {
        scrollContainer.scrollTop += targetRect.bottom - containerRect.bottom + inset;
    }
    if (targetRect.left < containerRect.left + inset) {
        scrollContainer.scrollLeft -= containerRect.left + inset - targetRect.left;
    } else if (targetRect.right > containerRect.right - inset) {
        scrollContainer.scrollLeft += targetRect.right - containerRect.right + inset;
    }
}

function applySettingsFocus() {
    const elements = getSettingsFocusableElements();
    if (!elements.length) return;
    settingsFocusIndex = Math.max(0, Math.min(settingsFocusIndex, elements.length - 1));
    document.querySelectorAll('#settingsModal .settings-focused').forEach((element) => element.classList.remove('settings-focused'));
    settingsFocusedElement = elements[settingsFocusIndex];
    const focusTarget = settingsFocusedElement.closest('.settings-toggle, .settings-color-field') || settingsFocusedElement;
    focusTarget.classList.add('settings-focused');
    keepSettingsFocusInView(focusTarget);
}

function moveSettingsFocus(horizontal, vertical) {
    const elements = getSettingsFocusableElements();
    if (!elements.length) return;
    const currentIndex = elements.indexOf(settingsFocusedElement);
    if (currentIndex < 0) {
        settingsFocusIndex = 0;
        applySettingsFocus();
        return;
    }

    const current = elements[currentIndex];
    if (horizontal && current.matches('#themePresets .theme-option')) {
        const currentRect = current.getBoundingClientRect();
        const currentX = currentRect.left + currentRect.width / 2;
        const currentY = currentRect.top + currentRect.height / 2;
        const sameRow = elements.filter((element) => {
            if (!element.matches('#themePresets .theme-option') || element === current) return false;
            const rect = element.getBoundingClientRect();
            const centerY = rect.top + rect.height / 2;
            return Math.abs(centerY - currentY) <= Math.max(currentRect.height, rect.height) * 0.55;
        });
        const neighbor = sameRow
            .map((element) => ({
                element,
                distance: (element.getBoundingClientRect().left + element.getBoundingClientRect().width / 2 - currentX) * horizontal
            }))
            .filter((candidate) => candidate.distance > 0)
            .sort((a, b) => a.distance - b.distance)[0];
        if (neighbor) {
            settingsFocusIndex = elements.indexOf(neighbor.element);
            applySettingsFocus();
        }
        return;
    }
    if (horizontal && current.type === 'range' && !current.disabled) {
        const step = Number(current.step) || 1;
        current.value = String(Math.max(Number(current.min), Math.min(Number(current.max), Number(current.value) + horizontal * step)));
        current.dispatchEvent(new Event('input', { bubbles: true }));
        current.dispatchEvent(new Event('change', { bubbles: true }));
        return;
    }

    const currentRect = current.getBoundingClientRect();
    const currentX = currentRect.left + currentRect.width / 2;
    const currentY = currentRect.top + currentRect.height / 2;
    let nextIndex = currentIndex;
    let bestScore = Infinity;
    elements.forEach((element, index) => {
        if (index === currentIndex) return;
        const rect = element.getBoundingClientRect();
        const deltaX = rect.left + rect.width / 2 - currentX;
        const deltaY = rect.top + rect.height / 2 - currentY;
        const primary = horizontal ? deltaX * horizontal : deltaY * vertical;
        if (primary <= 0) return;
        const perpendicular = horizontal ? Math.abs(deltaY) : Math.abs(deltaX);
        const score = primary + perpendicular * 1.5;
        if (score < bestScore) {
            bestScore = score;
            nextIndex = index;
        }
    });
    if (nextIndex !== currentIndex) {
        settingsFocusIndex = nextIndex;
        applySettingsFocus();
    }
}

function activateSettingsTab(tabName) {
    activeSettingsTab = tabName;
    document.querySelectorAll('.settings-tab').forEach((tab) => {
        const isActive = tab.dataset.settingsTab === tabName;
        tab.classList.toggle('active', isActive);
        tab.setAttribute('aria-selected', String(isActive));
        tab.tabIndex = isActive ? 0 : -1;
    });
    document.querySelectorAll('.settings-panel').forEach((panel) => {
        panel.hidden = panel.dataset.settingsPanel !== tabName;
    });
    if (currentZone === 'settingsModal' && isControllerMode) requestAnimationFrame(applySettingsFocus);
}

function activateThemeMode(mode, focusButton = null) {
    const activeMode = mode === 'themes' ? 'themes' : 'custom';
    document.querySelectorAll('.settings-mode-option').forEach((button) => {
        const isActive = button.dataset.themeMode === activeMode;
        button.classList.toggle('active', isActive);
        button.setAttribute('aria-selected', String(isActive));
    });
    document.querySelectorAll('[data-theme-view]').forEach((view) => {
        view.hidden = view.dataset.themeView !== activeMode;
    });
    if (activeMode === 'custom') currentSettings.theme = 'custom';

    if (currentZone === 'settingsModal' && isControllerMode) {
        requestAnimationFrame(() => {
            const elements = getSettingsFocusableElements();
            const target = focusButton || document.querySelector(`[data-theme-mode="${activeMode}"]`);
            const targetIndex = elements.indexOf(target);
            if (targetIndex >= 0) settingsFocusIndex = targetIndex;
            applySettingsFocus();
        });
    }
}

document.querySelectorAll('.settings-mode-option').forEach((button) => {
    button.addEventListener('click', () => {
        activateThemeMode(button.dataset.themeMode, button);
        scheduleSettingsSave();
    });
});

document.querySelectorAll('.settings-tab').forEach((tab) => {
    tab.addEventListener('click', () => activateSettingsTab(tab.dataset.settingsTab));
    tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        const tabs = Array.from(document.querySelectorAll('.settings-tab'));
        const currentIndex = tabs.indexOf(tab);
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        const nextTab = tabs[(currentIndex + direction + tabs.length) % tabs.length];
        event.preventDefault();
        nextTab.focus();
        activateSettingsTab(nextTab.dataset.settingsTab);
    });
});

const showSettingsModal = async () => {
    updateColorInputs();
    try {
        const themes = await ipcRenderer.invoke('get-all-themes');
        const presetsContainer = document.getElementById('themePresets');
        if (!presetsContainer) {
            openModal('settings');
            return;
        }
        presetsContainer.innerHTML = '';

        themes.forEach(theme => {
            try {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'theme-option';
                btn.dataset.themeId = theme.id;
                btn.setAttribute('aria-pressed', String(currentSettings.theme === theme.id));
                btn.innerHTML = '<span class="theme-option-swatch" aria-hidden="true"></span><span class="theme-option-copy"><span class="theme-option-name"></span><small class="theme-option-note" hidden></small></span>';
                btn.querySelector('.theme-option-name').textContent = theme.name;
                const note = btn.querySelector('.theme-option-note');
                if (theme.experimental) {
                    note.id = `theme-performance-${theme.id}`;
                    note.textContent = 'Experimental; blur may affect older GPUs.';
                    note.hidden = false;
                    btn.setAttribute('aria-describedby', note.id);
                }
                btn.querySelector('.theme-option-swatch').style.backgroundColor = theme.preview?.colors?.accent || theme.accent || '#fc9677';
                btn.onclick = async () => {
                    try {
                        const preset = await ipcRenderer.invoke('get-theme-preset', theme.id);
                        currentSettings.theme = theme.id;
                        currentSettings.customColors = { ...preset.colors };
                        currentSettings.customFonts = { ...preset.fonts };
                        presetsContainer.querySelectorAll('.theme-option').forEach((option) => option.setAttribute('aria-pressed', 'false'));
                        btn.setAttribute('aria-pressed', 'true');
                        updateColorInputs();
                        applySettings(currentSettings);
                        scheduleSettingsSave();
                    } catch (e) { console.error('Error applying preset:', e); }
                };
                presetsContainer.appendChild(btn);
            } catch (e) { console.error('Error creating theme button:', e); }
        });

        updateColorInputs();
        activateThemeMode(currentSettings.theme === 'custom' ? 'custom' : 'themes');
        activateSettingsTab(activeSettingsTab);
        openModal('settings');
    } catch (err) {
        console.error('Error showing settings:', err);
        try { openModal('settings'); } catch (e) {}
    }
};

const updateColorInputs = () => {
    // Populate SteamGridDB API key field
    const apiKeyEl = document.getElementById('steamGridApiKey');
    if (apiKeyEl) {
        apiKeyEl.value = currentSettings.steamGridApiKey || '';
    }

    // Populate theme color pickers
    const colorBgEl = document.getElementById('colorBg');
    if (colorBgEl) colorBgEl.value = currentSettings.customColors?.background || '#1a1a1a';
    
    const colorAccentEl = document.getElementById('colorAccent');
    if (colorAccentEl) colorAccentEl.value = currentSettings.customColors?.accent || '#0078d4';
    
    const colorTextEl = document.getElementById('colorText');
    if (colorTextEl) colorTextEl.value = currentSettings.customColors?.text || '#ffffff';
    
    const colorCardEl = document.getElementById('colorCard');
    if (colorCardEl) colorCardEl.value = currentSettings.customColors?.surface || '#2a2a2a';

    // Populate interface scale controls
    const customScaleEnabledEl = document.getElementById('customScaleEnabled');
    const customScaleEl = document.getElementById('customScale');
    const customScaleValueEl = document.getElementById('customScaleValue');
    
    const customScaleEnabled = !!currentSettings.customLayout?.customScaleEnabled;
    const customScale = Math.max(75, Math.min(200, Number(currentSettings.customLayout?.customScale) || 100));
    
    if (customScaleEnabledEl) customScaleEnabledEl.checked = customScaleEnabled;
    if (customScaleEl) {
        customScaleEl.value = customScale;
        customScaleEl.disabled = !customScaleEnabled;
    }
    if (customScaleValueEl) customScaleValueEl.textContent = `${customScale}%`;

    // Populate hero logo display toggle
    const useLogoEl = document.getElementById('useLogoOnHero');
    if (useLogoEl) useLogoEl.checked = !!currentSettings.customLayout?.useLogoOnHero;
    const fpsOverlayEnabledEl = document.getElementById('fpsOverlayEnabled');
    const presentMonPathEl = document.getElementById('presentMonPath');
    if (fpsOverlayEnabledEl) fpsOverlayEnabledEl.checked = !!currentSettings.customLayout?.fpsOverlayEnabled;
    if (presentMonPathEl) presentMonPathEl.value = currentSettings.customLayout?.presentMonPath || '';
    const steamProfileEl = document.getElementById('steamProfile');
    const steamWebApiKeyEl = document.getElementById('steamWebApiKey');
    const steamIncludeFreeGamesEl = document.getElementById('steamIncludeFreeGames');
    const legendaryPathEl = document.getElementById('legendaryPath');
    if (steamProfileEl) steamProfileEl.value = currentSettings.steamLibrary?.steamId || '';
    if (steamWebApiKeyEl) steamWebApiKeyEl.value = currentSettings.steamLibrary?.apiKey || '';
    if (steamIncludeFreeGamesEl) steamIncludeFreeGamesEl.checked = currentSettings.steamLibrary?.includePlayedFreeGames !== false;
    if (legendaryPathEl) legendaryPathEl.value = currentSettings.epicLibrary?.legendaryPath || '';
};

const saveSettings = async (closeAfterSave = true) => {
    if (settingsSaveTimer !== null) {
        clearTimeout(settingsSaveTimer);
        settingsSaveTimer = null;
    }
    try {
        currentSettings.customColors = currentSettings.customColors || {};
        currentSettings.customLayout = currentSettings.customLayout || {};
        currentSettings.steamLibrary = currentSettings.steamLibrary || {};
        currentSettings.epicLibrary = currentSettings.epicLibrary || {};

        const apiKeyEl = document.getElementById('steamGridApiKey');
        const colorBgEl = document.getElementById('colorBg');
        const colorAccentEl = document.getElementById('colorAccent');
        const colorTextEl = document.getElementById('colorText');
        const colorCardEl = document.getElementById('colorCard');

        if (apiKeyEl) currentSettings.steamGridApiKey = apiKeyEl.value.trim();
        if (colorBgEl) currentSettings.customColors.background = colorBgEl.value;
        if (colorAccentEl) currentSettings.customColors.accent = colorAccentEl.value;
        if (colorTextEl) currentSettings.customColors.text = colorTextEl.value;
        if (colorCardEl) currentSettings.customColors.surface = colorCardEl.value;
        const customScaleEnabledEl = document.getElementById('customScaleEnabled');
        const customScaleEl = document.getElementById('customScale');
        if (customScaleEnabledEl) currentSettings.customLayout.customScaleEnabled = customScaleEnabledEl.checked;
        if (customScaleEl) currentSettings.customLayout.customScale = Number(customScaleEl.value);
        const useLogoEl = document.getElementById('useLogoOnHero');
        if (useLogoEl) currentSettings.customLayout.useLogoOnHero = !!useLogoEl.checked;
        const fpsOverlayEnabledEl = document.getElementById('fpsOverlayEnabled');
        const presentMonPathEl = document.getElementById('presentMonPath');
        if (fpsOverlayEnabledEl) currentSettings.customLayout.fpsOverlayEnabled = !!fpsOverlayEnabledEl.checked;
        if (presentMonPathEl) currentSettings.customLayout.presentMonPath = presentMonPathEl.value.trim();
        const steamProfileEl = document.getElementById('steamProfile');
        const steamWebApiKeyEl = document.getElementById('steamWebApiKey');
        const steamIncludeFreeGamesEl = document.getElementById('steamIncludeFreeGames');
        const legendaryPathEl = document.getElementById('legendaryPath');
        if (steamProfileEl) currentSettings.steamLibrary.steamId = steamProfileEl.value.trim();
        if (steamWebApiKeyEl) currentSettings.steamLibrary.apiKey = steamWebApiKeyEl.value.trim();
        if (steamIncludeFreeGamesEl) currentSettings.steamLibrary.includePlayedFreeGames = steamIncludeFreeGamesEl.checked;
        if (legendaryPathEl) currentSettings.epicLibrary.legendaryPath = legendaryPathEl.value.trim();
        currentSettings = ensureSettingsDefaults(currentSettings);

        const safeSettings = {
            theme: currentSettings.theme,
            steamGridApiKey: currentSettings.steamGridApiKey,
            customColors: { ...(currentSettings.customColors || {}) },
            customFonts: { ...(currentSettings.customFonts || {}) },
            customLayout: { ...(currentSettings.customLayout || {}) },
            steamLibrary: { ...(currentSettings.steamLibrary || {}) },
            epicLibrary: { ...(currentSettings.epicLibrary || {}) },
            windowSize: currentSettings.windowSize || {}
        };

        const result = await ipcRenderer.invoke('save-settings', safeSettings);
        if (result && result.success) {
            applySettings(currentSettings);
            updateSettingsSaveStatus('Saved');
            if (closeAfterSave) closeModal();
            return true;
        } else {
            updateSettingsSaveStatus('Could not save settings', true);
            if (closeAfterSave) alert('Failed to save settings');
            return false;
        }
    } catch (err) {
        console.error('Error saving settings:', err);
        updateSettingsSaveStatus('Could not save settings', true);
        if (closeAfterSave) alert('Failed to save settings: ' + err.message);
        return false;
    }
};

function updateSettingsSaveStatus(message, isError = false) {
    const status = document.getElementById('settingsSaveStatus');
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('is-error', isError);
}

function scheduleSettingsSave() {
    if (settingsSaveTimer !== null) clearTimeout(settingsSaveTimer);
    updateSettingsSaveStatus('Saving...');
    settingsSaveTimer = setTimeout(() => {
        settingsSaveTimer = null;
        saveSettings(false);
    }, 350);
}

const settingsModal = document.getElementById('settingsModal');
if (settingsModal) {
    settingsModal.addEventListener('input', (event) => {
        if (event.target.matches('input, select, textarea')) scheduleSettingsSave();
    });
    settingsModal.addEventListener('change', (event) => {
        if (event.target.matches('input, select, textarea')) scheduleSettingsSave();
    });
}

window.addEventListener('beforeunload', () => {
    if (settingsSaveTimer === null) return;
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
    saveSettings(false);
});

let settingsBtn = document.getElementById('settingsBtn');
if (!settingsBtn) settingsBtn = document.querySelector('[data-header-idx="4"]');
if (settingsBtn) {
    settingsBtn.onclick = (e) => {
        try {
            e.preventDefault();
            showSettingsModal();
        } catch (err) {
            console.error('Error opening settings modal:', err);
        }
    };
}

const ensureSettingsButtonsReady = () => {
    const saveBtn = document.getElementById('saveSettingsBtn');
    const closeBtn = document.getElementById('closeSettingsBtn');
    
    if (saveBtn) {
        saveBtn.onclick = (e) => {
            e.preventDefault();
            saveSettings();
        };
    }
    if (closeBtn) {
        closeBtn.onclick = (e) => {
            e.preventDefault();
            closeModal();
        };
    }
};

ensureSettingsButtonsReady();

const customScaleEnabledEl = document.getElementById('customScaleEnabled');
const customScaleEl = document.getElementById('customScale');
const customScaleValueEl = document.getElementById('customScaleValue');
if (customScaleEnabledEl) {
    customScaleEnabledEl.addEventListener('change', () => {
        customScaleEl.disabled = !customScaleEnabledEl.checked;
        currentSettings.customLayout.customScaleEnabled = customScaleEnabledEl.checked;
        applySettings(currentSettings);
    });
}
if (customScaleEl) {
    customScaleEl.addEventListener('input', () => {
        if (customScaleValueEl) customScaleValueEl.textContent = `${customScaleEl.value}%`;
    });
    customScaleEl.addEventListener('change', () => {
        currentSettings.customLayout.customScale = Number(customScaleEl.value);
        applySettings(currentSettings);
    });
}

ipcRenderer.on('settings-updated', (event, settings) => {
    currentSettings = ensureSettingsDefaults(settings);
    applySettings(currentSettings);
    updateColorInputs();
});

loadSettings();

const browsePresentMonBtn = document.getElementById('browsePresentMonBtn');
if (browsePresentMonBtn) {
    browsePresentMonBtn.addEventListener('click', async () => {
        try {
            const selectedPath = await ipcRenderer.invoke('select-presentmon-executable');
            if (selectedPath) {
                const pathInput = document.getElementById('presentMonPath');
                if (pathInput) pathInput.value = selectedPath;
            }
        } catch (error) {
            console.error('Could not select PresentMon executable:', error);
            alert('Could not select the PresentMon executable.');
        }
    });
}

const syncSteamLibraryBtn = document.getElementById('syncSteamLibraryBtn');
if (syncSteamLibraryBtn) {
    syncSteamLibraryBtn.addEventListener('click', async () => {
        const status = document.getElementById('steamSyncStatus');
        syncSteamLibraryBtn.disabled = true;
        if (status) status.textContent = 'Saving settings…';
        try {
            if (!await saveSettings(false)) {
                if (status) status.textContent = 'Could not save settings.';
                return;
            }
            if (status) status.textContent = 'Contacting Steam…';
            const result = await ipcRenderer.invoke('sync-steam-library');
            currentSettings.steamLibrary.steamId = result.steamId;
            const profileInput = document.getElementById('steamProfile');
            if (profileInput) profileInput.value = result.steamId;
            const { added, linked } = mergeSteamLibrary(result.games);
            const settingsSaved = await saveSettings(false);
            if (status) status.textContent = `Synced ${result.games.length} games; added ${added}, matched ${linked}.`;
            if (!settingsSaved && status) status.textContent += ' The resolved SteamID could not be saved.';
        } catch (error) {
            console.error('Steam library sync failed:', error);
            if (status) status.textContent = error.message || 'Steam library sync failed.';
        } finally {
            syncSteamLibraryBtn.disabled = false;
        }
    });
}

const browseLegendaryBtn = document.getElementById('browseLegendaryBtn');
if (browseLegendaryBtn) {
    browseLegendaryBtn.addEventListener('click', async () => {
        try {
            const selectedPath = await ipcRenderer.invoke('select-legendary-executable');
            if (selectedPath) document.getElementById('legendaryPath').value = selectedPath;
        } catch (error) {
            console.error('Could not select Legendary executable:', error);
            alert('Could not select the Legendary executable.');
        }
    });
}

const epicAuthBtn = document.getElementById('epicAuthBtn');
if (epicAuthBtn) {
    epicAuthBtn.addEventListener('click', async () => {
        const status = document.getElementById('epicSyncStatus');
        epicAuthBtn.disabled = true;
        try {
            if (!await saveSettings(false)) {
                if (status) status.textContent = 'Could not save settings.';
                return;
            }
            await ipcRenderer.invoke('open-legendary-auth');
            if (status) status.textContent = 'Complete Epic sign-in in the Legendary window, then sync your library.';
        } catch (error) {
            console.error('Could not open Legendary sign-in:', error);
            if (status) status.textContent = error.message || 'Could not start Legendary sign-in.';
        } finally {
            epicAuthBtn.disabled = false;
        }
    });
}

const syncEpicLibraryBtn = document.getElementById('syncEpicLibraryBtn');
if (syncEpicLibraryBtn) {
    syncEpicLibraryBtn.addEventListener('click', async () => {
        const status = document.getElementById('epicSyncStatus');
        syncEpicLibraryBtn.disabled = true;
        if (status) status.textContent = 'Saving settings…';
        try {
            if (!await saveSettings(false)) {
                if (status) status.textContent = 'Could not save settings.';
                return;
            }
            if (status) status.textContent = 'Reading Epic library through Legendary…';
            const result = await ipcRenderer.invoke('sync-epic-library');
            const { added, linked } = mergeEpicLibrary(result.games);
            if (status) status.textContent = `Synced ${result.games.length} games; added ${added}, matched ${linked}.`;
        } catch (error) {
            console.error('Epic library sync failed:', error);
            if (status) status.textContent = error.message || 'Epic library sync failed.';
        } finally {
            syncEpicLibraryBtn.disabled = false;
        }
    });
}

const steamApiKeyLink = document.getElementById('steamApiKeyLink');
if (steamApiKeyLink) {
    steamApiKeyLink.addEventListener('click', async (event) => {
        event.preventDefault();
        try {
            await ipcRenderer.invoke('open-steam-api-key-page');
        } catch (error) {
            console.error('Could not open Steam API key page:', error);
            alert('Could not open the Steam API key page.');
        }
    });
}

const legendaryDownloadLink = document.getElementById('legendaryDownloadLink');
if (legendaryDownloadLink) {
    legendaryDownloadLink.addEventListener('click', async (event) => {
        event.preventDefault();
        try {
            await ipcRenderer.invoke('open-legendary-download-page');
        } catch (error) {
            console.error('Could not open Legendary releases:', error);
            alert('Could not open the Legendary download page.');
        }
    });
}

const applyLayoutMode = () => {
    const savedLayout = document.documentElement.dataset.libraryLayout === 'list' ? 'list' : 'grid';
    viewMode = isFullScreenMode ? 'grid' : savedLayout;
    if (!isFullScreenMode) isFullScreenPreviewActive = false;
    contentWrapper.className = `content-wrapper ${viewMode}-mode`;
    document.body.classList.toggle('full-screen-preview', isFullScreenPreviewActive);
    renderLibrary();
};

let isFullScreenMode = false;

document.addEventListener('hb-library-layout-changed', (event) => {
    const layout = event.detail;
    if (layout !== 'grid' && layout !== 'list') return;
    if (isFullScreenMode) return;
    document.documentElement.dataset.libraryLayout = layout;
    viewMode = layout;
    try { localStorage.setItem('hb-library-layout', layout); } catch (error) {
        console.warn('Could not persist library layout:', error);
    }
    contentWrapper.className = `content-wrapper ${viewMode}-mode`;
    renderLibrary();
});

const enterFullScreenPreview = () => {
    if (!isFullScreenMode) return;
    isFullScreenPreviewActive = true;
    document.body.classList.add('full-screen-preview');
    contentWrapper.className = `content-wrapper ${viewMode}-mode`;
    currentZone = 'detail-panel';
    dashFocusIndex = Math.max(0, detailButtons().indexOf(document.getElementById('dpPlayBtn')));
    focusIndex = Math.max(0, sortedIds.indexOf(selectedListId));
    applyFocus();
};

const exitFullScreenPreview = () => {
    if (!isFullScreenPreviewActive) return;
    isFullScreenPreviewActive = false;
    document.body.classList.remove('full-screen-preview');
    currentZone = 'library';
    focusIndex = sortedIds.indexOf(selectedListId);
    if (focusIndex < 0) focusIndex = 0;
    applyFocus();
};

document.getElementById('dpFullscreenBack').addEventListener('click', exitFullScreenPreview);
fullscreenSortSelect.addEventListener('change', () => {
    sortSelect.value = fullscreenSortSelect.value;
    sortSelect.dispatchEvent(new Event('change'));
});

const updateFullScreenButton = (isFull) => {
    isFullScreenMode = !!isFull;
    if (!isFullScreenMode) setControllerActive(false);
    if (fullScreenBtn) {
        fullScreenBtn.innerText = isFull ? ' Exit Full Screen' : ' Full Screen';
    }
    document.body.classList.toggle('full-screen-mode', isFull);
    if (!isFull) {
        exitFullScreenPreview();
    }
    applyLayoutMode();
};

if (fullScreenBtn) {
    fullScreenBtn.onclick = () => {
        ipcRenderer.send('set-fullscreen', !isFullScreenMode);
    };
}

ipcRenderer.on('fullscreen-changed', (event, isFull) => {
    updateFullScreenButton(isFull);
});

addBtn.onclick = () => {
    ipcRenderer.send('add-game-requested');
};

sortSelect.onchange = () => {
    fullscreenSortSelect.value = sortSelect.value;
    renderLibrary();
};
librarySearch.oninput = () => renderLibrary();

function formatLastPlayed(timestamp) {
    if (!timestamp) return 'Never played';
    const playedAt = new Date(timestamp);
    if (Number.isNaN(playedAt.getTime())) return 'Never played';

    const today = new Date();
    const dayNumber = date => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
    const daysAgo = dayNumber(today) - dayNumber(playedAt);
    if (daysAgo <= 0) return 'Today';
    if (daysAgo === 1) return 'Yesterday';
    if (daysAgo < 7) return 'A few days ago';
    return playedAt.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

const launchItem = async (id) => {
    const game = gameData[id];
    if (!game?.path) return;

    if (game.epicLibrarySynced && game.epicAppName) {
        const status = document.getElementById('epicSyncStatus');
        const action = game.epicInstalled ? 'launch' : 'install';
        if (action === 'install') {
            game.epicInstalling = true;
            updatePlayButton(game);
            if (status) status.textContent = `Starting Legendary install for ${game.name}…`;
        } else {
            game.lastPlayed = Date.now();
            saveToDisk();
            const lastPlayed = document.getElementById('dashLastPlayed');
            if (lastPlayed) lastPlayed.innerText = formatLastPlayed(game.lastPlayed);
            if (status) status.textContent = `Launching ${game.name} with Legendary…`;
        }
        try {
            await ipcRenderer.invoke('epic-game-action', { action, appName: game.epicAppName });
        } catch (error) {
            game.epicInstalling = false;
            updatePlayButton(game);
            console.error(`Could not ${action} Epic game:`, error);
            if (status) status.textContent = error.message || `Could not ${action} Epic game.`;
        }
        return;
    }

    const appId = steamAppIdForGame(game);
    if (appId && isSteamOwnedGame(game)) {
        let state = steamInstallStates[appId];
        if (!state) {
            try {
                const states = await ipcRenderer.invoke('steam-update-status', [appId]);
                steamInstallStates = { ...steamInstallStates, ...states };
                state = steamInstallStates[appId];
            } catch (error) {
                console.error('Could not check Steam installation status:', error);
                alert('Could not check whether this Steam game is installed.');
                return;
            }
        }
        if (!state?.installed) {
            try {
                await ipcRenderer.invoke('install-steam-game', appId);
                steamInstallStates[appId] = { installed: false, present: true, state: 'ok', progress: 0 };
                updatePlayButton(game);
            } catch (error) {
                console.error('Could not start Steam installation:', error);
                alert(`Could not open the Steam installer: ${error.message}`);
            }
            return;
        }
    }

    game.lastPlayed = Date.now();
    saveToDisk();
    const lastPlayed = document.getElementById('dashLastPlayed');
    if (lastPlayed) lastPlayed.innerText = formatLastPlayed(game.lastPlayed);
    const launchPath = game.steamLibrarySynced && appId ? `steam://rungameid/${appId}` : game.path;
    ipcRenderer.send('launch-game-process', { id, executablePath: launchPath, options: game.launch });
};

function applyPlayButtonColor(image) {
    const button = document.getElementById('dpPlayBtn');
    if (!button) return;
    const managementButtons = document.querySelectorAll('.dp-management-actions .dash-btn');

    try {
        const canvas = document.createElement('canvas');
        canvas.width = 24;
        canvas.height = 24;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, canvas.width, canvas.height);

        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        const buckets = new Map();
        for (let index = 0; index < pixels.length; index += 4) {
            if (pixels[index + 3] < 128) continue;
            const red = pixels[index];
            const green = pixels[index + 1];
            const blue = pixels[index + 2];
            const key = `${red >> 3},${green >> 3},${blue >> 3}`;
            const bucket = buckets.get(key) || { count: 0, red: 0, green: 0, blue: 0 };
            bucket.count++;
            bucket.red += red;
            bucket.green += green;
            bucket.blue += blue;
            buckets.set(key, bucket);
        }

        const dominant = [...buckets.values()].sort((a, b) => b.count - a.count)[0];
        if (!dominant) throw new Error('No opaque image colors found');

        const red = Math.round(dominant.red / dominant.count);
        const green = Math.round(dominant.green / dominant.count);
        const blue = Math.round(dominant.blue / dominant.count);
        const luminance = getLuminance({ r: red, g: green, b: blue });

        button.style.setProperty('--play-color', `rgb(${red}, ${green}, ${blue})`);
        const contrastColor = luminance > 0.179 ? '#000' : '#fff';
        button.style.setProperty('--play-text-color', contrastColor);
        button.style.setProperty('--play-outline-color', contrastColor);
        managementButtons.forEach((actionButton) => {
            actionButton.style.setProperty('--play-color', `rgb(${red}, ${green}, ${blue})`);
            actionButton.style.setProperty('--play-text-color', contrastColor);
        });
    } catch (error) {
        button.style.removeProperty('--play-color');
        button.style.removeProperty('--play-text-color');
        button.style.removeProperty('--play-outline-color');
        managementButtons.forEach((actionButton) => {
            actionButton.style.removeProperty('--play-color');
            actionButton.style.removeProperty('--play-text-color');
        });
    }
}

function resetPlayButtonColor() {
    const button = document.getElementById('dpPlayBtn');
    if (!button) return;
    button.style.removeProperty('--play-color');
    button.style.removeProperty('--play-text-color');
    button.style.removeProperty('--play-outline-color');
    document.querySelectorAll('.dp-management-actions .dash-btn').forEach((actionButton) => {
        actionButton.style.removeProperty('--play-color');
        actionButton.style.removeProperty('--play-text-color');
    });
}

function applyHeroLogoSettings(game = selectedListId ? gameData[selectedListId] : null) {
    const logoContainer = document.getElementById('dpLogoContainer');
    if (!logoContainer) return;

    const logoImage = logoContainer.querySelector('img');
    if (!logoImage) return;

    applyLogoPosition(logoImage, game?.heroLogoPosition || 'bottom-left', game);
    logoImage.onload = () => applyLogoImageScale(logoImage, game, logoContainer.parentElement);
    applyLogoImageScale(logoImage, game, logoContainer.parentElement);
}

function getLogoScale(game) {
    return Math.max(25, Math.min(250, Number(game?.heroLogoScale) || 100));
}

function applyLogoImageScale(image, game, container) {
    if (!image.naturalWidth || !image.naturalHeight) return;
    const windowScale = Math.max(0.45, Math.min(1.25, (container?.clientWidth || 1200) / 1200));
    let height = 64 * (getLogoScale(game) / 100) * windowScale;
    let width = height * image.naturalWidth / image.naturalHeight;
    if (container?.id === 'logoLivePreview' && container.clientWidth && container.clientHeight) {
        const fitScale = Math.min(1, container.clientWidth * 0.84 / width, container.clientHeight * 0.72 / height);
        height *= fitScale;
        width *= fitScale;
    }
    image.style.maxWidth = 'none';
    image.style.maxHeight = 'none';
    image.style.height = `${height}px`;
    image.style.width = `${width}px`;
    if (container?.id === 'logoLivePreview' && game?.heroLogoPosition === 'custom') {
        const previewBounds = container.getBoundingClientRect();
        const imageBounds = image.getBoundingClientRect();
        if (previewBounds.width && previewBounds.height) {
            const insetX = Math.min(49, imageBounds.width / previewBounds.width * 50);
            const insetY = Math.min(49, imageBounds.height / previewBounds.height * 50);
            const x = Math.max(insetX, Math.min(100 - insetX, Number(game.heroLogoX) || 50));
            const y = Math.max(insetY, Math.min(100 - insetY, Number(game.heroLogoY) || 50));
            image.style.left = `${x}%`;
            image.style.top = `${y}%`;
        }
    }
}

function applyLogoPosition(element, position, game = {}) {
    const positions = {
        'bottom-left': { x: 5, y: 82, transform: 'translate(0, -50%)' },
        'bottom-right': { x: 95, y: 82, transform: 'translate(-100%, -50%)' },
        'top-left': { x: 5, y: 18, transform: 'translate(0, -50%)' },
        'top-right': { x: 95, y: 18, transform: 'translate(-100%, -50%)' },
        center: { x: 50, y: 50, transform: 'translate(-50%, -50%)' }
    };
    const selectedPosition = position === 'custom'
        ? { x: Number(game.heroLogoX) || 50, y: Number(game.heroLogoY) || 50, transform: 'translate(-50%, -50%)' }
        : positions[position] || positions['bottom-left'];

    element.style.position = 'absolute';
    element.style.left = `${selectedPosition.x}%`;
    element.style.top = `${selectedPosition.y}%`;
    element.style.right = 'auto';
    element.style.bottom = 'auto';
    element.style.transform = selectedPosition.transform;
}

function updateLogoLivePreview(game, forceReload = false) {
    const preview = document.getElementById('logoLivePreview');
    if (!preview) return;

    const backgroundPath = game?.background || game?.cover;
    const logoPath = game?.logo || game?.icon;
    if (forceReload) {
        preview.dataset.backgroundPath = '';
        const existingLogo = preview.querySelector('img');
        if (existingLogo) existingLogo.dataset.logoPath = '';
    }
    if (preview.dataset.backgroundPath !== (backgroundPath || '')) {
        preview.dataset.backgroundPath = backgroundPath || '';
        preview.style.backgroundImage = backgroundPath
            ? `url('${artworkUrl(backgroundPath, forceReload)}')`
            : 'none';
    }

    let logoImage = preview.querySelector('img');
    if (!logoPath) {
        if (logoImage) logoImage.remove();
        return;
    }

    if (!logoImage) {
        logoImage = document.createElement('img');
        preview.appendChild(logoImage);
    }
    if (logoImage.dataset.logoPath !== logoPath) {
        logoImage.dataset.logoPath = logoPath;
        logoImage.src = artworkUrl(logoPath, forceReload);
    }
    applyLogoPosition(logoImage, game.heroLogoPosition || 'bottom-left', game);
    logoImage.onload = () => applyLogoImageScale(logoImage, game, preview);
    applyLogoImageScale(logoImage, game, preview);
}

function updateGameLogoControls(game) {
    const scaleControl = document.getElementById('gameLogoScale');
    const scaleValue = document.getElementById('gameLogoScaleValue');
    const positionControl = document.getElementById('gameLogoPosition');
    const snapControl = document.getElementById('gameLogoSnapToGrid');
    const logoScale = getLogoScale(game);
    if (scaleControl) scaleControl.value = logoScale;
    if (scaleValue) scaleValue.textContent = `${logoScale}%`;
    if (positionControl) positionControl.value = game?.heroLogoPosition || 'bottom-left';
    if (snapControl) snapControl.checked = !!game?.heroLogoSnapToGrid;
}

const gameLogoScaleControl = document.getElementById('gameLogoScale');
if (gameLogoScaleControl) {
    gameLogoScaleControl.addEventListener('input', () => {
        if (!currentEditingId || !gameData[currentEditingId]) return;
        const value = Number(gameLogoScaleControl.value);
        gameData[currentEditingId].heroLogoScale = value;
        const valueLabel = document.getElementById('gameLogoScaleValue');
        if (valueLabel) valueLabel.textContent = `${value}%`;
        saveToDisk();
        updateLogoLivePreview(gameData[currentEditingId]);
        if (selectedListId === currentEditingId) {
            applyHeroLogoSettings(gameData[currentEditingId]);
        }
    });
}

const gameLogoPositionControl = document.getElementById('gameLogoPosition');
if (gameLogoPositionControl) {
    gameLogoPositionControl.addEventListener('change', () => {
        if (!currentEditingId || !gameData[currentEditingId]) return;
        gameData[currentEditingId].heroLogoPosition = gameLogoPositionControl.value;
        if (gameLogoPositionControl.value === 'custom') {
            gameData[currentEditingId].heroLogoX ??= 50;
            gameData[currentEditingId].heroLogoY ??= 50;
        }
        saveToDisk();
        updateLogoLivePreview(gameData[currentEditingId]);
        if (selectedListId === currentEditingId) {
            applyHeroLogoSettings(gameData[currentEditingId]);
        }
    });
}

const gameLogoSnapControl = document.getElementById('gameLogoSnapToGrid');
if (gameLogoSnapControl) {
    gameLogoSnapControl.addEventListener('change', () => {
        if (!currentEditingId || !gameData[currentEditingId]) return;
        gameData[currentEditingId].heroLogoSnapToGrid = gameLogoSnapControl.checked;
        saveToDisk();
    });
}

let isDraggingLogo = false;
const logoLivePreview = document.getElementById('logoLivePreview');
if (logoLivePreview) {
    logoLivePreview.addEventListener('pointerdown', (event) => {
        const logoImage = event.target.closest('img');
        const game = currentEditingId ? gameData[currentEditingId] : null;
        if (!logoImage || !game || game.heroLogoPosition !== 'custom') return;
        isDraggingLogo = true;
        logoLivePreview.setPointerCapture(event.pointerId);
        event.preventDefault();
    });

    logoLivePreview.addEventListener('pointermove', (event) => {
        if (!isDraggingLogo || !currentEditingId || !gameData[currentEditingId]) return;
        const game = gameData[currentEditingId];
        const rect = logoLivePreview.getBoundingClientRect();
        let x = ((event.clientX - rect.left) / rect.width) * 100;
        let y = ((event.clientY - rect.top) / rect.height) * 100;
        const logoImage = logoLivePreview.querySelector('img');
        const logoBounds = logoImage?.getBoundingClientRect();
        const insetX = logoBounds ? Math.min(49, logoBounds.width / rect.width * 50) : 5;
        const insetY = logoBounds ? Math.min(49, logoBounds.height / rect.height * 50) : 5;
        if (game.heroLogoSnapToGrid) {
            const gridStep = 5;
            const horizontalStep = gridStep * rect.height / rect.width;
            x = Math.round(x / horizontalStep) * horizontalStep;
            y = Math.round(y / gridStep) * gridStep;
        }
        game.heroLogoX = Math.max(insetX, Math.min(100 - insetX, x));
        game.heroLogoY = Math.max(insetY, Math.min(100 - insetY, y));
        if (logoImage) applyLogoPosition(logoImage, 'custom', game);
        if (selectedListId === currentEditingId) applyHeroLogoSettings(game);
    });

    const finishLogoDrag = (event) => {
        if (!isDraggingLogo) return;
        isDraggingLogo = false;
        if (logoLivePreview.hasPointerCapture(event.pointerId)) logoLivePreview.releasePointerCapture(event.pointerId);
        saveToDisk();
    };
    logoLivePreview.addEventListener('pointerup', finishLogoDrag);
    logoLivePreview.addEventListener('pointercancel', finishLogoDrag);
}

window.addEventListener('resize', () => {
    applyHeroLogoSettings();
    if (currentEditingId && document.getElementById('logoLivePreview')) {
        updateLogoLivePreview(gameData[currentEditingId]);
    }
});

function parseSteamRecommendations(html) {
    if (!html) return [];
    const recommendationsDocument = new DOMParser().parseFromString(html, 'text/html');
    return Array.from(recommendationsDocument.querySelectorAll('.similar_grid_ctn .similar_grid_capsule'))
        .slice(0, 12)
        .map((card) => {
            const appId = card.dataset.dsAppid;
            const image = card.querySelector('img')?.getAttribute('src');
            const storeUrl = card.getAttribute('href');
            const slug = storeUrl ? new URL(storeUrl).pathname.split('/')[3] : '';
            return {
                appId,
                name: decodeURIComponent(slug || '').replace(/_/g, ' '),
                image
            };
        })
        .filter((game) => game.appId && game.name && game.image);
}

const screenshotViewer = document.getElementById('dpScreenshotViewer');
const screenshotViewerImage = document.getElementById('dpScreenshotViewerImage');
const screenshotViewerTitle = document.getElementById('dpScreenshotViewerTitle');
const screenshotViewerCount = document.getElementById('dpScreenshotViewerCount');
let screenshotViewerIndex = 0;
let screenshotGalleryFocusIndex = 0;
let relatedGamesFocusIndex = 0;
let screenshotViewerReturnZone = 'detail-panel';
let screenshotViewerReturnDashFocusIndex = 0;
let screenshotViewerReturnFocus = null;

function getScreenshotViewerFrames() {
    return Array.from(document.querySelectorAll('#dpScreenshotGrid .dp-screenshot'));
}

function getScreenshotViewerImages() {
    return getScreenshotViewerFrames()
        .map((frame) => frame.querySelector('img'))
        .filter(Boolean);
}

function getRelatedGameCards() {
    return Array.from(document.querySelectorAll('#relatedGamesGrid .related-game-card'));
}

function updateScreenshotViewer() {
    const images = getScreenshotViewerImages();
    const image = images[screenshotViewerIndex];
    if (!image || !screenshotViewerImage || !screenshotViewerTitle || !screenshotViewerCount) return;

    screenshotViewerImage.src = image.currentSrc || image.src;
    screenshotViewerImage.alt = image.alt;
    screenshotViewerTitle.textContent = image.alt;
    screenshotViewerCount.textContent = `${screenshotViewerIndex + 1} / ${images.length}`;
    document.getElementById('dpScreenshotViewerPrev').disabled = images.length < 2;
    document.getElementById('dpScreenshotViewerNext').disabled = images.length < 2;
}

function openScreenshotViewer(index, trigger) {
    const images = getScreenshotViewerImages();
    if (!screenshotViewer || !images.length) return;

    screenshotViewerReturnZone = currentZone;
    screenshotViewerReturnDashFocusIndex = dashFocusIndex;
    screenshotViewerReturnFocus = trigger
        || (document.activeElement !== document.body && document.activeElement.getClientRects().length
            ? document.activeElement
            : document.getElementById('dpPlayBtn'));
    screenshotViewerIndex = Math.max(0, Math.min(index, images.length - 1));
    screenshotViewer.hidden = false;
    updateScreenshotViewer();
    currentZone = 'screenshot-viewer';
    if (isControllerMode) applyFocus();
    else document.getElementById('dpScreenshotViewerClose').focus();
}

function closeScreenshotViewer() {
    if (!screenshotViewer || screenshotViewer.hidden) return;

    screenshotViewer.hidden = true;
    screenshotViewerImage?.removeAttribute('src');
    currentZone = screenshotViewerReturnZone;
    dashFocusIndex = screenshotViewerReturnDashFocusIndex;
    if (screenshotViewerReturnFocus?.isConnected) {
        screenshotViewerReturnFocus.focus({ preventScroll: true });
    }
    if (isControllerMode) applyFocus();
}

function moveScreenshotViewer(direction) {
    if (!screenshotViewer || screenshotViewer.hidden) return;
    const images = getScreenshotViewerImages();
    if (images.length < 2) return;
    screenshotViewerIndex = (screenshotViewerIndex + direction + images.length) % images.length;
    updateScreenshotViewer();
}

document.getElementById('dpScreenshotViewerClose').addEventListener('click', closeScreenshotViewer);
document.getElementById('dpScreenshotViewerPrev').addEventListener('click', () => moveScreenshotViewer(-1));
document.getElementById('dpScreenshotViewerNext').addEventListener('click', () => moveScreenshotViewer(1));
screenshotViewer.addEventListener('click', (event) => {
    if (event.target === screenshotViewer) closeScreenshotViewer();
});

function renderSteamMedia(selectedId, media) {
    const game = gameData[selectedId];
    const screenshotGrid = document.getElementById('dpScreenshotGrid');
    const screenshotStatus = document.getElementById('dpScreenshotStatus');
    const genres = document.getElementById('dpGameGenres');
    const profile = document.querySelector('.dp-profile');
    const recommendationsSection = document.getElementById('dpRelated');
    const recommendationsGrid = document.getElementById('relatedGamesGrid');
    const recommendationsStatus = document.getElementById('relatedGamesEmpty');
    if (!game || !screenshotGrid || !screenshotStatus || !recommendationsSection || !recommendationsGrid || !recommendationsStatus) return;

    screenshotGrid.replaceChildren();
    genres.textContent = media?.genres?.join(' · ') || '';
    if (profile) profile.hidden = !genres.textContent;
    if (media?.loading) {
        screenshotStatus.textContent = 'Looking for official Steam screenshots...';
    } else if (media?.success && media.screenshots.length) {
        screenshotStatus.textContent = '';
        media.screenshots.forEach((source, index) => {
            const frame = document.createElement('button');
            frame.type = 'button';
            frame.className = 'dp-screenshot';
            const image = document.createElement('img');
            image.src = source;
            image.alt = `${game.name} screenshot ${index + 1}`;
            image.loading = 'lazy';
            frame.appendChild(image);
            frame.setAttribute('aria-label', `View ${image.alt}`);
            frame.addEventListener('click', () => openScreenshotViewer(index, frame));
            screenshotGrid.appendChild(frame);
        });
    } else if (game.background || game.cover) {
        screenshotStatus.textContent = 'Steam screenshots are unavailable; showing saved artwork.';
        const frame = document.createElement('button');
        frame.type = 'button';
        frame.className = 'dp-screenshot';
        const image = document.createElement('img');
        image.src = artworkUrl(game.background || game.cover);
        image.alt = `${game.name} saved artwork`;
        image.loading = 'lazy';
        frame.appendChild(image);
        frame.setAttribute('aria-label', `View ${image.alt}`);
        frame.addEventListener('click', () => openScreenshotViewer(0, frame));
        screenshotGrid.appendChild(frame);
    } else {
        screenshotStatus.textContent = media?.error || 'No screenshots are available for this title.';
    }

    recommendationsGrid.replaceChildren();
    recommendationsSection.hidden = false;
    recommendationsStatus.hidden = !!media?.loading || !!media?.recommendations?.length;
    recommendationsStatus.textContent = media?.loading
        ? 'Loading suggestions...'
        : media?.success
            ? 'No Steam suggestions were found for this title.'
            : 'Suggestions are unavailable without an exact Steam Store match.';

    (media?.recommendations || []).forEach((suggestion) => {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'related-game-card';
        card.title = suggestion.name;
        card.setAttribute('aria-label', `Open ${suggestion.name} in Steam`);

        const artwork = document.createElement('div');
        artwork.className = 'related-game-art';
        artwork.style.backgroundImage = `url('${suggestion.image}')`;

        const name = document.createElement('span');
        name.className = 'related-game-name';
        name.textContent = suggestion.name;
        card.append(artwork, name);
        card.onclick = () => ipcRenderer.send('open-steam-game', suggestion.appId);
        recommendationsGrid.appendChild(card);
    });
}

const steamMediaFailures = new Map();
let steamMediaTimer = null;

function loadSteamMedia(selectedId) {
    const game = gameData[selectedId];
    const screenshotsSection = document.getElementById('dpScreenshots');
    const recommendationsSection = document.getElementById('dpRelated');
    if (!game || !screenshotsSection || !recommendationsSection) return;

    const requestKey = `${selectedId}:${game.name}`;
    if (screenshotsSection.dataset.requestKey === requestKey) return;
    screenshotsSection.dataset.requestKey = requestKey;

    if (game.steamMedia?.query === game.name) {
        renderSteamMedia(selectedId, game.steamMedia);
        return;
    }

    const requestId = ++steamMediaRequestId;
    renderSteamMedia(selectedId, { loading: true });

    // A recent failure for this title: show it again instead of asking Steam again
    const failed = steamMediaFailures.get(game.name);
    if (failed && Date.now() - failed.at < 10 * 60 * 1000) {
        renderSteamMedia(selectedId, { error: failed.error });
        return;
    }

    // Wait for the selection to settle, so scrolling through the list doesn't send a lookup per row
    clearTimeout(steamMediaTimer);
    steamMediaTimer = setTimeout(() => {
        if (requestId !== steamMediaRequestId || selectedListId !== selectedId) return;
        requestSteamMedia(selectedId, game, requestId);
    }, 500);
}

function requestSteamMedia(selectedId, game, requestId) {
    ipcRenderer.invoke('get-steam-game-media', game.name).then((result) => {
        if (requestId !== steamMediaRequestId || selectedListId !== selectedId) return;

        if (!result.success) {
            steamMediaFailures.set(game.name, { at: Date.now(), error: result.error });
            renderSteamMedia(selectedId, { error: result.error });
            return;
        }

        game.steamMedia = {
            query: game.name,
            success: true,
            appId: result.appId,
            genres: result.genres || [],
            screenshots: result.screenshots || [],
            recommendations: parseSteamRecommendations(result.recommendationsHtml)
        };
        saveToDisk();
        renderSteamMedia(selectedId, game.steamMedia);
    }).catch((error) => {
        if (requestId !== steamMediaRequestId || selectedListId !== selectedId) return;
        renderSteamMedia(selectedId, { error: error.message });
    });
}

document.querySelectorAll('.dp-screenshot-grid, .related-games-grid').forEach((gallery) => {
    gallery.addEventListener('wheel', (event) => {
        const maxScrollLeft = gallery.scrollWidth - gallery.clientWidth;
        if (maxScrollLeft <= 0) return;

        const isHorizontalInput = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
        if (!isHorizontalInput) return;
        const delta = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX;
        if (!delta) return;
        if ((delta < 0 && gallery.scrollLeft <= 0) || (delta > 0 && gallery.scrollLeft >= maxScrollLeft)) return;

        const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? 16
            : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
                ? gallery.clientWidth
                : 1;
        event.preventDefault();
        gallery.scrollLeft += delta * scale;
    }, { passive: false });
});

const selectListItem = (id) => {
    selectedListId = id;
    localStorage.setItem('hb-last-selected', id);
    const d = gameData[id];
    if (!d) return;
    document.dispatchEvent(new Event('hb-game-selected'));
    
    document.querySelectorAll('.game-card').forEach(c => c.classList.remove('list-selected'));
    const selectedCard = document.getElementById(id);
    selectedCard?.classList.add('list-selected');
    if (selectedCard?.getClientRects().length) {
        selectedCard.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    document.getElementById('dp-empty-state').style.display = 'none';
    const dpContent = document.getElementById('dp-content-state');
    dpContent.style.display = 'flex';
    loadSteamMedia(id);
    
    const heroBg = d.background || d.cover;
    const hero = document.getElementById('dpHero');
    hero.style.backgroundImage = heroBg ? `url('${artworkUrl(heroBg, true)}')` : 'none';
    document.getElementById('dpFullscreenTitle').textContent = d.name;
    const requestId = ++heroImageRequestId;
    if (heroBg) {
        const heroImage = new Image();
        heroImage.onload = () => {
            if (requestId !== heroImageRequestId) return;
            if (/^https:\/\//i.test(heroBg)) resetPlayButtonColor();
            else applyPlayButtonColor(heroImage);
        };
        heroImage.onerror = () => {
            if (requestId === heroImageRequestId) resetPlayButtonColor();
        };
        heroImage.src = artworkUrl(heroBg, true);
    } else {
        resetPlayButtonColor();
    }
    document.getElementById('dpPlayBtn').onclick = () => launchItem(id);
    updatePlayButton(d);

    if (isFullScreenMode) {
        enterFullScreenPreview();
    }

    document.getElementById('dashLastPlayed').innerText = formatLastPlayed(d.lastPlayed);

    document.getElementById('dashBtnOpenFolder').onclick = () => ipcRenderer.send('open-file-location', d.folder || d.path);
    document.getElementById('dashBtnChangePath').onclick = async () => {
        currentEditingId = id;
        executeAction('change-path');
    };

    try {
        const dpLogoContainer = document.getElementById('dpLogoContainer');
        const logoPath = d.logo || d.icon;
        const showLogo = !!(currentSettings?.customLayout?.useLogoOnHero && logoPath);
        hero.classList.toggle('has-logo', showLogo);
        if (showLogo) {
            const imgSrc = artworkUrl(logoPath, true);
            if (dpLogoContainer) dpLogoContainer.innerHTML = `<img src="${imgSrc}" style="width:auto; filter: drop-shadow(0 4px 8px rgba(0,0,0,0.6));" alt="logo"/>`;
            applyHeroLogoSettings(d);
        } else {
            if (dpLogoContainer) dpLogoContainer.innerHTML = '';
        }
    } catch (e) { console.error('Error rendering hero logo:', e); }
};

async function applyListIcon(thumbEl, gameId, gameDataObj) {
    if (gameDataObj.icon) {
        thumbEl.style.backgroundImage = `url('${artworkUrl(gameDataObj.icon, true)}')`;
        return;
    }
    if (iconCache[gameId]) {
        thumbEl.style.backgroundImage = `url('${iconCache[gameId]}')`;
        return;
    }
    if (gameDataObj.path && !/^[a-z][a-z\d+.-]*:\/\//i.test(gameDataObj.path)) {
        try {
            const base64Icon = await ipcRenderer.invoke('get-file-icon', gameDataObj.path);
            if (base64Icon) {
                iconCache[gameId] = base64Icon;
                thumbEl.style.backgroundImage = `url('${base64Icon}')`;
            }
        } catch (error) {
            console.error('Could not load game icon for list item:', error);
        }
    }
}

function renderLibrary() {
    if (coverObserver) coverObserver.disconnect();
    library.innerHTML = '';
    const query = librarySearch.value.toLowerCase();
    
    const installedOnly = document.documentElement.dataset.libraryFilter === 'installed';
    const launcherFilter = document.documentElement.dataset.launcherFilter || 'all';
    const view = document.documentElement.dataset.libraryView || 'all';
    let ids = Object.keys(gameData).filter(id =>
        matchesLibraryFilters(gameData[id], query, installedOnly, launcherFilter, view));
    
    const sortModes = { 
        alpha: (a, b) => gameData[a].name.localeCompare(gameData[b].name), 
        added: (a, b) => b.split('-')[1] - a.split('-')[1],
        recent: (a, b) => (gameData[b].lastPlayed || 0) - (gameData[a].lastPlayed || 0)
    };
    
    if (sortModes[sortSelect.value]) ids.sort(sortModes[sortSelect.value]);
    sortedIds = ids;

    if (!ids.length) {
        const empty = document.createElement('div');
        empty.className = 'library-empty';
        empty.innerHTML = `<strong>${view === 'favorites' ? 'No favorites yet' : view === 'recent' ? 'Nothing played yet' : query ? 'No games found' : 'Your library is empty'}</strong><span>${query ? 'Try another search or clear your filters.' : view === 'favorites' ? 'Mark a game as a favorite from its options.' : view === 'recent' ? 'Games you launch will appear here.' : 'Add a game or sync a storefront library to get started.'}</span>`;
        if (query) {
            const clearSearch = document.createElement('button');
            clearSearch.type = 'button';
            clearSearch.className = 'library-empty-action';
            clearSearch.textContent = 'Clear search';
            clearSearch.onclick = () => { librarySearch.value = ''; renderLibrary(); librarySearch.focus(); };
            empty.appendChild(clearSearch);
        }
        library.appendChild(empty);
    }

    ids.forEach((id) => {
        const d = gameData[id];
        const card = document.createElement('div');
        const selectedClass = id === selectedListId ? 'list-selected' : '';
        
        card.className = `game-card ${d.favorite ? 'is-fav' : ''} ${selectedClass} ${isGameInstalled(d) ? '' : 'not-installed'}`;
        card.id = id;
        
        if (viewMode === 'grid') {
            const hasCover = !!d.cover;
            if (hasCover) card.dataset.coverPath = d.cover;
            card.innerHTML = `<div class="fav-badge"></div> ${!hasCover ? `<div class="fallback-title">${escapeHtml(d.name)}</div>` : ''} <div class="info-overlay"><div style="font-weight:bold; font-size:0.9rem">${escapeHtml(d.name)}</div></div>`;
            card.setAttribute('role', 'button');
            card.tabIndex = 0;
            card.setAttribute('aria-label', `${d.name}${d.favorite ? ', favorite' : ''}${isGameInstalled(d) ? '' : ', not installed'}`);
            card.onclick = () => selectListItem(id);
            card.ondblclick = () => launchItem(id);
            card.onkeydown = (event) => {
                if ((event.key === 'Enter' || event.key === ' ') && !event.repeat) {
                    event.preventDefault();
                    selectListItem(id);
                }
            };
        } else {
            card.innerHTML = `<div class="list-thumb"></div> <div class="list-title">${escapeHtml(d.name)}</div> <div class="fav-badge" style="position:static;"></div>`;
            card.setAttribute('role', 'button');
            card.tabIndex = 0;
            card.setAttribute('aria-label', `${d.name}${d.favorite ? ', favorite' : ''}${isGameInstalled(d) ? '' : ', not installed'}`);
            applyListIcon(card.querySelector('.list-thumb'), id, d);
            card.onclick = () => selectListItem(id);
            card.ondblclick = () => launchItem(id);
            card.onkeydown = (event) => {
                if ((event.key === 'Enter' || event.key === ' ') && !event.repeat) {
                    event.preventDefault();
                    if (selectedListId === id) launchItem(id);
                    else selectListItem(id);
                }
            };
        }
        
        library.appendChild(card);
        if (viewMode === 'grid' && d.cover) {
            if (coverObserver) coverObserver.observe(card);
            else card.style.backgroundImage = `url('${artworkUrl(d.cover, true)}')`;
        }
    });

    if (isControllerMode) applyFocus();
}

function openModal(modalName) {
    currentZone = modalName + 'Modal';
    modalFocusIndex = 0;
    renameFocusIndex = 0;
    customizeActionMode = false;
    customizeActionIndex = 0;
    if (modalName === 'settings') {
        settingsFocusIndex = 0;
        settingsFocusedElement = null;
    }
    document.getElementById(`${currentZone}`).style.display = 'flex';
    
    if (modalName === 'context') {
        document.getElementById('contextGameName').innerText = gameData[currentEditingId].name;
        document.getElementById('favMenuBtn').innerText = gameData[currentEditingId].favorite ? "Unfavorite" : "Favorite";
    }
    
    if (modalName === 'settings') {
        ensureSettingsButtonsReady();
    }
    
    if (isControllerMode) applyFocus();
}

function closeModal() {
    if (currentZone === 'renameModal') {
        pendingAddGamePath = null;
        setRenameModalMode(false);
    }
    if (currentZone === 'settingsModal' && settingsSaveTimer !== null) {
        clearTimeout(settingsSaveTimer);
        settingsSaveTimer = null;
        saveSettings(false);
    }
    document.getElementById('contextModal').style.display = 'none';
    document.getElementById('customizeModal').style.display = 'none';
    document.getElementById('renameModal').style.display = 'none';
    document.getElementById('settingsModal').style.display = 'none';
    customizeActionMode = false;
    
    if (['contextModal', 'customizeModal', 'renameModal', 'settingsModal'].includes(currentZone)) {
        currentZone = sortedIds.length > 0 ? 'library' : 'header';
        if (isControllerMode) applyFocus();
    }
}

function updateCustomizePreviews(game, forceReload = false) {
    updateGameLogoControls(game);
    updateLogoLivePreview(game, forceReload);
    const gameTitle = game?.name || 'Game artwork';
    const title = document.getElementById('customizeGameTitle');
    const tileName = document.getElementById('customizePreviewName');
    const listName = document.getElementById('customizeListName');
    if (title) title.textContent = gameTitle;
    if (tileName) tileName.textContent = gameTitle;
    if (listName) listName.textContent = gameTitle;
    ['cover', 'background', 'logo', 'icon'].forEach(type => {
        const assetPath = game[type];
        document.querySelectorAll(`[data-preview="${type}"]`).forEach(preview => {
            preview.style.backgroundImage = assetPath
                ? `url('${artworkUrl(assetPath, true)}')`
                : 'none';
        });
        const status = document.querySelector(`[data-artwork-status="${type}"]`);
        const resetButton = document.querySelector(`[data-action="reset-${type}"]`);
        if (status) status.textContent = assetPath ? 'Custom artwork selected' : 'No custom artwork';
        if (resetButton) resetButton.disabled = !assetPath;
    });
}

document.querySelectorAll('[data-customize-mode]').forEach(button => {
    button.addEventListener('click', () => {
        const mode = button.dataset.customizeMode;
        document.querySelectorAll('[data-customize-mode]').forEach(option => {
            const active = option === button;
            option.classList.toggle('active', active);
            option.setAttribute('aria-pressed', String(active));
        });
        document.getElementById('customizeLibraryPreview').hidden = mode !== 'library';
        document.getElementById('customizeDetailsPreview').hidden = mode !== 'details';
        if (mode === 'details' && currentEditingId && gameData[currentEditingId]) {
            updateLogoLivePreview(gameData[currentEditingId]);
        }
    });
});

async function executeAction(action) {
    if (!currentEditingId || !gameData[currentEditingId]) return;
    const gameName = gameData[currentEditingId].name;
    const gObj = gameData[currentEditingId];
    
    const actions = { 
        'toggle-fav': () => { gObj.favorite = !gObj.favorite; saveToDisk(); renderLibrary(); closeModal(); ensureSelectedGameVisible(); },
        'rename': () => { 
            closeModal();
            setRenameModalMode(false);
            document.getElementById('renameInput').value = gObj.name;
            openModal('rename');
            if (!isControllerMode) document.getElementById('renameInput').focus();
        }, 
        'open-customize': () => { 
            closeModal(); 
            updateCustomizePreviews(gObj);
            document.querySelector('[data-customize-mode="library"]').click();
            openModal('customize'); 
        },
        'open-file-location': () => { if (gObj.folder || gObj.path) ipcRenderer.send('open-file-location', gObj.folder || gObj.path); closeModal(); },
        'change-path': async () => { 
            const newPath = await ipcRenderer.invoke('select-game'); 
            if (newPath) { 
                gObj.path = newPath; 
                saveToDisk(); renderLibrary(); 
                if (selectedListId === currentEditingId) selectListItem(currentEditingId);
            } 
            closeModal();
        }, 
        'cover': () => { ipcRenderer.send('open-picker', { gameId: currentEditingId, name: gameName, type: 'cover', oldPath: gObj.cover || '', protectedPaths: getArtworkPathsInUse(currentEditingId) }); },
        'icon': () => { ipcRenderer.send('open-icon-picker', { gameId: currentEditingId, name: gameName, type: 'icon', oldPath: gObj.icon || '', protectedPaths: getArtworkPathsInUse(currentEditingId) }); },
        'logo': () => { ipcRenderer.send('open-logo-picker', { gameId: currentEditingId, name: gameName, type: 'logo', oldPath: gObj.logo || '', protectedPaths: getArtworkPathsInUse(currentEditingId) }); },
        'background': () => { ipcRenderer.send('open-bg-picker', { gameId: currentEditingId, name: gameName, type: 'background', oldPath: gObj.background || '', protectedPaths: getArtworkPathsInUse(currentEditingId) }); },
        'reset-cover': () => resetArtwork('cover', gObj),
        'reset-background': () => resetArtwork('background', gObj),
        'reset-logo': () => resetArtwork('logo', gObj),
        'reset-icon': () => resetArtwork('icon', gObj),
        'remove': () => { 
            ipcRenderer.send('delete-game-assets', {
                assetPaths: [gObj.cover, gObj.icon, gObj.background, gObj.logo],
                protectedPaths: getArtworkPathsInUse(currentEditingId)
            });
            delete gameData[currentEditingId]; 
            saveToDisk(); 
            renderLibrary(); 
            closeModal();
            ensureSelectedGameVisible();
        }, 
        'cancel': () => closeModal() 
    };
    
    if (actions[action]) actions[action]();
}

function resetArtwork(type, game) {
    const oldPath = game[type];
    if (!oldPath) return;
    ipcRenderer.send('delete-game-assets', {
        assetPaths: [oldPath],
        protectedPaths: getArtworkPathsInUse(currentEditingId)
    });
    game[type] = '';
    saveToDisk();
    renderLibrary();
    if (selectedListId === currentEditingId) selectListItem(currentEditingId);
    updateCustomizePreviews(game);
}

function setRenameModalMode(isAddingGame) {
    document.getElementById('renameModalTitle').innerText = isAddingGame ? 'Confirm Game Name' : 'Rename Game';
    document.getElementById('renameModalHint').style.display = isAddingGame ? 'block' : 'none';
    document.getElementById('confirmRenameBtn').innerText = isAddingGame ? 'Continue' : 'Save';
}

const handleRenameSave = () => {
    const newName = document.getElementById('renameInput').value.trim();
    if (pendingAddGamePath) {
        if (!newName) return;
        const filePath = pendingAddGamePath;
        pendingAddGamePath = null;
        closeModal();
        ipcRenderer.send('add-game-name-confirmed', { filePath, gameName: newName });
        return;
    }
    if (newName && currentEditingId) {
        gameData[currentEditingId].name = newName;
        delete gameData[currentEditingId].steamMedia;
        saveToDisk();
        renderLibrary();
        if (selectedListId === currentEditingId) selectListItem(currentEditingId);
    }
    closeModal();
};

document.getElementById('confirmRenameBtn').onclick = handleRenameSave;
document.getElementById('cancelRenameBtn').onclick = closeModal;
document.getElementById('renameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleRenameSave(); else if (e.key === 'Escape') closeModal();
});

function addGameToLibrary({ id, name, path, cover, icon, logo, background, folder = '', source = '' }) {
    gameData[id] = {
        name,
        path,
        folder,
        source,
        favorite: false,
        cover,
        icon,
        logo,
        background,
        lastPlayed: 0,
        heroLogoScale: 100,
        heroLogoPosition: 'bottom-left',
        heroLogoX: 50,
        heroLogoY: 50,
        heroLogoSnapToGrid: false
    };

    saveToDisk();
    renderLibrary();
    selectListItem(id);
    document.dispatchEvent(new Event('hb-library-loaded'));
}

ipcRenderer.on('add-game-confirmed', (event, newGameObj) => {
    addGameToLibrary(newGameObj);
});

ipcRenderer.on('confirm-add-game-name', (event, { filePath, suggestedName }) => {
    pendingAddGamePath = filePath;
    setRenameModalMode(true);
    document.getElementById('renameInput').value = suggestedName || '';
    openModal('rename');
    if (!isControllerMode) document.getElementById('renameInput').focus();
});

document.querySelectorAll('.menu-btn[data-action]').forEach(btn => {
    btn.onclick = () => executeAction(btn.dataset.action);
});

document.addEventListener('contextmenu', (e) => {
    const card = e.target.closest('.game-card');
    if (card) {
        e.preventDefault();
        currentEditingId = card.id;
        const gData = gameData[currentEditingId];
        if (gData) {
            const appId = steamAppIdForGame(gData);
            const status = steamInstallStates[appId];
            const playLabel = !isSteamOwnedGame(gData) || status?.installed
                ? 'Play' : status?.present ? 'Installing…' : 'Install';
            ipcRenderer.send('show-game-context-menu', {
                id: currentEditingId,
                ...gData,
                playLabel,
                playDisabled: playLabel === 'Installing…'
            });
        }
    }
});

ipcRenderer.on('context-menu-play', (event, data) => launchItem(data.id));
ipcRenderer.on('context-menu-fav', (event, data) => { currentEditingId = data.id; executeAction('toggle-fav'); });
ipcRenderer.on('context-menu-rename', (event, data) => { currentEditingId = data.id; executeAction('rename'); });
ipcRenderer.on('context-menu-customize', (event, data) => { currentEditingId = data.id; executeAction('open-customize'); });
ipcRenderer.on('context-menu-open-location', (event, data) => { currentEditingId = data.id; executeAction('open-file-location'); });
ipcRenderer.on('context-menu-change-path', (event, data) => { currentEditingId = data.id; executeAction('change-path'); });
ipcRenderer.on('context-menu-remove', (event, data) => { currentEditingId = data.id; executeAction('remove'); });

function setControllerActive(state) {
    state = !!state && isFullScreenMode;
    if (isControllerMode === state) return;
    isControllerMode = state;
    document.body.classList.toggle('controller-mode', state);
    if (state) {
        applyFocus();
    } else {
        controllerLibraryScrollRemainder = 0;
        document.querySelectorAll('.focused, .controller-focused, .header-focused').forEach((element) => {
            element.classList.remove('focused', 'controller-focused', 'header-focused');
        });
    }
}

window.addEventListener('mousemove', () => setControllerActive(false));
window.addEventListener('keydown', (e) => {
    if (e.key === 'F11' && !e.repeat) {
        e.preventDefault();
        ipcRenderer.send('set-fullscreen', !isFullScreenMode);
        return;
    }
    if (screenshotViewer && !screenshotViewer.hidden) {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            moveScreenshotViewer(e.key === 'ArrowLeft' ? -1 : 1);
            e.preventDefault();
            return;
        }
        if (e.key === 'Escape') {
            closeScreenshotViewer();
            e.preventDefault();
            return;
        }
        if (e.key === 'Tab') {
            const controls = Array.from(screenshotViewer.querySelectorAll('button:not(:disabled)'));
            const currentIndex = controls.indexOf(document.activeElement);
            const nextIndex = e.shiftKey
                ? (currentIndex <= 0 ? controls.length - 1 : currentIndex - 1)
                : (currentIndex < 0 || currentIndex === controls.length - 1 ? 0 : currentIndex + 1);
            controls[nextIndex]?.focus();
            e.preventDefault();
            return;
        }
    }
    if (document.activeElement !== librarySearch && document.activeElement !== document.getElementById('renameInput') && document.activeElement !== document.getElementById('steamGridApiKey')) {
        setControllerActive(false);
    }
    if (e.key === 'Escape') {
        if (isFullScreenPreviewActive) {
            exitFullScreenPreview();
            e.preventDefault();
        } else if (isFullScreenMode) {
            ipcRenderer.send('set-fullscreen', false);
            e.preventDefault();
        }
    }
});

function updateGlyphs(gamepadId) {
    const id = gamepadId.toLowerCase();
    const isPS = id.includes('dualshock') || id.includes('dualsense') || id.includes('wireless controller') || id.includes('playstation');
    
    document.getElementById('aLabel').innerText = "Select";
    document.getElementById('xLabel').innerText = "Launch";
    document.getElementById('yLabel').innerText = "Options";
    document.getElementById('bLabel').innerText = "Back";
    document.getElementById('fullscreenComboLabel').innerText = isPS
        ? "Hold Share + Options"
        : "Fullscreen";
    
    const glyphs = [
        ['footerAGlyph', isPS ? 'ps-cross' : 'a'],
        ['footerXGlyph', isPS ? 'ps-square' : 'x'],
        ['footerYGlyph', isPS ? 'ps-triangle' : 'y'],
        ['footerBGlyph', isPS ? 'ps-circle' : 'b'],
    ];
    glyphs.forEach(([id, className]) => {
        const glyph = document.getElementById(id);
        if (glyph) glyph.className = `glyph ${className}`;
    });
}

function getControllerHeaderElements() {
    return Array.from(document.querySelectorAll('[data-header-idx]'))
        .filter((element) => element.getClientRects().length > 0
            && window.getComputedStyle(element).visibility !== 'hidden')
        .sort((a, b) => Number(a.dataset.headerIdx) - Number(b.dataset.headerIdx));
}

// Controller order on the game page: Play, then the icon buttons as they appear on screen (left to right)
const detailButtons = () => [
    ...(isFullScreenPreviewActive ? [document.getElementById('dpFullscreenBack')] : []),
    document.getElementById('dpPlayBtn'),
    ...[...document.querySelectorAll('.dp-management-actions .dash-btn')]
        .filter((b) => !b.hidden && b.offsetParent !== null)
        .sort((a, b) => {
            const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
            return Math.abs(ra.top - rb.top) > 8 ? ra.top - rb.top : ra.left - rb.left;
        })
];

function applyFocus() {
    if (!isControllerMode) return;

    document.querySelectorAll('.game-card, .menu-btn, .ctx-item, #renameInput, .dash-btn, #dpPlayBtn, #dpFullscreenSort, #dpFullscreenBack, #dpScreenshotGrid .dp-screenshot.focused, #relatedGamesGrid .related-game-card.focused, #dpScreenshotViewer .focused, .hb-options-card .focused').forEach(el => el.classList.remove('focused'));
    document.querySelectorAll('.artwork-row').forEach(el => el.classList.remove('controller-focused'));
    document.querySelectorAll('[data-header-idx]').forEach(el => el.classList.remove('header-focused'));

    if (currentZone === 'screenshot-viewer') {
        document.getElementById('dpScreenshotViewerClose')?.classList.add('focused');
    }
    else if (currentZone === 'contextModal') {
        const ctxBtns = document.querySelectorAll('#contextOptionsList .menu-btn');
        if (ctxBtns[modalFocusIndex]) ctxBtns[modalFocusIndex].classList.add('focused');
    }
    else if (currentZone === 'brandMenu') {
        const menuItems = document.querySelectorAll('.ctx-menu .ctx-item');
        if (menuItems.length) {
            controllerMenuFocusIndex = Math.max(0, Math.min(controllerMenuFocusIndex, menuItems.length - 1));
            menuItems[controllerMenuFocusIndex].classList.add('focused');
        }
    }
    else if (currentZone === 'customizeModal') {
        const artworkRows = document.querySelectorAll('#customizeOptionsList .artwork-row');
        const activeRow = artworkRows[modalFocusIndex];
        if (!activeRow) return;
        if (customizeActionMode) {
            const activeButton = activeRow.querySelectorAll('.artwork-actions .menu-btn')[customizeActionIndex];
            activeButton?.classList.add('focused');
            activeButton?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } else {
            activeRow.classList.add('controller-focused');
            activeRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }
    else if (currentZone === 'renameModal') {
        const renameInputEl = document.getElementById('renameInput');
        if (renameFocusIndex === 0) {
            renameInputEl.classList.add('focused');
            renameInputEl.focus();
        } else {
            renameInputEl.blur();
            const actionBtns = document.querySelectorAll('#renameActionsRow .menu-btn');
            if (actionBtns[renameFocusIndex - 1]) actionBtns[renameFocusIndex - 1].classList.add('focused');
        }
    }
    else if (currentZone === 'settingsModal') {
        applySettingsFocus();
    }
    else if (currentZone === 'launchOptionsModal') {
        const controls = getLaunchOptionsControls();
        launchOptionsFocusIndex = Math.max(0, Math.min(launchOptionsFocusIndex, controls.length - 1));
        controls[launchOptionsFocusIndex]?.classList.add('focused');
        controls[launchOptionsFocusIndex]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    else if (currentZone === 'header') {
        const headerElements = getControllerHeaderElements();
        const activeEl = headerElements.find(el => Number(el.dataset.headerIdx) === headerFocusIndex) || headerElements[0];
        if (activeEl) {
            activeEl.classList.add('header-focused');
            if (activeEl.id === 'librarySearch') activeEl.focus(); 
            else { librarySearch.blur(); }
        }
    } 
    else if (currentZone === 'library') {
        librarySearch.blur();
        if (sortedIds.length > 0) {
            focusIndex = Math.max(0, Math.min(focusIndex, sortedIds.length - 1));
            const activeCard = document.getElementById(sortedIds[focusIndex]);
            if (activeCard) {
                activeCard.classList.add('focused');
                activeCard.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
                if (viewMode === 'list' && selectedListId !== sortedIds[focusIndex]) {
                    selectListItem(sortedIds[focusIndex]);
                }
            }
        }
    }
    else if (currentZone === 'detail-panel') {
        const btns = detailButtons();
        if (btns.length) {
            dashFocusIndex = Math.max(0, Math.min(dashFocusIndex, btns.length - 1));
            btns[dashFocusIndex].classList.add('focused');
        }
    }
    else if (currentZone === 'screenshot-gallery') {
        const frames = getScreenshotViewerFrames();
        if (frames.length) {
            screenshotGalleryFocusIndex = Math.max(0, Math.min(screenshotGalleryFocusIndex, frames.length - 1));
            const focusedFrame = frames[screenshotGalleryFocusIndex];
            focusedFrame.classList.add('focused');
            focusedFrame.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        }
    }
    else if (currentZone === 'related-gallery') {
        const cards = getRelatedGameCards();
        if (cards.length) {
            relatedGamesFocusIndex = Math.max(0, Math.min(relatedGamesFocusIndex, cards.length - 1));
            const focusedCard = cards[relatedGamesFocusIndex];
            focusedCard.classList.add('focused');
            focusedCard.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        }
    }
}

function getControllerScrollTarget(axis, direction) {
    let page;
    if (currentZone === 'library') {
        page = library;
    } else if (currentZone === 'detail-panel' || currentZone === 'screenshot-gallery' || currentZone === 'related-gallery') {
        page = document.getElementById('dp-content-state');
    } else if (currentZone === 'settingsModal') {
        page = document.querySelector('#settingsModal .settings-panels');
    } else if (currentZone === 'customizeModal') {
        page = document.querySelector('#customizeModal .artwork-modal-content');
    } else if (currentZone === 'contextModal') {
        page = document.querySelector('#contextModal .modal-content');
    } else if (currentZone === 'renameModal') {
        page = document.querySelector('#renameModal .modal-content');
    } else if (currentZone === 'launchOptionsModal') {
        page = document.querySelector('.hb-options-body');
    } else {
        page = null;
    }

    if (!page) return null;

    const overflowProperty = axis === 'horizontal' ? 'overflowX' : 'overflowY';
    const sizeProperty = axis === 'horizontal' ? 'scrollWidth' : 'scrollHeight';
    const clientSizeProperty = axis === 'horizontal' ? 'clientWidth' : 'clientHeight';
    const positionProperty = axis === 'horizontal' ? 'scrollLeft' : 'scrollTop';
    const candidates = [page, ...page.querySelectorAll('*')];
    const scrollableCandidates = candidates.filter((element) => {
        const style = window.getComputedStyle(element);
        const canScroll = element[sizeProperty] > element[clientSizeProperty] + 1
            && ['auto', 'scroll', 'overlay'].includes(style[overflowProperty]);
        if (!canScroll) return false;
        const position = element[positionProperty];
        const maxPosition = element[sizeProperty] - element[clientSizeProperty];
        return direction < 0 ? position > 0 : position < maxPosition - 1;
    });

    if (axis === 'horizontal' && currentZone === 'screenshot-gallery') {
        const screenshotGallery = scrollableCandidates.find((element) => element.matches('.dp-screenshot-grid'));
        if (screenshotGallery) return screenshotGallery;
    }

    if (axis === 'horizontal' && currentZone === 'related-gallery') {
        const relatedGallery = scrollableCandidates.find((element) => element.matches('.related-games-grid'));
        if (relatedGallery) return relatedGallery;
    }

    if (axis === 'horizontal' && page.id === 'dp-content-state') {
        const pageRect = page.getBoundingClientRect();
        const viewportCenter = pageRect.top + page.clientHeight / 2;
        const visibleGalleries = scrollableCandidates
            .filter((element) => element.matches('.dp-screenshot-grid, .related-games-grid'))
            .map((element) => ({ element, rect: element.getBoundingClientRect() }))
            .filter(({ rect }) => rect.bottom > pageRect.top && rect.top < pageRect.bottom)
            .sort((a, b) => Math.abs((a.rect.top + a.rect.bottom) / 2 - viewportCenter)
                - Math.abs((b.rect.top + b.rect.bottom) / 2 - viewportCenter));
        if (visibleGalleries.length) return visibleGalleries[0].element;
    }

    return scrollableCandidates[0] || null;
}

function scrollWithController(gamepad, now) {
    const rightStickAxis = gamepad.mapping === 'standard' || gamepad.axes.length < 5 ? 2 : 3;
    const horizontalAxis = gamepad.axes[rightStickAxis] || 0;
    const verticalAxis = gamepad.axes[rightStickAxis + 1] || 0;
    const elapsed = lastControllerScrollAt ? Math.min(now - lastControllerScrollAt, 50) : 16;
    lastControllerScrollAt = now;
    const scrollAmount = (axis) => Math.sign(axis) * Math.max(0, Math.abs(axis) - 0.2) / 0.8 * elapsed * 0.8;

    if (Math.abs(horizontalAxis) > 0.2) {
        const direction = Math.sign(horizontalAxis);
        const target = getControllerScrollTarget('horizontal', direction);
        if (target) target.scrollBy({ left: scrollAmount(horizontalAxis), behavior: 'auto' });
    }
    if (Math.abs(verticalAxis) > 0.2) {
        const target = getControllerScrollTarget('vertical', Math.sign(verticalAxis));
        if (target) {
            const previousScrollTop = target.scrollTop;
            target.scrollBy({ top: scrollAmount(verticalAxis), behavior: 'auto' });
            const actualScroll = target.scrollTop - previousScrollTop;
            if (actualScroll && isFullScreenMode && currentZone === 'library' && viewMode === 'grid' && target === library) {
                const columns = Math.max(1, window.getComputedStyle(library).gridTemplateColumns.split(' ').length);
                const currentCard = document.getElementById(sortedIds[focusIndex]);
                const nextRowCard = document.getElementById(sortedIds[focusIndex + columns]);
                const rowPitch = currentCard && nextRowCard
                    ? nextRowCard.getBoundingClientRect().top - currentCard.getBoundingClientRect().top
                    : currentCard?.getBoundingClientRect().height || 0;
                if (rowPitch > 0) {
                    controllerLibraryScrollRemainder += actualScroll;
                    const rowsScrolled = Math.trunc(controllerLibraryScrollRemainder / rowPitch);
                    if (rowsScrolled) {
                        const nextFocusIndex = Math.max(0, Math.min(
                            focusIndex + rowsScrolled * columns,
                            sortedIds.length - 1
                        ));
                        controllerLibraryScrollRemainder -= (nextFocusIndex - focusIndex) / columns * rowPitch;
                        if (nextFocusIndex !== focusIndex) {
                            focusIndex = nextFocusIndex;
                            applyFocus();
                        }
                    }
                }
            }
        }
    }
}

function getLaunchOptionsControls() {
    return Array.from(document.querySelectorAll('.hb-options-card input:not([type="hidden"]), .hb-options-card select, .hb-options-card button'))
        .filter((element) => !element.disabled && element.getClientRects().length > 0);
}

function handleGamepadLoop() {
    if (!isWindowFocused || !document.hasFocus() || document.visibilityState === 'hidden') {
        isWindowFocused = false;
        blockGamepadUntilNeutral = true;
        lastButtonState.fill(false);
        fullscreenComboStartedAt = 0;
        fullscreenComboTriggered = false;
        setControllerActive(false);
        requestAnimationFrame(handleGamepadLoop);
        return;
    }

    if (blockGamepadUntilNeutral) {
        const gamepads = navigator.getGamepads();
        const hasInput = Array.from(gamepads).some((gp) => gp?.connected && (
            gp.buttons.some((button) => button.pressed) || gp.axes.some((axis) => Math.abs(axis) > 0.5)
        ));
        if (hasInput) { requestAnimationFrame(handleGamepadLoop); return; }
        lastButtonState.fill(false);
        blockGamepadUntilNeutral = false;
    }

    const launchOptionsOpen = !!document.querySelector('.hb-dialog.open .hb-options-card');
    if (launchOptionsOpen && currentZone !== 'launchOptionsModal') {
        launchOptionsReturnZone = currentZone;
        launchOptionsFocusIndex = 0;
        currentZone = 'launchOptionsModal';
        if (isControllerMode) applyFocus();
    } else if (!launchOptionsOpen && currentZone === 'launchOptionsModal') {
        currentZone = launchOptionsReturnZone;
        if (isControllerMode) applyFocus();
    }

    const gamepads = navigator.getGamepads();
    let activeGp = null;
    
    for (const gp of gamepads) {
        if (!gp || !gp.connected) continue;
        if (gp.buttons.some(b => b.pressed) || gp.axes.some(a => Math.abs(a) > 0.5)) {
            activeGp = gp;
            setControllerActive(true);
            if (lastActiveGamepadIndex !== gp.index) {
                lastActiveGamepadIndex = gp.index;
                updateGlyphs(gp.id);
            }
            break;
        }
    }

    if (!activeGp && isControllerMode && isFullScreenMode) {
        activeGp = gamepads[lastActiveGamepadIndex] || Array.from(gamepads).find(p => p !== null);
    }

    if (activeGp) {
        const now = Date.now();
        const fullscreenComboPressed = !!activeGp.buttons[8]?.pressed && !!activeGp.buttons[9]?.pressed;
        if (fullscreenComboPressed) {
            if (!fullscreenComboStartedAt) fullscreenComboStartedAt = now;
            else if (!fullscreenComboTriggered && now - fullscreenComboStartedAt >= 600) {
                fullscreenComboTriggered = true;
                ipcRenderer.send('set-fullscreen', !isFullScreenMode);
            }
        } else {
            fullscreenComboStartedAt = 0;
            fullscreenComboTriggered = false;
        }
    } else {
        fullscreenComboStartedAt = 0;
        fullscreenComboTriggered = false;
    }

    if (activeGp && isControllerMode && isFullScreenMode) {
        const now = Date.now();
        scrollWithController(activeGp, now);
        if (now - lastMoveTime > 180) {
            let moved = false;
            const up = activeGp.axes[1] < -0.5 || activeGp.buttons[12].pressed;
            const down = activeGp.axes[1] > 0.5 || activeGp.buttons[13].pressed;
            const left = activeGp.axes[0] < -0.5 || activeGp.buttons[14].pressed;
            const right = activeGp.axes[0] > 0.5 || activeGp.buttons[15].pressed;

            if (currentZone === 'related-gallery') {
                const lastIndex = getRelatedGameCards().length - 1;
                if (left && relatedGamesFocusIndex > 0) {
                    relatedGamesFocusIndex--;
                    moved = true;
                }
                if (right && relatedGamesFocusIndex < lastIndex) {
                    relatedGamesFocusIndex++;
                    moved = true;
                }
                if (up) {
                    currentZone = 'screenshot-gallery';
                    moved = true;
                }
            }
            else if (currentZone === 'screenshot-gallery') {
                const lastIndex = getScreenshotViewerFrames().length - 1;
                if (left && screenshotGalleryFocusIndex > 0) {
                    screenshotGalleryFocusIndex--;
                    moved = true;
                }
                if (right && screenshotGalleryFocusIndex < lastIndex) {
                    screenshotGalleryFocusIndex++;
                    moved = true;
                }
                if (up) {
                    currentZone = 'detail-panel';
                    moved = true;
                }
                if (down && getRelatedGameCards().length) {
                    currentZone = 'related-gallery';
                    relatedGamesFocusIndex = 0;
                    moved = true;
                }
            }
            else if (currentZone === 'screenshot-viewer') {
                if (left && getScreenshotViewerImages().length > 1) {
                    moveScreenshotViewer(-1);
                    moved = true;
                }
                if (right && getScreenshotViewerImages().length > 1) {
                    moveScreenshotViewer(1);
                    moved = true;
                }
            }
            else if (currentZone === 'contextModal') {
                const btns = document.querySelectorAll('#contextOptionsList .menu-btn');
                if (down && modalFocusIndex + 1 < btns.length) { modalFocusIndex++; moved = true; }
                if (up && modalFocusIndex > 0) { modalFocusIndex--; moved = true; }
            }
            else if (currentZone === 'brandMenu') {
                const menuItems = document.querySelectorAll('.ctx-menu .ctx-item');
                if (down && controllerMenuFocusIndex + 1 < menuItems.length) { controllerMenuFocusIndex++; moved = true; }
                if (up && controllerMenuFocusIndex > 0) { controllerMenuFocusIndex--; moved = true; }
            }
            else if (currentZone === 'settingsModal') {
                const horizontal = (right ? 1 : 0) - (left ? 1 : 0);
                const vertical = (down ? 1 : 0) - (up ? 1 : 0);
                if (horizontal || vertical) {
                    const previousFocus = settingsFocusedElement;
                    const wasRange = previousFocus?.type === 'range' && !previousFocus.disabled && horizontal;
                    moveSettingsFocus(horizontal, vertical);
                    moved = settingsFocusedElement !== previousFocus || !!wasRange;
                }
            }
            else if (currentZone === 'customizeModal') {
                const artworkRows = document.querySelectorAll('#customizeOptionsList .artwork-row');
                if (customizeActionMode) {
                    if (right && customizeActionIndex < 1) { customizeActionIndex++; moved = true; }
                    if (left && customizeActionIndex > 0) { customizeActionIndex--; moved = true; }
                } else {
                    if (down && modalFocusIndex + 1 < artworkRows.length) { modalFocusIndex++; moved = true; }
                    if (up && modalFocusIndex > 0) { modalFocusIndex--; moved = true; }
                }
            }
            else if (currentZone === 'renameModal') {
                if (down && renameFocusIndex === 0) { renameFocusIndex = 1; moved = true; }
                if (up && renameFocusIndex > 0) { renameFocusIndex = 0; moved = true; }
                if (right && renameFocusIndex === 1) { renameFocusIndex = 2; moved = true; }
                if (left && renameFocusIndex === 2) { renameFocusIndex = 1; moved = true; }
            }
            else if (currentZone === 'launchOptionsModal') {
                const controls = getLaunchOptionsControls();
                if (down && launchOptionsFocusIndex + 1 < controls.length) { launchOptionsFocusIndex++; moved = true; }
                if (up && launchOptionsFocusIndex > 0) { launchOptionsFocusIndex--; moved = true; }
                const focusedControl = controls[launchOptionsFocusIndex];
                if (focusedControl?.matches('select') && (left || right)) {
                    const direction = right ? 1 : -1;
                    focusedControl.selectedIndex = (focusedControl.selectedIndex + direction + focusedControl.options.length) % focusedControl.options.length;
                    focusedControl.dispatchEvent(new Event('change', { bubbles: true }));
                    moved = true;
                }
            }
            else if (currentZone === 'header') {
                const headerElements = getControllerHeaderElements();
                let currentVisIdx = headerElements.findIndex(el => Number(el.dataset.headerIdx) === headerFocusIndex);
                if (currentVisIdx === -1) currentVisIdx = 0;

                if (right && currentVisIdx + 1 < headerElements.length) { 
                    headerFocusIndex = Number(headerElements[currentVisIdx + 1].dataset.headerIdx);
                    moved = true; 
                }
                if (left && currentVisIdx > 0) { 
                    headerFocusIndex = Number(headerElements[currentVisIdx - 1].dataset.headerIdx);
                    moved = true; 
                }
                if (down && sortedIds.length > 0) {
                    currentZone = isFullScreenPreviewActive ? 'detail-panel' : 'library';
                    moved = true;
                }
            } 
            else if (currentZone === 'library') {
                let cols = 1;
                if (viewMode === 'grid') {
                    const gridComp = window.getComputedStyle(library);
                    cols = gridComp.getPropertyValue('grid-template-columns').split(' ').length || 1;
                }

                if (down) { if (focusIndex + cols < sortedIds.length) { focusIndex += cols; moved = true; } }
                if (up) { 
                    if (focusIndex < cols) { 
                        currentZone = 'header'; 
                        const vis = getControllerHeaderElements();
                        headerFocusIndex = vis.length > 0 ? Number(vis[0].dataset.headerIdx) : 0;
                        moved = true; 
                    } else { focusIndex -= cols; moved = true; } 
                }
                if (right) { 
                    if (viewMode === 'grid') {
                        if (focusIndex + 1 < sortedIds.length && focusIndex % cols !== cols - 1) {
                            focusIndex++;
                            moved = true;
                        }
                        else {
                            if (sortedIds[focusIndex] && selectedListId !== sortedIds[focusIndex]) {
                                selectListItem(sortedIds[focusIndex]);
                            }
                            currentZone = 'detail-panel';
                            dashFocusIndex = 0;
                            moved = true;
                        }
                    } else if (viewMode === 'list') {
                        currentZone = 'detail-panel'; dashFocusIndex = 0; moved = true; 
                    }
                }
                if (left && viewMode === 'grid') { if (focusIndex > 0) { focusIndex--; moved = true; } }
            }
            else if (currentZone === 'detail-panel') {
                const lastDetail = detailButtons().length - 1;
                const playIndex = detailButtons().indexOf(document.getElementById('dpPlayBtn'));
                if (down && isFullScreenPreviewActive && dashFocusIndex === playIndex && getScreenshotViewerImages().length) {
                    currentZone = 'screenshot-gallery';
                    screenshotGalleryFocusIndex = 0;
                    moved = true;
                } else if (up && isFullScreenPreviewActive && dashFocusIndex === 1) {
                    dashFocusIndex = 0;
                    moved = true;
                } else {
                    if (left && dashFocusIndex > 0) { dashFocusIndex--; moved = true; }
                    else if (left && dashFocusIndex === 0 && !isFullScreenPreviewActive) { currentZone = 'library'; moved = true; }
                    if (right && dashFocusIndex < lastDetail) { dashFocusIndex++; moved = true; }
                    if (down && dashFocusIndex === 0 && lastDetail > 0) { dashFocusIndex = 1; moved = true; }
                    if (up && dashFocusIndex > 0) { dashFocusIndex = 0; moved = true; }
                }
            }

            if (moved) {
                controllerLibraryScrollRemainder = 0;
                applyFocus();
                lastMoveTime = now;
            }
        }

        const pressedA = activeGp.buttons[0].pressed && !lastButtonState[0]; 
        const pressedB = activeGp.buttons[1].pressed && !lastButtonState[1]; 
        const pressedX = !!activeGp.buttons[2]?.pressed && !lastButtonState[2];
        const pressedY = !!activeGp.buttons[3]?.pressed && !lastButtonState[3];
        const pressedLeftShoulder = !!activeGp.buttons[4]?.pressed && !lastButtonState[4];
        const pressedRightShoulder = !!activeGp.buttons[5]?.pressed && !lastButtonState[5];

        if (currentZone === 'screenshot-viewer') {
            if (pressedLeftShoulder) moveScreenshotViewer(-1);
            if (pressedRightShoulder) moveScreenshotViewer(1);
        }

        if (pressedA) {
            if (currentZone === 'related-gallery') {
                getRelatedGameCards()[relatedGamesFocusIndex]?.click();
            } else if (currentZone === 'screenshot-gallery') {
                getScreenshotViewerFrames()[screenshotGalleryFocusIndex]?.click();
            } else if (currentZone === 'screenshot-viewer') {
                closeScreenshotViewer();
            } else if (currentZone === 'settingsModal') {
                const focusedElement = settingsFocusedElement;
                if (focusedElement) {
                    if (focusedElement.matches('input[type="text"], input[type="password"]')) focusedElement.focus();
                    else focusedElement.click();
                }
            }
            else if (currentZone === 'brandMenu') {
                document.querySelectorAll('.ctx-menu .ctx-item')[controllerMenuFocusIndex]?.click();
            }
            else if (currentZone === 'contextModal') { document.querySelectorAll('#contextOptionsList .menu-btn')[modalFocusIndex]?.click(); }
            else if (currentZone === 'customizeModal') {
                const artworkRows = document.querySelectorAll('#customizeOptionsList .artwork-row');
                const activeRow = artworkRows[modalFocusIndex];
                if (activeRow && !customizeActionMode) {
                    customizeActionMode = true;
                    customizeActionIndex = 0;
                    applyFocus();
                } else if (activeRow) {
                    activeRow.querySelectorAll('.artwork-actions .menu-btn')[customizeActionIndex]?.click();
                }
            }
            else if (currentZone === 'renameModal') {
                if (renameFocusIndex === 1) handleRenameSave();
                else if (renameFocusIndex === 2) closeModal();
            }
            else if (currentZone === 'launchOptionsModal') {
                const focusedControl = getLaunchOptionsControls()[launchOptionsFocusIndex];
                if (focusedControl?.matches('select')) {
                    focusedControl.selectedIndex = (focusedControl.selectedIndex + 1) % focusedControl.options.length;
                    focusedControl.dispatchEvent(new Event('change', { bubbles: true }));
                } else {
                    focusedControl?.click();
                    if (focusedControl?.matches('input:not([type="checkbox"])')) focusedControl.focus();
                }
            }
            else if (currentZone === 'header') { 
                const activeEl = getControllerHeaderElements().find(el => Number(el.dataset.headerIdx) === headerFocusIndex);
                if (activeEl) {
                    if (activeEl.matches('select')) {
                        activeEl.selectedIndex = (activeEl.selectedIndex + 1) % activeEl.options.length;
                        activeEl.dispatchEvent(new Event('change'));
                    } else {
                        activeEl.click();
                    }
                }
            } 
            else if (currentZone === 'library' && sortedIds[focusIndex]) {
                const selectedId = sortedIds[focusIndex];
                if (viewMode === 'grid') selectListItem(selectedId);
                else launchItem(selectedId);
            }
            else if (currentZone === 'detail-panel') {
                const pressed = detailButtons()[dashFocusIndex];
                if (pressed === fullscreenSortSelect) {
                    fullscreenSortSelect.selectedIndex = (fullscreenSortSelect.selectedIndex + 1) % fullscreenSortSelect.options.length;
                    fullscreenSortSelect.dispatchEvent(new Event('change'));
                } else if (pressed) {
                    pressed.click();
                }
            }
        }

        if (pressedB) {
            if (currentZone === 'related-gallery') {
                currentZone = getScreenshotViewerFrames().length ? 'screenshot-gallery' : 'detail-panel';
                applyFocus();
            } else if (currentZone === 'screenshot-gallery') {
                currentZone = 'detail-panel';
                applyFocus();
            } else if (currentZone === 'screenshot-viewer') {
                closeScreenshotViewer();
            } else if (currentZone === 'settingsModal') {
                closeModal();
            } else if (currentZone === 'launchOptionsModal') {
                document.querySelector('.hb-dialog.open .hb-options-card .hb-foot .hb-btn:not(.primary)')?.click();
            } else if (currentZone === 'brandMenu') {
                document.dispatchEvent(new Event('hb-close-controller-menu'));
            } else if (currentZone === 'customizeModal' && customizeActionMode) {
                customizeActionMode = false;
                applyFocus();
            } else if (['contextModal', 'customizeModal', 'renameModal'].includes(currentZone)) {
                closeModal();
            } else if (currentZone === 'library') {
                currentZone = 'header'; 
                const vis = getControllerHeaderElements();
                headerFocusIndex = vis.length > 0 ? Number(vis[0].dataset.headerIdx) : 0;
                applyFocus();
            } else if (currentZone === 'header') {
                if (isFullScreenPreviewActive) {
                    exitFullScreenPreview();
                } else {
                    currentZone = 'library';
                    applyFocus();
                }
            } else if (currentZone === 'detail-panel') {
                if (isFullScreenPreviewActive) {
                    exitFullScreenPreview();
                } else {
                    currentZone = 'library'; applyFocus();
                }
            }
        }

        if (pressedX && currentZone === 'library' && sortedIds[focusIndex]) {
            launchItem(sortedIds[focusIndex]);
        } else if (pressedY && currentZone === 'library' && sortedIds[focusIndex]) {
            currentEditingId = sortedIds[focusIndex];
            openModal('context');
        }

    }
    if (activeGp) {
        for (let i = 0; i < activeGp.buttons.length; i++) {
            lastButtonState[i] = activeGp.buttons[i].pressed;
        }
    } else {
        lastButtonState.fill(false);
    }
    requestAnimationFrame(handleGamepadLoop);
}

document.addEventListener('hb-controller-menu-opened', () => {
    if (!isControllerMode) return;
    controllerMenuReturnZone = currentZone;
    controllerMenuFocusIndex = 0;
    currentZone = 'brandMenu';
    applyFocus();
});
document.addEventListener('hb-controller-menu-closed', () => {
    if (currentZone !== 'brandMenu') return;
    currentZone = controllerMenuReturnZone;
    applyFocus();
});

window.addEventListener('blur', () => {
    isWindowFocused = false;
    blockGamepadUntilNeutral = true;
    lastButtonState.fill(false);
    setControllerActive(false);
});
window.addEventListener('focus', () => {
    isWindowFocused = true;
    blockGamepadUntilNeutral = true;
    lastButtonState.fill(false);
});

ipcRenderer.on('cover-updated', (e, { id, path }) => { if (gameData[id]) { gameData[id].cover = path; saveToDisk(); renderLibrary(); updateCustomizePreviews(gameData[id], true); if(selectedListId === id) selectListItem(id); } });
ipcRenderer.on('bg-updated', (e, { id, path }) => { if (gameData[id]) { gameData[id].background = path; saveToDisk(); updateCustomizePreviews(gameData[id], true); if(selectedListId === id) selectListItem(id); } });
ipcRenderer.on('icon-updated', (e, { id, path }) => { if (gameData[id]) { gameData[id].icon = path; saveToDisk(); renderLibrary(); updateCustomizePreviews(gameData[id], true); } });
ipcRenderer.on('logo-updated', (e, { id, path }) => { if (gameData[id]) { gameData[id].logo = path; saveToDisk(); updateCustomizePreviews(gameData[id], true); if(selectedListId === id) selectListItem(id); } });

loadLibrary();
applyLayoutMode();
requestAnimationFrame(handleGamepadLoop);