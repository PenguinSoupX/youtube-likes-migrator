// ==UserScript==
// @name         YouTube Likes Migrator - Stage 4.7.1
// @namespace    youtube-likes-migrator
// @version      4.7.1
// @description  Scan, export, import, and bulk migrate YouTube likes and subscriptions
// @match        https://www.youtube.com/*
// @run-at       document-idle
// @grant        none
// @updateURL    https://raw.githubusercontent.com/PenguinSoupX/youtube-likes-migrator/master/youtube-likes-migrator.user.js
// @downloadURL  https://raw.githubusercontent.com/PenguinSoupX/youtube-likes-migrator/master/youtube-likes-migrator.user.js
// ==/UserScript==

(() => {
    'use strict';

    if (window.__YTM_STAGE47_INITIALIZED__) return;
    window.__YTM_STAGE47_INITIALIZED__ = true;

    document.querySelector('#ytm-panel')?.remove();
    document.querySelector('#ytm-reopen')?.remove();
    document.querySelector('#ytm-reverse-panel')?.remove();
    document.querySelector('#ytm-reverse-reopen')?.remove();
    document.querySelector('#ytm-stage2-style')?.remove();

    const STORAGE_KEY = 'ytm_stage4_migration_state_v1';
    const LIKE_TASK_KEY = 'ytm_stage41_like_task_v1';
    const SUB_TASK_KEY = 'ytm_stage42_subscribe_task_v1';
    const COLLAB_JOB_KEY = 'ytm_stage44_collab_job_v1';
    const REVERSE_TASK_KEY = 'ytm_stage452_reverse_task_v1';
    const LEGACY_REVERSE_KEY = 'ytm_stage45_reverse_task_v1';
    const COLLAB_DOWNLOAD_LOCK_KEY = 'ytm_stage46_collab_download_lock_v1';
    const BULK_TASK_KEY = 'ytm_stage47_bulk_task_v1';

    const COLLAB_STALE_TIMEOUT = 5 * 60 * 1000;
    const COLLAB_HEARTBEAT_INTERVAL = 15000;
    const TASK_TIMEOUT = 120000;

    const videos = new Map();
    const selected = new Set();

    let scanning = false;
    let activeQueue = 'videos';
    let paused = false;
    let migration = loadState();
    let exportInProgress = false;
    let exportDownloadStarted = false;
    let reverseBusy = false;
    let likeBusy = false;
    let subscribeBusy = false;
    let bulkBusy = false;

    paused = migration.paused;

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    const normalisePath = path =>
        String(path || '').replace(/\/+$/, '') || '/';

    function makeElement(tag, attributes = {}, text = '') {
        const el = document.createElement(tag);

        for (const [key, value] of Object.entries(attributes)) {
            if (key === 'class') el.className = value;
            else if (key === 'style') el.style.cssText = value;
            else el.setAttribute(key, value);
        }

        if (text) el.textContent = text;
        return el;
    }

    function safeUrl(value) {
        try {
            const url = new URL(value, location.origin);
            if (url.protocol !== 'https:' || url.hostname !== 'www.youtube.com') return null;
            return url;
        } catch (_) {
            return null;
        }
    }

    function safeChannelUrl(value) {
        try {
            const url = new URL(value, location.origin);

            if (!['http:', 'https:'].includes(url.protocol) ||
                !['www.youtube.com', 'youtube.com'].includes(url.hostname)) {
                return null;
            }

            if (!(/^\/@[^/]+/.test(url.pathname) ||
                /^\/channel\/UC[\w-]+/.test(url.pathname) ||
                /^\/(c|user)\/[^/]+/.test(url.pathname))) {
                return null;
            }

            return 'https://www.youtube.com' + url.pathname.replace(/\/+$/, '');
        } catch (_) {
            return null;
        }
    }

    function normaliseChannel(item) {
        if (!item || typeof item !== 'object') return null;

        const url = safeChannelUrl(item.url || item.channelUrl);
        if (!url) return null;

        const channelId =
            item.id || item.channelId ||
            url.match(/\/channel\/(UC[\w-]+)/)?.[1] || null;

        return {
            name: String(item.name || item.channelName || 'YouTube channel').trim(),
            id: channelId,
            url
        };
    }

    function normaliseVideo(item) {
        if (!item || typeof item !== 'object') return null;

        const id = String(item.id || '').trim();
        if (!/^[\w-]{11}$/.test(id)) return null;

        const uploader = normaliseChannel(item.uploader || {
            name: item.channelName,
            id: item.channelId,
            url: item.channelUrl
        });

        const collaborators = Array.isArray(item.collaborators)
            ? item.collaborators.map(normaliseChannel).filter(Boolean)
            : [];

        return {
            id,
            title: String(item.title || `YouTube video ${id}`).trim(),
            url: `https://www.youtube.com/watch?v=${id}`,
            channelName: uploader?.name || item.channelName || null,
            channelId: uploader?.id || item.channelId || null,
            channelUrl: uploader?.url || safeChannelUrl(item.channelUrl),
            uploader,
            collaborators
        };
    }

    function loadState() {
        try {
            const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');

            return {
                videos: Array.isArray(saved.videos) ? saved.videos : [],
                channels: Array.isArray(saved.channels) ? saved.channels : [],
                paused: !!saved.paused
            };
        } catch (_) {
            return { videos: [], channels: [], paused: false };
        }
    }

    function saveState() {
        migration.paused = paused;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(migration));
    }

    function progressText() {
        const vd = migration.videos.filter(v => v.done).length;
        const vu = migration.videos.filter(v => v.unliked).length;
        const cd = migration.channels.filter(c => c.done).length;
        const cu = migration.channels.filter(c => c.unsubscribed).length;

        return `Videos: ${vd}/${migration.videos.length} liked (${vu} unliked) · ` +
            `Channels: ${cd}/${migration.channels.length} subbed (${cu} unsubbed)`;
    }

    try {
        const oldTask = JSON.parse(localStorage.getItem(LEGACY_REVERSE_KEY) || 'null');

        if (oldTask) {
            const age = Date.now() - Number(oldTask.updatedAt || oldTask.createdAt || 0);

            if (age > 90000 || oldTask.status === 'failed') {
                localStorage.removeItem(LEGACY_REVERSE_KEY);
            }
        }
    } catch (_) {}

    // -------- DOM & Click Helpers --------

    function visible(element) {
        if (!element) return false;

        const style = getComputedStyle(element);

        if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            Number(style.opacity) === 0
        ) return false;

        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    function buttonLabel(button) {
        return [
            button.getAttribute('aria-label') || '',
            button.getAttribute('title') || '',
            button.innerText || '',
            button.textContent || ''
        ].join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
    }

    function triggerClick(element) {
        if (!element) return false;

        element.scrollIntoView({ block: 'nearest' });
        element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        element.click();
        element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

        return true;
    }

    async function pauseAndMuteVideo(maxWaitMs = 4000) {
        const end = Date.now() + maxWaitMs;

        while (Date.now() < end) {
            const video = document.querySelector('video');

            if (video) {
                video.muted = true;
                video.pause();

                video.addEventListener('play', () => {
                    video.muted = true;
                    video.pause();
                }, { once: true });

                return;
            }

            await sleep(200);
        }
    }

    // -------- Interface --------

    const style = makeElement('style', { id: 'ytm-stage2-style' });

    style.textContent = `
        #ytm-panel {
            position: fixed;
            top: 4vh;
            right: 2vw;

            width: 75vw;
            height: 90vh;

            min-width: min(620px, calc(100vw - 20px));
            min-height: min(600px, calc(100vh - 20px));

            max-width: calc(100vw - 40px);
            max-height: 95vh;

            background: #181818;
            color: #f1f1f1;
            z-index: 2147483647;
            border: 1px solid #555;
            border-radius: 12px;
            box-shadow: 0 5px 25px rgba(0,0,0,.65);
            font-family: Arial, sans-serif;
            display: flex;
            flex-direction: column;
            overflow: hidden;
            font-size: 15px;
        }

        #ytm-panel * {
            box-sizing: border-box;
        }

        #ytm-header {
            padding: 17px 20px;
            background: #252525;
            display: flex;
            justify-content: space-between;
            align-items: center;
            font-weight: bold;
            font-size: 19px;
            flex-shrink: 0;
        }

        #ytm-close {
            background: transparent;
            color: #eee;
            border: 0;
            font-size: 29px;
            cursor: pointer;
            padding: 0 5px;
        }

        #ytm-content {
            padding: 14px;
            display: flex;
            flex-direction: column;
            gap: 10px;
            min-height: 0;
            flex: 1;
        }

        #ytm-tabs {
            display: flex;
            gap: 8px;
            flex-shrink: 0;
        }

        #ytm-tabs button {
            flex: 1;
        }

        #ytm-tabs button.active {
            background: #555;
            border-color: #888;
        }

        .ytm-pane {
            display: none;
            flex: 1;
            min-height: 0;
            flex-direction: column;
            gap: 10px;
        }

        .ytm-pane.active {
            display: flex;
        }

        #ytm-description,
        .ytm-help {
            color: #bbb;
            font-size: 13px;
            line-height: 1.4;
        }

        #ytm-panel button {
            border: 1px solid #555;
            border-radius: 7px;
            padding: 10px 12px;
            cursor: pointer;
            background: #333;
            color: #f1f1f1;
            font-size: 13px;
        }

        #ytm-panel button:hover {
            background: #555;
        }

        #ytm-panel button:disabled {
            opacity: .45;
            cursor: not-allowed;
        }

        #ytm-search,
        #ytm-import-search {
            width: 100%;
            padding: 12px;
            border-radius: 7px;
            border: 1px solid #555;
            background: #252525;
            color: white;
            font-size: 15px;
            outline: none;
        }

        #ytm-actions,
        .ytm-button-row {
            display: flex;
            gap: 8px;
            flex-shrink: 0;
        }

        #ytm-actions button,
        .ytm-button-row button {
            flex: 1;
        }

        #ytm-video-list,
        #ytm-queue-list {
            overflow-y: auto;
            min-height: 100px;
            flex: 1;
            border: 1px solid #444;
            border-radius: 7px;
            background: #202020;
        }

        /* Two-column Source / Export & Import / Queue layouts */

        #ytm-source-layout,
        #ytm-import-layout {
            display: grid;
            grid-template-columns: minmax(240px, 1fr) minmax(0, 2fr);
            gap: 12px;
            flex: 1;
            min-height: 0;
        }

        #ytm-source-controls,
        #ytm-import-controls {
            display: flex;
            flex-direction: column;
            gap: 10px;
            min-width: 0;
            min-height: 0;
            overflow-y: auto;
        }

        #ytm-video-list,
        #ytm-import-layout #ytm-queue-list {
            min-width: 0;
            min-height: 0;
            height: 100%;
            overflow-y: auto;
            flex: initial;
        }

        .ytm-video {
            display: flex;
            align-items: center;
            gap: 12px;
            padding: 10px;
            border-bottom: 1px solid #383838;
            cursor: pointer;
            font-size: 14px;
            min-height: 88px;
        }

        .ytm-video:hover,
        .ytm-queue-item:hover {
            background: #303030;
        }

        .ytm-video input {
            flex-shrink: 0;
            width: 17px;
            height: 17px;
            cursor: pointer;
            accent-color: #aaa;
        }

        .ytm-thumbnail-link {
            display: block;
            flex-shrink: 0;
            width: 120px;
            height: 68px;
            overflow: hidden;
            border-radius: 5px;
            background: #333;
        }

        .ytm-thumbnail {
            display: block;
            width: 100%;
            height: 100%;
            object-fit: cover;
        }

        .ytm-video-title {
            flex: 1;
            overflow-wrap: anywhere;
            line-height: 1.4;
            color: #f1f1f1;
        }

        #ytm-status,
        .ytm-status {
            color: #bbb;
            font-size: 13px;
            padding-top: 3px;
            flex-shrink: 0;
            line-height: 1.4;
        }

        #ytm-reopen {
            position: fixed;
            right: 25px;
            bottom: 25px;
            width: 55px;
            height: 55px;
            border-radius: 50%;
            background: #333;
            color: white;
            border: 1px solid #666;
            font-size: 27px;
            cursor: pointer;
            z-index: 2147483647;
            box-shadow: 0 3px 12px rgba(0,0,0,.6);
        }

        #ytm-reopen:hover {
            background: #555;
        }

        .ytm-queue-item {
            display: flex;
            gap: 10px;
            align-items: center;
            padding: 12px;
            border-bottom: 1px solid #383838;
            min-height: 78px;
        }

        .ytm-queue-thumb {
            width: 112px;
            height: 63px;
            object-fit: cover;
            border-radius: 5px;
            background: #333;
            flex-shrink: 0;
        }

        .ytm-queue-info {
            min-width: 0;
            flex: 1;
        }

        .ytm-queue-title {
            font-size: 14px;
            line-height: 1.35;
            overflow-wrap: anywhere;
            margin-bottom: 5px;
        }

        .ytm-queue-sub {
            font-size: 12px;
            color: #aaa;
            overflow-wrap: anywhere;
            margin-bottom: 7px;
        }

        .ytm-queue-buttons {
            display: flex;
            gap: 6px;
            flex-wrap: wrap;
        }

        .ytm-queue-buttons button {
            padding: 7px 9px !important;
            font-size: 12px !important;
        }

        .ytm-btn-reverse {
            background: #3b2626 !important;
            border-color: #754444 !important;
        }

        .ytm-btn-reverse:hover:not(:disabled) {
            background: #523232 !important;
        }

        .ytm-badge-row {
            display: flex;
            gap: 10px;
            flex-wrap: wrap;
            margin-bottom: 6px;
        }

        .ytm-done {
            color: #9bca9b;
            font-size: 12px;
            font-weight: bold;
        }

        .ytm-undone {
            color: #e0a899;
            font-size: 12px;
            font-weight: bold;
        }

        .ytm-file {
            display: none;
        }

        #ytm-file-label {
            display: block;
            text-align: center;
            border: 1px solid #555;
            border-radius: 7px;
            padding: 12px;
            background: #333;
            cursor: pointer;
        }

        @media(max-width:760px) {
            #ytm-panel {
                width: calc(100vw - 20px);
                right: 10px;
                top: 10px;
                height: 90vh;
            }

            #ytm-source-layout,
            #ytm-import-layout {
                grid-template-columns: 1fr;
                grid-template-rows: auto minmax(0, 1fr);
            }

            #ytm-source-controls,
            #ytm-import-controls {
                overflow-y: visible;
            }

            #ytm-video-list,
            #ytm-import-layout #ytm-queue-list {
                min-height: 180px;
            }

            .ytm-thumbnail-link {
                width: 95px;
                height: 54px;
            }

            .ytm-queue-thumb {
                width: 90px;
                height: 51px;
            }
        }
    `;

    document.head.appendChild(style);

    const panel = makeElement('div', { id: 'ytm-panel' });
    const header = makeElement('div', { id: 'ytm-header' });

    header.append(
        makeElement('span', {}, 'YouTube Likes Migrator · Stage 4.7.1'),
        makeElement('button', { id: 'ytm-close' }, '×')
    );

    const content = makeElement('div', { id: 'ytm-content' });
    const tabs = makeElement('div', { id: 'ytm-tabs' });

    const sourceTab = makeElement('button', { class: 'active' }, 'Source / Export');
    const importTab = makeElement('button', {}, 'Import / Queue Actions');
    tabs.append(sourceTab, importTab);

    const sourcePane = makeElement('div', { class: 'ytm-pane active' });

    const description = makeElement(
        'div',
        { id: 'ytm-description' },
        'Scan your Liked videos playlist, select videos, then export them automatically with uploaders and collaborators.'
    );

    const scanButton = makeElement('button', {}, 'Scan loaded videos');
    const fullScanButton = makeElement('button', {}, 'Full playlist scan');

    const search = makeElement('input', {
        id: 'ytm-search',
        type: 'search',
        placeholder: 'Search video titles...'
    });

    const actions = makeElement('div', { id: 'ytm-actions' });
    const selectAllButton = makeElement('button', {}, 'Select all');
    const clearButton = makeElement('button', {}, 'Clear selection');
    const refreshButton = makeElement('button', {}, 'Refresh list');

    actions.append(selectAllButton, clearButton, refreshButton);

    const exportButton = makeElement(
        'button', {}, 'Auto-export selected videos + collaborators (.json)'
    );

    const videoList = makeElement('div', { id: 'ytm-video-list' });

    const status = makeElement(
        'div',
        { id: 'ytm-status' },
        'Open YouTube → You → Liked videos to begin.'
    );

    // Left column: scanning, searching, selection and export controls.
    const sourceControls = makeElement('div', {
        id: 'ytm-source-controls'
    });

    sourceControls.append(
        scanButton,
        fullScanButton,
        search,
        actions,
        exportButton
    );

    // Two-column source layout.
    const sourceLayout = makeElement('div', {
        id: 'ytm-source-layout'
    });

    sourceLayout.append(
        sourceControls,
        videoList
    );

    // Description stays above both columns.
    // Status stays below both columns.
    sourcePane.append(
        description,
        sourceLayout,
        status
    );

    const importPane = makeElement('div', { class: 'ytm-pane' });

    const importHelp = makeElement(
        'div',
        { class: 'ytm-help' },
        'Import your JSON file. Individual actions and bulk actions open YouTube and verify completion. Bulk actions process items one at a time.'
    );

    const fileInput = makeElement('input', {
        class: 'ytm-file',
        type: 'file',
        accept: '.json,application/json'
    });

    const fileLabel = makeElement(
        'label',
        { id: 'ytm-file-label' },
        'Choose migration JSON file'
    );

    fileLabel.appendChild(fileInput);

    const queueTabs = makeElement('div', { id: 'ytm-tabs' });
    const videoQueueTab = makeElement('button', { class: 'active' }, 'Videos (Like / Unlike)');
    const channelQueueTab = makeElement('button', {}, 'Channels (Sub / Unsub)');

    queueTabs.append(videoQueueTab, channelQueueTab);

    const importSearch = makeElement('input', {
        id: 'ytm-import-search',
        type: 'search',
        placeholder: 'Search imported items...'
    });

    const queueControls = makeElement('div', { class: 'ytm-button-row' });

    const pauseButton = makeElement(
        'button', {}, paused ? 'Resume queue' : 'Stop queue'
    );

    const clearCompletedButton = makeElement('button', {}, 'Clear completed');
    const clearStuckButton = makeElement('button', {}, 'Clear active task');

    queueControls.append(pauseButton, clearCompletedButton, clearStuckButton);

    const bulkVideoControls = makeElement('div', { class: 'ytm-button-row' });
    const likeAllButton = makeElement('button', {}, 'Like All');
    const unlikeAllButton = makeElement('button', { class: 'ytm-btn-reverse' }, 'Unlike All');
    bulkVideoControls.append(likeAllButton, unlikeAllButton);

    const bulkChannelControls = makeElement('div', { class: 'ytm-button-row' });
    const subscribeAllButton = makeElement('button', {}, 'Subscribe All');
    const unsubscribeAllButton = makeElement('button', { class: 'ytm-btn-reverse' }, 'Unsubscribe All');
    bulkChannelControls.append(subscribeAllButton, unsubscribeAllButton);

    const queueList = makeElement('div', { id: 'ytm-queue-list' });

    const importStatus = makeElement(
        'div',
        { class: 'ytm-status' },
        migration.videos.length || migration.channels.length
            ? progressText()
            : 'No migration file imported yet.'
    );

    // Left column: file import, queue tabs, search, queue and bulk controls.
    const importControls = makeElement('div', {
        id: 'ytm-import-controls'
    });

    importControls.append(
        fileLabel,
        queueTabs,
        importSearch,
        queueControls,
        bulkVideoControls,
        bulkChannelControls
    );

    // Two-column import layout.
    const importLayout = makeElement('div', {
        id: 'ytm-import-layout'
    });

    importLayout.append(
        importControls,
        queueList
    );

    // Help stays above both columns.
    // Status stays below both columns.
    importPane.append(
        importHelp,
        importLayout,
        importStatus
    );

    content.append(tabs, sourcePane, importPane);
    panel.append(header, content);
    document.body.appendChild(panel);

    const reopenButton = makeElement(
        'button',
        { id: 'ytm-reopen', title: 'Open YouTube Likes Migrator' },
        '♫'
    );

    reopenButton.style.display = 'none';
    document.body.appendChild(reopenButton);

    panel.querySelector('#ytm-close').addEventListener('click', () => {
        panel.style.display = 'none';
        reopenButton.style.display = 'block';
    });

    reopenButton.addEventListener('click', () => {
        panel.style.display = 'flex';
        reopenButton.style.display = 'none';
    });

    function showPane(which) {
        const source = which === 'source';
        sourcePane.classList.toggle('active', source);
        importPane.classList.toggle('active', !source);
        sourceTab.classList.toggle('active', source);
        importTab.classList.toggle('active', !source);
    }

    sourceTab.addEventListener('click', () => showPane('source'));
    importTab.addEventListener('click', () => showPane('import'));

    // -------- Source Playlist Scanning --------

    function isLikedPlaylist() {
        const url = new URL(location.href);
        return url.pathname === '/playlist' && url.searchParams.get('list') === 'LL';
    }

    function getVideoLinks() {
        return document.querySelectorAll(
            'a.ytLockupMetadataViewModelTitle[href*="/watch?v="]'
        );
    }

    function getChannelInfo(videoLink) {
        let container = videoLink.parentElement;

        for (let depth = 0; container && depth < 10;
            depth++, container = container.parentElement) {

            for (const link of container.querySelectorAll('a[href]')) {
                try {
                    const url = new URL(link.getAttribute('href'), location.origin);
                    const path = url.pathname;

                    if (!(/^\/@[^/]+/.test(path) ||
                        /^\/channel\/UC[\w-]+/.test(path) ||
                        /^\/(c|user)\/[^/]+/.test(path))) continue;

                    const name = (link.innerText || link.textContent || '')
                        .replace(/\s+/g, ' ').trim();

                    if (!name) continue;

                    const match = path.match(/^\/channel\/(UC[\w-]+)/);

                    return {
                        channelName: name,
                        channelId: match ? match[1] : null,
                        channelUrl: safeChannelUrl(url.href)
                    };
                } catch (_) {}
            }
        }

        return { channelName: null, channelId: null, channelUrl: null };
    }

    function collectVideos() {
        let added = 0;

        for (const link of getVideoLinks()) {
            try {
                const url = new URL(link.getAttribute('href'), location.origin);
                const id = url.searchParams.get('v');
                const title = (link.innerText || link.textContent || '')
                    .replace(/\s+/g, ' ').trim();

                if (!id || !title || !/^[\w-]{11}$/.test(id) || videos.has(id)) continue;

                videos.set(id, {
                    id,
                    title,
                    url: `https://www.youtube.com/watch?v=${id}`,
                    thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
                    ...getChannelInfo(link),
                    uploader: null,
                    collaborators: []
                });

                added++;
            } catch (_) {}
        }

        return added;
    }

    function updateSourceStatus(message) {
        status.textContent = message ||
            `${videos.size} videos found · ${selected.size} selected`;
    }

    function renderSourceVideos() {
        videoList.replaceChildren();

        const query = search.value.trim().toLowerCase();
        const matching = [...videos.values()].filter(v =>
            v.title.toLowerCase().includes(query)
        );

        if (!matching.length) {
            videoList.appendChild(makeElement(
                'div',
                { style: 'padding:18px;color:#aaa;' },
                videos.size ? 'No matching videos.' : 'No videos scanned yet.'
            ));
        }

        for (const video of matching) {
            const row = makeElement('div', { class: 'ytm-video' });
            const checkbox = makeElement('input', { type: 'checkbox' });
            checkbox.checked = selected.has(video.id);

            checkbox.addEventListener('change', () => {
                checkbox.checked ? selected.add(video.id) : selected.delete(video.id);
                updateSourceStatus();
            });

            const thumbLink = makeElement('a', {
                class: 'ytm-thumbnail-link',
                href: video.url,
                target: '_blank',
                rel: 'noopener noreferrer'
            });

            const thumb = makeElement('img', {
                class: 'ytm-thumbnail',
                src: video.thumbnail,
                alt: video.title,
                loading: 'lazy'
            });

            thumb.addEventListener('error', () => {
                if (!thumb.dataset.fallback) {
                    thumb.dataset.fallback = '1';
                    thumb.src = `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`;
                }
            });

            thumbLink.appendChild(thumb);

            row.addEventListener('click', event => {
                if (event.target.closest('a') || event.target === checkbox) return;

                checkbox.checked = !checkbox.checked;
                checkbox.dispatchEvent(new Event('change'));
            });

            row.append(
                checkbox,
                thumbLink,
                makeElement('span', { class: 'ytm-video-title' }, video.title)
            );

            videoList.appendChild(row);
        }

        updateSourceStatus();
    }

    function fastScan() {
        if (!isLikedPlaylist()) {
            updateSourceStatus('Please open your YouTube Liked videos playlist first.');
            return;
        }

        const added = collectVideos();
        renderSourceVideos();

        updateSourceStatus(`${added} new videos found. ${videos.size} total · ${selected.size} selected`);
    }

    function getScrollTarget() {
        let element = getVideoLinks()[0];

        while (element && element !== document.body) {
            if (element.scrollHeight > element.clientHeight + 100) {
                const overflow = getComputedStyle(element).overflowY;
                if (overflow === 'auto' || overflow === 'scroll') return element;
            }

            element = element.parentElement;
        }

        return document.scrollingElement || document.documentElement;
    }

    async function fullScan() {
        if (scanning) return;

        if (!isLikedPlaylist()) {
            updateSourceStatus('Please open your YouTube Liked videos playlist first.');
            return;
        }

        scanning = true;
        scanButton.disabled = true;
        fullScanButton.disabled = true;

        const target = getScrollTarget();
        const originalPosition = target.scrollTop;

        let stable = 0;
        let previousCount = videos.size;
        let previousHeight = target.scrollHeight;
        let reachedEnd = false;

        updateSourceStatus('Starting full playlist scan...');

        try {
            for (let i = 0; i < 300; i++) {
                const added = collectVideos();

                if (added) {
                    stable = 0;
                    renderSourceVideos();
                }

                const maxScroll = Math.max(0, target.scrollHeight - target.clientHeight);

                if (target.scrollTop >= maxScroll - 10) {
                    await sleep(1000);
                    collectVideos();

                    const count = videos.size;
                    const height = target.scrollHeight;

                    if (count === previousCount && height === previousHeight) {
                        stable++;
                    } else {
                        stable = 0;
                    }

                    previousCount = count;
                    previousHeight = height;

                    updateSourceStatus(`Scanning... ${videos.size} videos found · ${selected.size} selected`);

                    if (stable >= 4) {
                        reachedEnd = true;
                        break;
                    }
                } else {
                    target.scrollTop = Math.min(
                        maxScroll,
                        target.scrollTop + Math.max(500, target.clientHeight * 0.85)
                    );

                    await sleep(700);
                }
            }

            collectVideos();
            renderSourceVideos();

            updateSourceStatus(
                reachedEnd
                    ? `Scan complete. ${videos.size} videos found · ${selected.size} selected`
                    : `Scan stopped at its safety limit. ${videos.size} videos found · ${selected.size} selected. You can scan again to continue.`
            );
        } catch (error) {
            console.error('[YTM] Full scan failed:', error);
            updateSourceStatus('Scan failed. Check the browser console.');
        } finally {
            target.scrollTop = originalPosition;
            scanning = false;
            scanButton.disabled = false;
            fullScanButton.disabled = false;
        }
    }

    // -------- Hands-Off Uploader & Collaborator Extraction --------

    function getCurrentVideoId() {
        return new URL(location.href).searchParams.get('v');
    }

    function getPlayerMetadata() {
        const response = window.ytInitialPlayerResponse;
        const details = response?.videoDetails;
        const microformat = response?.microformat?.playerMicroformatRenderer;

        if (!details) return null;

        const uploader = normaliseChannel({
            name: microformat?.ownerChannelName || details.author,
            id: details.channelId || microformat?.externalChannelId,
            url: microformat?.ownerProfileUrl
        });

        return {
            id: details.videoId,
            title: details.title,
            uploader
        };
    }

    function findCollaboratorsOpener(uploaderName) {
        const expected = String(uploaderName || '')
            .replace(/\s+/g, ' ').trim().toLowerCase();

        const candidates = [...document.querySelectorAll('a[role="button"]')];

        const exactMatch = candidates.find(el => {
            if (panel.contains(el) || !visible(el)) return false;

            const text = (el.innerText || el.textContent || '')
                .replace(/\s+/g, ' ').trim().toLowerCase();

            return expected && text.includes(expected);
        });

        if (exactMatch) return exactMatch;

        return candidates.find(el => {
            if (panel.contains(el) || !visible(el)) return false;

            const text = (el.innerText || el.textContent || '')
                .replace(/\s+/g, ' ').trim();

            return /\s+and\s+/i.test(text) && text.length < 250;
        }) || null;
    }

    function findCollaboratorsDialog() {
        const candidates = [...document.querySelectorAll('yt-dialog-view-model, dialog-layout')];

        return candidates.find(el => {
            const text = (el.innerText || el.textContent || '')
                .replace(/\s+/g, ' ').trim().toLowerCase();

            return text.includes('collaborators') &&
                el.querySelector('yt-list-item-view-model');
        }) || null;
    }

    function extractCollaboratorChannels(dialog) {
        if (!dialog) return [];

        const channels = new Map();
        const items = dialog.querySelectorAll('yt-list-item-view-model');

        for (const item of items) {
            const link = item.querySelector(
                'a[href*="/channel/"], a[href*="/@"], a[href*="/c/"], a[href*="/user/"]'
            );

            if (!link) continue;

            const channel = normaliseChannel({
                name: (link.innerText || link.textContent || '')
                    .replace(/\s+/g, ' ').trim(),
                url: link.href,
                id: link.getAttribute('href')?.match(/\/channel\/(UC[\w-]+)/)?.[1] || null
            });

            if (channel) channels.set(channel.url, channel);
        }

        return [...channels.values()];
    }

    function sameChannel(a, b) {
        if (!a || !b) return false;

        if (a.id && b.id && a.id === b.id) return true;

        return !!a.url && !!b.url && a.url === b.url;
    }

    async function enrichCurrentVideo(video) {
        pauseAndMuteVideo(3500);

        let metadata = null;

        for (let i = 0; i < 60; i++) {
            metadata = getPlayerMetadata();

            if (metadata?.id === video.id) break;

            metadata = null;
            await sleep(250);
        }

        if (!metadata) {
            return {
                id: video.id,
                uploader: null,
                collaborators: [],
                extractionStatus: 'player-metadata-unavailable'
            };
        }

        let associatedChannels = [];
        let dialogOpened = false;
        let dialogFound = false;

        for (let i = 0; i < 14; i++) {
            const opener = findCollaboratorsOpener(metadata.uploader?.name);

            if (opener) {
                triggerClick(opener);
                dialogOpened = true;
                break;
            }

            await sleep(250);
        }

        if (dialogOpened) {
            let dialog = null;

            for (let i = 0; i < 16; i++) {
                dialog = findCollaboratorsDialog();

                if (dialog) {
                    dialogFound = true;
                    break;
                }

                await sleep(250);
            }

            if (dialog) associatedChannels = extractCollaboratorChannels(dialog);
        }

        const collaborators = associatedChannels.filter(channel =>
            !sameChannel(channel, metadata.uploader)
        );

        return {
            id: video.id,
            title: metadata.title || video.title,
            uploader: metadata.uploader,
            collaborators,
            extractionStatus: !dialogOpened
                ? 'no-collaborator-opener-found'
                : !dialogFound
                    ? 'collaborator-dialog-not-found'
                    : 'collaborator-dialog-checked'
        };
    }

    function readCollabJob() {
        try {
            return JSON.parse(localStorage.getItem(COLLAB_JOB_KEY) || 'null');
        } catch (_) {
            return null;
        }
    }

    function writeCollabJob(job) {
        localStorage.setItem(COLLAB_JOB_KEY, JSON.stringify(job));
    }

    function recoverStaleCollabJob() {
        const job = readCollabJob();

        if (!job || !job.active) return false;

        const lastActivity =
            Number(job.lastHeartbeatAt) || Number(job.createdAt) || 0;

        if (Date.now() - lastActivity < COLLAB_STALE_TIMEOUT) return false;

        job.active = false;
        job.processingId = null;
        job.error = 'Previous extraction stopped responding. Job reset automatically.';
        job.recoveredAt = Date.now();

        writeCollabJob(job);
        return true;
    }

    async function processCollabJob() {
        const job = readCollabJob();

        if (!job || !job.active || !Array.isArray(job.videos)) return;

        if (Date.now() - Number(job.createdAt || 0) > 24 * 60 * 60 * 1000) {
            job.active = false;
            job.processingId = null;
            job.error = 'The extraction job expired after 24 hours.';
            writeCollabJob(job);
            return;
        }

        const item = job.videos[job.index];

        if (!item || getCurrentVideoId() !== item.id || job.processingId === item.id) return;

        job.processingId = item.id;
        job.lastHeartbeatAt = Date.now();

        writeCollabJob(job);

        const heartbeat = setInterval(() => {
            const latest = readCollabJob();

            if (
                !latest ||
                !latest.active ||
                latest.index !== job.index ||
                latest.processingId !== item.id
            ) return;

            latest.lastHeartbeatAt = Date.now();
            writeCollabJob(latest);
        }, COLLAB_HEARTBEAT_INTERVAL);

        try {
            const result = await enrichCurrentVideo(item);
            const latest = readCollabJob();

            if (!latest || !latest.active || latest.index !== job.index) return;

            latest.results = Array.isArray(latest.results) ? latest.results : [];
            latest.results = latest.results.filter(r => r.id !== item.id);
            latest.results.push(result);

            latest.index++;
            latest.processingId = null;
            latest.lastHeartbeatAt = Date.now();

            if (latest.index >= latest.videos.length) {
                latest.active = false;
                latest.complete = true;
                latest.completedAt = Date.now();

                writeCollabJob(latest);
                handleCompletedCollabJob(latest);
                return;
            }

            const next = latest.videos[latest.index];

            writeCollabJob(latest);
            location.replace(next.url);
        } catch (error) {
            console.error('[YTM] Collaborator extraction failed:', error);

            const latest = readCollabJob();

            if (latest && latest.active && latest.index === job.index) {
                latest.results = Array.isArray(latest.results) ? latest.results : [];
                latest.results = latest.results.filter(r => r.id !== item.id);

                latest.results.push({
                    id: item.id,
                    uploader: null,
                    collaborators: [],
                    extractionStatus: 'extraction-error'
                });

                latest.index++;
                latest.processingId = null;
                latest.lastHeartbeatAt = Date.now();

                if (latest.index >= latest.videos.length) {
                    latest.active = false;
                    latest.complete = true;
                    latest.completedAt = Date.now();
                }

                writeCollabJob(latest);

                if (latest.active) {
                    location.replace(latest.videos[latest.index].url);
                } else {
                    handleCompletedCollabJob(latest);
                }
            }
        } finally {
            clearInterval(heartbeat);
        }
    }

    // -------- Reliable Export Builder --------

    function buildExportData(chosen, results) {
        if (!Array.isArray(chosen) || !Array.isArray(results)) {
            throw new Error('The export data is not in the expected format.');
        }

        const resultMap = new Map(
            results.filter(r => r && r.id).map(r => [r.id, r])
        );

        const channelMap = new Map();

        function addChannel(channel) {
            const normalised = normaliseChannel(channel);

            if (normalised && !channelMap.has(normalised.url)) {
                channelMap.set(normalised.url, normalised);
            }
        }

        const exportedVideos = chosen.map(video => {
            const result = resultMap.get(video.id);

            const uploader = normaliseChannel(result?.uploader) ||
                normaliseChannel(video.uploader) ||
                normaliseChannel({
                    name: video.channelName,
                    id: video.channelId,
                    url: video.channelUrl
                });

            const collaborators = Array.isArray(result?.collaborators)
                ? result.collaborators.map(normaliseChannel).filter(Boolean)
                : Array.isArray(video.collaborators)
                    ? video.collaborators.map(normaliseChannel).filter(Boolean)
                    : [];

            if (uploader) addChannel(uploader);
            collaborators.forEach(addChannel);

            return {
                id: video.id,
                title: result?.title || video.title || `YouTube video ${video.id}`,
                url: `https://www.youtube.com/watch?v=${video.id}`,
                channelName: uploader?.name || video.channelName || null,
                channelId: uploader?.id || video.channelId || null,
                channelUrl: uploader?.url || video.channelUrl || null,
                uploader: uploader || null,
                collaborators,
                extractionStatus: result?.extractionStatus || 'metadata-not-found'
            };
        });

        return {
            format: 'youtube-likes-migration',
            version: 1,
            exportedAt: new Date().toISOString(),
            videos: exportedVideos,
            channels: [...channelMap.values()]
        };
    }

    function validateExportData(data, expectedVideoCount) {
        if (!data || data.format !== 'youtube-likes-migration') {
            throw new Error('Export format validation failed.');
        }

        if (!Array.isArray(data.videos) || !Array.isArray(data.channels)) {
            throw new Error('Export is missing its videos or channels array.');
        }

        if (!data.videos.length) {
            throw new Error('Export contains zero videos. Nothing was downloaded.');
        }

        if (data.videos.length !== expectedVideoCount) {
            throw new Error(
                `Export count mismatch: expected ${expectedVideoCount}, got ${data.videos.length}.`
            );
        }

        for (const video of data.videos) {
            if (!video || !/^[\w-]{11}$/.test(String(video.id || ''))) {
                throw new Error('An invalid video record was found. Export cancelled.');
            }
        }

        return true;
    }

    function downloadExport(data) {
        try {
            if (!data || !Array.isArray(data.videos) || !data.videos.length) {
                throw new Error('There are no videos to download.');
            }

            const json = JSON.stringify(data, null, 2);
            const verification = JSON.parse(json);

            if (
                !Array.isArray(verification.videos) ||
                verification.videos.length !== data.videos.length
            ) {
                throw new Error('The downloaded JSON failed its validation check.');
            }

            const blob = new Blob([json], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const link = makeElement('a', {
                href: url,
                download: `youtube-likes-migration-${new Date().toISOString().slice(0, 10)}.json`
            });

            link.style.display = 'none';
            document.body.appendChild(link);

            try {
                link.click();
            } finally {
                link.remove();
                setTimeout(() => URL.revokeObjectURL(url), 30000);
            }

            const collaboratorCount = data.videos.reduce(
                (total, video) =>
                    total + (Array.isArray(video.collaborators)
                        ? video.collaborators.length
                        : 0),
                0
            );

            updateSourceStatus(
                `Export download triggered: ${data.videos.length} videos, ` +
                `${data.channels.length} unique channels, ` +
                `${collaboratorCount} collaborators. Check your Downloads folder.`
            );

            return true;
        } catch (error) {
            console.error('[YTM] Download creation failed:', error);
            updateSourceStatus(`Export download failed: ${error.message}`);
            return false;
        }
    }

    function handleCompletedCollabJob(job) {
        if (!job || !job.complete || exportDownloadStarted) return;

        const runLockedExport = () => {
            const currentJob = readCollabJob();

            if (
                !currentJob ||
                !currentJob.complete ||
                currentJob.downloaded ||
                currentJob.createdAt !== job.createdAt
            ) return;

            try {
                const results = Array.isArray(currentJob.results)
                    ? currentJob.results
                    : [];

                const baseVideos = Array.isArray(currentJob.videos)
                    ? currentJob.videos
                    : [];

                if (!baseVideos.length) {
                    throw new Error('Completed job contains no videos.');
                }

                const validVideos = baseVideos.filter(item =>
                    item && /^[\w-]{11}$/.test(String(item.id || ''))
                );

                if (validVideos.length !== baseVideos.length) {
                    throw new Error('One or more video IDs are invalid.');
                }

                const chosen = validVideos.map(item => {
                    const result = results.find(r => r && r.id === item.id);

                    return {
                        id: item.id,
                        title: result?.title || item.title || `YouTube video ${item.id}`,
                        url: `https://www.youtube.com/watch?v=${item.id}`,
                        channelName: result?.uploader?.name || null,
                        channelId: result?.uploader?.id || null,
                        channelUrl: result?.uploader?.url || null,
                        uploader: result?.uploader || null,
                        collaborators: Array.isArray(result?.collaborators)
                            ? result.collaborators
                            : []
                    };
                });

                const data = buildExportData(chosen, results);
                validateExportData(data, validVideos.length);

                const downloadSucceeded = downloadExport(data);

                if (!downloadSucceeded) {
                    throw new Error('The browser download could not be triggered. The job remains available.');
                }

                const latest = readCollabJob();

                if (
                    latest &&
                    latest.createdAt === currentJob.createdAt &&
                    latest.complete
                ) {
                    latest.downloaded = true;
                    latest.downloadedAt = Date.now();
                    latest.downloadedBy = 'Stage 4.7.1';
                    writeCollabJob(latest);
                }

                exportDownloadStarted = true;
                exportInProgress = false;
                exportButton.disabled = false;

                renderSourceVideos();

                console.log('[YTM] Export completed and validated:', {
                    videos: data.videos.length,
                    channels: data.channels.length,
                    jobCreatedAt: currentJob.createdAt
                });
            } catch (error) {
                console.error('[YTM] Export handler failed:', error);

                exportDownloadStarted = false;
                exportInProgress = false;
                exportButton.disabled = false;

                updateSourceStatus(
                    `Export not completed: ${error.message} The completed job has been preserved for retry.`
                );
            }
        };

        if (navigator.locks && typeof navigator.locks.request === 'function') {
            navigator.locks.request(
                'ytm_stage46_collab_download_lock',
                { mode: 'exclusive' },
                runLockedExport
            ).catch(error => {
                console.error('[YTM] Export lock failed:', error);
                updateSourceStatus('Export lock failed. The completed job has been preserved.');
            });

            return;
        }

        try {
            const existingClaim = JSON.parse(
                localStorage.getItem(COLLAB_DOWNLOAD_LOCK_KEY) || 'null'
            );

            if (
                existingClaim &&
                existingClaim.createdAt === job.createdAt &&
                Date.now() - existingClaim.claimedAt < 120000
            ) return;

            const claim = {
                createdAt: job.createdAt,
                claimedAt: Date.now(),
                token: `${Date.now()}-${Math.random().toString(36).slice(2)}`
            };

            localStorage.setItem(COLLAB_DOWNLOAD_LOCK_KEY, JSON.stringify(claim));

            const verifiedClaim = JSON.parse(
                localStorage.getItem(COLLAB_DOWNLOAD_LOCK_KEY) || 'null'
            );

            if (verifiedClaim?.token !== claim.token) return;

            try {
                runLockedExport();
            } finally {
                const currentClaim = JSON.parse(
                    localStorage.getItem(COLLAB_DOWNLOAD_LOCK_KEY) || 'null'
                );

                if (currentClaim?.token === claim.token) {
                    localStorage.removeItem(COLLAB_DOWNLOAD_LOCK_KEY);
                }
            }
        } catch (error) {
            console.error('[YTM] Export fallback lock failed:', error);
            updateSourceStatus('Could not safely claim the export. Completed job preserved.');
        }
    }

    function startCollaboratorExport() {
        if (exportInProgress) {
            updateSourceStatus('An export is already in progress.');
            return;
        }

        const chosen = [...selected].map(id => videos.get(id)).filter(Boolean);

        if (!chosen.length) {
            updateSourceStatus('Select at least one video before exporting.');
            return;
        }

        const existingJob = readCollabJob();

        if (existingJob?.complete && !existingJob.downloaded) {
            handleCompletedCollabJob(existingJob);
            updateSourceStatus('Finishing the previous export first. Try again afterward.');
            return;
        }

        if (existingJob?.active) {
            if (recoverStaleCollabJob()) {
                updateSourceStatus('Abandoned extraction reset. Starting new export...');
            } else {
                const lastActivity =
                    Number(existingJob.lastHeartbeatAt) ||
                    Number(existingJob.createdAt) ||
                    Date.now();

                const seconds = Math.max(
                    1,
                    Math.ceil((COLLAB_STALE_TIMEOUT - (Date.now() - lastActivity)) / 1000)
                );

                updateSourceStatus(
                    `An extraction is running. Automatic recovery in ~${seconds}s if stuck.`
                );

                return;
            }
        }

        exportDownloadStarted = false;

        const job = {
            active: true,
            complete: false,
            downloaded: false,
            createdAt: Date.now(),
            lastHeartbeatAt: Date.now(),
            index: 0,
            processingId: null,
            videos: chosen.map(v => ({
                id: v.id,
                title: v.title,
                url: v.url
            })),
            results: []
        };

        writeCollabJob(job);

        exportInProgress = true;
        exportButton.disabled = true;

        updateSourceStatus(
            `Auto-export started: 0/${chosen.length}. Opening YouTube tab...`
        );

        const tab = window.open(chosen[0].url, '_blank');

        if (!tab) {
            localStorage.removeItem(COLLAB_JOB_KEY);
            exportInProgress = false;
            exportButton.disabled = false;

            updateSourceStatus('Pop-up blocked. Allow pop-ups for YouTube and retry.');
        }
    }

    scanButton.addEventListener('click', fastScan);
    fullScanButton.addEventListener('click', fullScan);
    exportButton.addEventListener('click', startCollaboratorExport);
    search.addEventListener('input', renderSourceVideos);

    selectAllButton.addEventListener('click', () => {
        const query = search.value.trim().toLowerCase();

        for (const video of videos.values()) {
            if (video.title.toLowerCase().includes(query)) selected.add(video.id);
        }

        renderSourceVideos();
    });

    clearButton.addEventListener('click', () => {
        selected.clear();
        renderSourceVideos();
    });

    refreshButton.addEventListener('click', renderSourceVideos);

    // -------- Import --------

    function setImportStatus(message) {
        importStatus.textContent = message;
    }

    function mergeImport(data) {
        if (
            !data ||
            data.format !== 'youtube-likes-migration' ||
            data.version !== 1 ||
            !Array.isArray(data.videos)
        ) {
            throw new Error('This is not a supported migration JSON file.');
        }

        const videoMap = new Map(migration.videos.map(v => [v.id, v]));
        let addedVideos = 0;

        for (const raw of data.videos) {
            const video = normaliseVideo(raw);
            if (!video) continue;

            if (!videoMap.has(video.id)) {
                videoMap.set(video.id, {
                    ...video,
                    done: false,
                    unliked: false
                });

                addedVideos++;
            } else {
                const existing = videoMap.get(video.id);

                existing.title = existing.title || video.title;
                existing.channelName = existing.channelName || video.channelName;
                existing.channelId = existing.channelId || video.channelId;
                existing.channelUrl = existing.channelUrl || video.channelUrl;
                existing.uploader = existing.uploader || video.uploader;

                const collaboratorMap = new Map();

                for (const channel of [
                    ...(Array.isArray(existing.collaborators) ? existing.collaborators : []),
                    ...(Array.isArray(video.collaborators) ? video.collaborators : [])
                ]) {
                    const normalised = normaliseChannel(channel);

                    if (normalised) {
                        collaboratorMap.set(normalised.url, normalised);
                    }
                }

                existing.collaborators = [...collaboratorMap.values()];
            }
        }

        const channelMap = new Map(migration.channels.map(c => [c.url, c]));
        const incoming = Array.isArray(data.channels) ? [...data.channels] : [];

        for (const raw of data.videos) {
            if (!raw || typeof raw !== 'object') continue;

            incoming.push({
                name: raw.channelName,
                id: raw.channelId,
                url: raw.channelUrl
            });

            if (raw.uploader) incoming.push(raw.uploader);

            if (Array.isArray(raw.collaborators)) {
                incoming.push(...raw.collaborators);
            }
        }

        let addedChannels = 0;

        for (const raw of incoming) {
            const channel = normaliseChannel(raw);
            if (!channel) continue;

            if (!channelMap.has(channel.url)) {
                channelMap.set(channel.url, {
                    ...channel,
                    done: false,
                    unsubscribed: false
                });

                addedChannels++;
            } else if (!channelMap.get(channel.url).name && channel.name) {
                channelMap.get(channel.url).name = channel.name;
            }
        }

        migration.videos = [...videoMap.values()];
        migration.channels = [...channelMap.values()];

        saveState();
        renderQueue();

        setImportStatus(
            `Import successful: ${addedVideos} new videos and ` +
            `${addedChannels} new channels added. ${progressText()}`
        );
    }

    fileInput.addEventListener('change', () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;

        const reader = new FileReader();

        reader.onload = () => {
            try {
                mergeImport(JSON.parse(String(reader.result)));
                fileLabel.firstChild.textContent = `Loaded: ${file.name}`;
            } catch (error) {
                console.error('[YTM] Import failed:', error);
                setImportStatus(`Import failed: ${error.message}`);
            }

            fileInput.value = '';
        };

        reader.onerror = () => setImportStatus('Could not read that file.');
        reader.readAsText(file);
    });

    function currentItems() {
        return activeQueue === 'videos'
            ? migration.videos
            : migration.channels;
    }

    // -------- Shared State Updates --------

    function readTask(key) {
        try {
            return JSON.parse(localStorage.getItem(key) || 'null');
        } catch (_) {
            return null;
        }
    }

    function updateItemStatus(type, id, field, value, statusLabel) {
        const latest = loadState();

        const list = type === 'video'
            ? latest.videos
            : latest.channels;

        const item = list.find(x =>
            type === 'video' ? x.id === id : x.url === id
        );

        if (item) {
            item[field] = value;

            if (type === 'video' && value) {
                if (field === 'done') {
                    item.unliked = false;
                } else if (field === 'unliked') {
                    item.done = false;
                }
            }

            if (type === 'channel' && value) {
                if (field === 'done') item.unsubscribed = false;
                if (field === 'unsubscribed') item.done = false;
            }
        }

        localStorage.setItem(STORAGE_KEY, JSON.stringify(latest));

        migration = latest;
        paused = latest.paused;

        renderQueue();
        setImportStatus(`${statusLabel}. ${progressText()}`);
    }

    // -------- Like & Subscribe Button Detection --------

    function findLikeButton() {
        for (const button of document.querySelectorAll(
            'button[aria-pressed], yt-button-shape button'
        )) {
            if (panel.contains(button) || !visible(button)) continue;

            const label = buttonLabel(button);

            if (
                label.includes('like') &&
                !label.includes('dislike') &&
                button.hasAttribute('aria-pressed')
            ) return button;
        }

        return null;
    }

    function findSubscribeButton() {
        const selectors = [
            'yt-subscribe-button-view-model button',
            'ytd-subscribe-button-renderer button',
            'ytd-subscribe-button-renderer tp-yt-paper-button',
            'ytd-subscribe-button-renderer [role="button"]'
        ];

        for (const selector of selectors) {
            for (const button of document.querySelectorAll(selector)) {
                if (panel.contains(button) || !visible(button)) continue;

                const label = buttonLabel(button);

                if (/unsubscribe|subscribed|subscribe/.test(label)) return button;
            }
        }

        return null;
    }

    function subscriptionState(button) {
        const label = buttonLabel(button);

        if (label.includes('unsubscribe') || label.includes('subscribed')) {
            return 'subscribed';
        }

        if (/\bsubscribe\b/.test(label)) return 'unsubscribed';

        return 'unknown';
    }

    function stripChannelSubpath(pathname) {
        return normalisePath(pathname).replace(
            /\/(featured|videos|shorts|streams|releases|podcasts|playlists|community|posts|channels|about)$/i,
            ''
        ) || '/';
    }

    function channelMatches(url) {
        try {
            const expected = new URL(url);

            const currentPath = stripChannelSubpath(location.pathname).toLowerCase();
            const expectedPath = stripChannelSubpath(expected.pathname).toLowerCase();

            if (
                currentPath === expectedPath ||
                currentPath.startsWith(expectedPath + '/')
            ) return true;

            const canonicalLink = document.querySelector('link[rel="canonical"]');

            if (canonicalLink && canonicalLink.href) {
                const canonicalPath = stripChannelSubpath(
                    new URL(canonicalLink.href).pathname
                ).toLowerCase();

                if (
                    canonicalPath === expectedPath ||
                    canonicalPath === currentPath
                ) return true;
            }

            return false;
        } catch (_) {
            return false;
        }
    }

    // -------- Forward Like Operation --------

    async function processLikeTask() {
        if (likeBusy) return;

        const task = readTask(LIKE_TASK_KEY);

        if (!task || !task.videoId || getCurrentVideoId() !== task.videoId) return;

        if (Date.now() - Number(task.createdAt || 0) > TASK_TIMEOUT) {
            localStorage.removeItem(LIKE_TASK_KEY);
            return;
        }

        likeBusy = true;

        try {
            let button = null;

            for (let i = 0; i < 60; i++) {
                button = findLikeButton();
                if (button) break;
                await sleep(400);
            }

            if (!button) throw new Error('Could not find the Like button.');

            let state = button.getAttribute('aria-pressed');

            if (state === 'true') {
                updateItemStatus('video', task.videoId, 'done', true, 'LIKE CONFIRMED');
                localStorage.removeItem(LIKE_TASK_KEY);
                return;
            }

            if (state !== 'false') {
                throw new Error('Could not verify the Like state safely.');
            }

            triggerClick(button);

            for (let i = 0; i < 24; i++) {
                await sleep(400);

                button = findLikeButton();
                state = button?.getAttribute('aria-pressed');

                if (state === 'true') {
                    updateItemStatus('video', task.videoId, 'done', true, 'LIKE CONFIRMED');
                    localStorage.removeItem(LIKE_TASK_KEY);
                    return;
                }
            }

            throw new Error('YouTube did not confirm the Like.');
        } catch (error) {
            console.error('[YTM] Like operation failed:', error);
            localStorage.removeItem(LIKE_TASK_KEY);
            alert(`Migrator: ${error.message}`);
        } finally {
            likeBusy = false;
        }
    }

    function startAutomaticLike(item) {
        if (paused) {
            setImportStatus('Queue is stopped. Press Resume queue first.');
            return;
        }

        const existingTask = readTask(LIKE_TASK_KEY);

        if (existingTask) {
            const age = Date.now() - Number(existingTask.createdAt || 0);

            if (age > TASK_TIMEOUT) {
                localStorage.removeItem(LIKE_TASK_KEY);
            } else {
                setImportStatus('Another Like operation is pending. Finish that tab first.');
                return;
            }
        }

        localStorage.setItem(
            LIKE_TASK_KEY,
            JSON.stringify({
                videoId: item.id,
                createdAt: Date.now()
            })
        );

        const tab = window.open(
            `https://www.youtube.com/watch?v=${item.id}`,
            '_blank'
        );

        if (!tab) {
            localStorage.removeItem(LIKE_TASK_KEY);
            setImportStatus('Pop-up blocked. Allow pop-ups for YouTube and retry.');
            return;
        }

        setImportStatus(`Opening "${item.title}" to Like...`);
    }

    // -------- Forward Subscribe Operation --------

    async function processSubscribeTask() {
        if (subscribeBusy) return;

        const task = readTask(SUB_TASK_KEY);

        if (!task || !task.channelUrl) return;

        const expected = safeUrl(task.channelUrl);

        if (!expected || Date.now() - Number(task.createdAt || 0) > TASK_TIMEOUT) {
            localStorage.removeItem(SUB_TASK_KEY);
            return;
        }

        if (!channelMatches(task.channelUrl)) return;

        subscribeBusy = true;

        try {
            let button = null;

            for (let i = 0; i < 60; i++) {
                button = findSubscribeButton();
                if (button) break;
                await sleep(400);
            }

            if (!button) throw new Error('Could not find YouTube’s Subscribe button.');

            let state = subscriptionState(button);

            if (state === 'subscribed') {
                updateItemStatus('channel', task.channelUrl, 'done', true, 'SUBSCRIPTION CONFIRMED');
                localStorage.removeItem(SUB_TASK_KEY);
                return;
            }

            if (state !== 'unsubscribed') {
                throw new Error('Subscribe button state unclear.');
            }

            triggerClick(button);

            for (let i = 0; i < 40; i++) {
                await sleep(400);

                button = findSubscribeButton();

                if (button && subscriptionState(button) === 'subscribed') {
                    updateItemStatus('channel', task.channelUrl, 'done', true, 'SUBSCRIPTION CONFIRMED');
                    localStorage.removeItem(SUB_TASK_KEY);
                    return;
                }
            }

            throw new Error('YouTube did not confirm the subscription.');
        } catch (error) {
            console.error('[YTM] Subscribe operation failed:', error);
            localStorage.removeItem(SUB_TASK_KEY);
            alert(`Migrator: ${error.message}`);
        } finally {
            subscribeBusy = false;
        }
    }

    function startAutomaticSubscribe(item) {
        if (paused) {
            setImportStatus('Queue is stopped. Press Resume queue first.');
            return;
        }

        const existingTask = readTask(SUB_TASK_KEY);

        if (existingTask) {
            const age = Date.now() - Number(existingTask.createdAt || 0);

            if (age > TASK_TIMEOUT) {
                localStorage.removeItem(SUB_TASK_KEY);
            } else {
                setImportStatus('Another Subscribe operation is pending. Finish that channel tab first.');
                return;
            }
        }

        localStorage.setItem(
            SUB_TASK_KEY,
            JSON.stringify({
                channelUrl: item.url,
                createdAt: Date.now()
            })
        );

        const tab = window.open(item.url, '_blank');

        if (!tab) {
            localStorage.removeItem(SUB_TASK_KEY);
            setImportStatus('Pop-up blocked. Allow pop-ups for YouTube and retry.');
            return;
        }

        setImportStatus(`Opening "${item.name}" to Subscribe...`);
    }

    // -------- Reverse Operations (Unlike & Unsubscribe) --------

    function getReverseTask() {
        return readTask(REVERSE_TASK_KEY);
    }

    function saveReverseTask(task) {
        localStorage.setItem(REVERSE_TASK_KEY, JSON.stringify(task));
    }

    function removeReverseTask() {
        localStorage.removeItem(REVERSE_TASK_KEY);
    }

    function findUnsubscribeMenuItem() {
        const selectors = [
            'ytd-menu-service-item-renderer',
            'ytd-menu-navigation-item-renderer',
            'yt-list-item-view-model',
            '[role="menuitem"]',
            'tp-yt-paper-item'
        ];

        const candidates = [];

        for (const selector of selectors) {
            for (const element of document.querySelectorAll(selector)) {
                if (panel.contains(element) || !visible(element)) continue;

                const text = (element.innerText || element.textContent || '')
                    .replace(/\s+/g, ' ').trim().toLowerCase();

                if (text === 'unsubscribe') candidates.push(element);
            }
        }

        const menuItem = candidates.find(el =>
            el.matches('ytd-menu-service-item-renderer')
        );

        if (menuItem) return menuItem;

        candidates.sort((a, b) =>
            a.querySelectorAll('*').length - b.querySelectorAll('*').length
        );

        return candidates[0] || null;
    }

    function findUnsubscribeConfirmationButton() {
        const containers = [
            ...document.querySelectorAll(
                'yt-confirm-dialog-renderer, yt-dialog-view-model, ytd-popup-container, ' +
                'tp-yt-paper-dialog, [role="dialog"], dialog'
            )
        ].filter(visible);

        const searchRoots = containers.length ? containers : [document.body];

        for (const root of searchRoots) {
            if (panel.contains(root)) continue;

            const containerText = (root.innerText || root.textContent || '')
                .replace(/\s+/g, ' ').trim().toLowerCase();

            if (root !== document.body && !containerText.includes('unsubscribe')) continue;

            const candidates = root.querySelectorAll(
                '#confirm-button button, #confirm-button, yt-button-shape button, ' +
                'button, [role="button"], tp-yt-paper-button'
            );

            for (const el of candidates) {
                if (panel.contains(el) || !visible(el)) continue;

                const label = buttonLabel(el);

                if (label === 'unsubscribe' || label.startsWith('unsubscribe ')) {
                    return el.querySelector('button') || el;
                }
            }
        }

        return null;
    }

    async function waitForSubscribeButton(timeout = 30000) {
        const end = Date.now() + timeout;

        while (Date.now() < end) {
            const button = findSubscribeButton();

            if (button) return button;

            await sleep(400);
        }

        return null;
    }

    async function waitForUnsubscribed(timeout = 20000) {
        const end = Date.now() + timeout;

        while (Date.now() < end) {
            const button = findSubscribeButton();

            if (button && subscriptionState(button) === 'unsubscribed') {
                return true;
            }

            await sleep(400);
        }

        return false;
    }

    async function processUnlike() {
        let button = null;

        for (let i = 0; i < 60; i++) {
            button = findLikeButton();
            if (button) break;
            await sleep(400);
        }

        if (!button) throw new Error('Could not find the Like button.');

        const state = button.getAttribute('aria-pressed');

        // Already unliked: do nothing.
        if (state === 'false') return;

        if (state !== 'true') {
            throw new Error('Could not determine the Like status safely.');
        }

        // Click the Like button only. Never click Dislike.
        triggerClick(button);

        for (let i = 0; i < 40; i++) {
            await sleep(400);

            button = findLikeButton();

            if (button && button.getAttribute('aria-pressed') === 'false') {
                return;
            }
        }

        throw new Error('YouTube did not confirm the Unlike operation.');
    }

    async function processUnsubscribe() {
        let button = await waitForSubscribeButton();

        if (!button) throw new Error('Could not find the channel Subscribe button.');

        const state = subscriptionState(button);

        if (state === 'unsubscribed') return;

        if (state !== 'subscribed') {
            throw new Error('Could not identify the subscription state.');
        }

        triggerClick(button);

        let menuClicked = false;

        for (let i = 0; i < 40; i++) {
            await sleep(400);

            const menuItem = findUnsubscribeMenuItem();

            if (menuItem) {
                const target =
                    menuItem.querySelector('#content') ||
                    menuItem.querySelector('tp-yt-paper-item') ||
                    menuItem.querySelector('[role="menuitem"]') ||
                    menuItem;

                triggerClick(target);
                menuClicked = true;
                break;
            }

            button = findSubscribeButton();

            if (button && subscriptionState(button) === 'unsubscribed') {
                return;
            }
        }

        if (!menuClicked) {
            if (await waitForUnsubscribed(2000)) return;

            throw new Error('Could not find the Unsubscribe option in the dropdown.');
        }

        let confirmationClicked = false;

        for (let i = 0; i < 40; i++) {
            await sleep(400);

            const confirmButton = findUnsubscribeConfirmationButton();

            if (confirmButton) {
                triggerClick(confirmButton);
                confirmationClicked = true;
                break;
            }

            button = findSubscribeButton();

            if (button && subscriptionState(button) === 'unsubscribed') {
                return;
            }
        }

        if (!confirmationClicked) {
            if (await waitForUnsubscribed(3000)) return;

            throw new Error('Confirmation button was not found.');
        }

        if (await waitForUnsubscribed(20000)) return;

        throw new Error('YouTube did not confirm the channel was unsubscribed.');
    }

    async function processReverseTask() {
        if (reverseBusy) return;

        const task = getReverseTask();

        if (!task || !task.type) return;

        const age = Date.now() - Number(task.updatedAt || task.createdAt || 0);

        if (age > 90000 && task.status === 'processing') {
            task.status = 'pending';
            task.updatedAt = Date.now();
            saveReverseTask(task);
        }

        if (task.type === 'unlike') {
            if (getCurrentVideoId() !== task.id) return;
        } else if (task.type === 'unsubscribe') {
            if (!channelMatches(task.url)) return;
        } else {
            removeReverseTask();
            return;
        }

        if (task.status === 'done') return;

        reverseBusy = true;
        task.status = 'processing';
        task.updatedAt = Date.now();

        saveReverseTask(task);
        setImportStatus('Processing reverse operation on YouTube...');

        try {
            if (task.type === 'unlike') {
                await processUnlike();

                updateItemStatus(
                    'video',
                    task.id,
                    'unliked',
                    true,
                    'UNLIKE CONFIRMED'
                );
            } else {
                await processUnsubscribe();

                updateItemStatus(
                    'channel',
                    task.url,
                    'unsubscribed',
                    true,
                    'UNSUBSCRIBE CONFIRMED'
                );
            }

            removeReverseTask();
        } catch (error) {
            console.error('[YTM] Reverse operation failed:', error);

            task.status = 'failed';
            task.error = error.message;
            task.updatedAt = Date.now();

            saveReverseTask(task);
            setImportStatus(`Not completed: ${error.message}`);
        } finally {
            reverseBusy = false;
        }
    }

    function startReverseTask(type, item) {
        if (paused) {
            setImportStatus('Queue is stopped. Press Resume queue first.');
            return;
        }

        const existing = getReverseTask();

        if (existing) {
            const age = Date.now() - Number(
                existing.updatedAt || existing.createdAt || 0
            );

            if (
                existing.status === 'failed' ||
                age > 90000 ||
                (!reverseBusy && existing.status === 'processing')
            ) {
                removeReverseTask();
            } else {
                setImportStatus(
                    'Another reverse operation is still running. Wait or click Clear active task.'
                );

                return;
            }
        }

        if (type === 'unsubscribe' && !confirm(`Unsubscribe from "${item.name}"?`)) {
            return;
        }

        if (type === 'unlike' && !confirm(`Remove your Like from "${item.title}"?`)) {
            return;
        }

        const task = type === 'unlike'
            ? {
                type,
                id: item.id,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                status: 'pending'
            }
            : {
                type,
                url: item.url,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                status: 'pending'
            };

        saveReverseTask(task);

        const target = type === 'unlike'
            ? `https://www.youtube.com/watch?v=${item.id}`
            : item.url;

        const tab = window.open(target, '_blank');

        if (!tab) {
            removeReverseTask();
            setImportStatus('Pop-up blocked. Allow pop-ups for YouTube and retry.');
            return;
        }

        setImportStatus(`Opening YouTube to ${type}...`);
    }

    // -------- Stage 4.7 Bulk Actions --------

    function readBulkTask() {
        return readTask(BULK_TASK_KEY);
    }

    function saveBulkTask(task) {
        task.updatedAt = Date.now();
        localStorage.setItem(BULK_TASK_KEY, JSON.stringify(task));
    }

    function bulkTargetUrl(task, item) {
        return item.url;
    }

    function bulkItemMatches(task, item) {
        if (task.type === 'like' || task.type === 'unlike') {
            return getCurrentVideoId() === item.id;
        }

        return channelMatches(item.url);
    }

    function bulkProgressMessage(task) {
        return `Bulk ${task.type}: ${Math.min(task.index, task.items.length)}/${task.items.length}`;
    }

    async function processBulkTask() {
        if (bulkBusy) return;

        const task = readBulkTask();

        if (!task || task.status !== 'running') return;
        if (!Array.isArray(task.items) || task.index >= task.items.length) return;

        const item = task.items[task.index];

        if (!item || !bulkItemMatches(task, item)) return;

        if (paused || loadState().paused) return;

        if (task.processingAt && Date.now() - task.processingAt < 90000) return;

        bulkBusy = true;
        task.processingAt = Date.now();
        saveBulkTask(task);
        setImportStatus(bulkProgressMessage(task));

        try {
            if (paused || loadState().paused) return;

            if (task.type === 'like') {
                let button = null;

                for (let i = 0; i < 60; i++) {
                    button = findLikeButton();
                    if (button) break;
                    await sleep(400);
                }

                if (!button) throw new Error('Could not find the Like button.');

                let state = button.getAttribute('aria-pressed');

                if (state !== 'true') {
                    if (state !== 'false') {
                        throw new Error('Like state could not be verified.');
                    }

                    triggerClick(button);

                    for (let i = 0; i < 30; i++) {
                        await sleep(400);
                        button = findLikeButton();
                        state = button?.getAttribute('aria-pressed');

                        if (state === 'true') break;
                    }
                }

                if (state !== 'true') {
                    throw new Error('YouTube did not confirm the Like.');
                }

                updateItemStatus('video', item.id, 'done', true, 'LIKE CONFIRMED');
            } else if (task.type === 'unlike') {
                await processUnlike();

                updateItemStatus(
                    'video',
                    item.id,
                    'unliked',
                    true,
                    'UNLIKE CONFIRMED'
                );
            } else if (task.type === 'subscribe') {
                let button = null;

                for (let i = 0; i < 60; i++) {
                    button = findSubscribeButton();
                    if (button) break;
                    await sleep(400);
                }

                if (!button) throw new Error('Could not find the Subscribe button.');

                let state = subscriptionState(button);

                if (state !== 'subscribed') {
                    if (state !== 'unsubscribed') {
                        throw new Error('Subscription state could not be verified.');
                    }

                    triggerClick(button);

                    for (let i = 0; i < 40; i++) {
                        await sleep(400);
                        button = findSubscribeButton();
                        state = button ? subscriptionState(button) : 'unknown';

                        if (state === 'subscribed') break;
                    }
                }

                if (state !== 'subscribed') {
                    throw new Error('YouTube did not confirm the subscription.');
                }

                updateItemStatus('channel', item.url, 'done', true, 'SUBSCRIPTION CONFIRMED');
            } else if (task.type === 'unsubscribe') {
                await processUnsubscribe();

                updateItemStatus(
                    'channel',
                    item.url,
                    'unsubscribed',
                    true,
                    'UNSUBSCRIBE CONFIRMED'
                );
            } else {
                throw new Error('Unknown bulk operation.');
            }

            const latest = readBulkTask();

            if (!latest || latest.createdAt !== task.createdAt) return;

            latest.index++;
            latest.processingAt = null;
            latest.error = null;

            if (latest.index >= latest.items.length) {
                latest.status = 'complete';
                latest.completedAt = Date.now();
                saveBulkTask(latest);

                setImportStatus(
                    `Bulk ${latest.type} completed: ${latest.items.length}/${latest.items.length}. ${progressText()}`
                );

                return;
            }

            saveBulkTask(latest);

            if (paused || loadState().paused) {
                latest.status = 'paused';
                latest.processingAt = null;
                saveBulkTask(latest);

                setImportStatus(
                    `Bulk ${latest.type} paused at ${latest.index}/${latest.items.length}.`
                );

                return;
            }

            setImportStatus(bulkProgressMessage(latest));
            location.replace(bulkTargetUrl(latest, latest.items[latest.index]));
        } catch (error) {
            console.error('[YTM] Bulk action failed:', error);

            const latest = readBulkTask();

            if (latest && latest.createdAt === task.createdAt) {
                latest.status = 'failed';
                latest.processingAt = null;
                latest.error = error.message;
                saveBulkTask(latest);
            }

            setImportStatus(
                `Bulk ${task.type} stopped at ${task.index + 1}/${task.items.length}: ${error.message}. Use Resume queue to retry this item.`
            );
        } finally {
            bulkBusy = false;
        }
    }

    function startBulkAction(type) {
        if (paused) {
            setImportStatus('Queue is stopped. Press Resume queue first.');
            return;
        }

        const existingBulk = readBulkTask();

        if (existingBulk && ['running', 'paused', 'failed'].includes(existingBulk.status)) {
            setImportStatus('A bulk operation already exists. Resume it or clear the active task first.');
            return;
        }

        if (
            readTask(LIKE_TASK_KEY) ||
            readTask(SUB_TASK_KEY) ||
            readTask(REVERSE_TASK_KEY)
        ) {
            setImportStatus('Finish or clear the existing individual task before starting a bulk operation.');
            return;
        }

        if (type === 'unlike' &&
            !confirm('Remove your Like from every imported video that is not already marked Unliked?')) return;

        if (type === 'unsubscribe' &&
            !confirm('Unsubscribe from every imported channel that is not already marked Unsubscribed?')) return;

        let items = [];

        if (type === 'like') {
            items = migration.videos
                .filter(v => !v.done)
                .map(v => ({ id: v.id, url: v.url, label: v.title }));
        } else if (type === 'unlike') {
            items = migration.videos
                .filter(v => !v.unliked)
                .map(v => ({ id: v.id, url: v.url, label: v.title }));
        } else if (type === 'subscribe') {
            items = migration.channels
                .filter(c => !c.done)
                .map(c => ({ url: c.url, label: c.name }));
        } else if (type === 'unsubscribe') {
            items = migration.channels
                .filter(c => !c.unsubscribed)
                .map(c => ({ url: c.url, label: c.name }));
        }

        if (!items.length) {
            setImportStatus(`Nothing to process for ${type}. ${progressText()}`);
            return;
        }

        const task = {
            type,
            items,
            index: 0,
            status: 'running',
            createdAt: Date.now(),
            updatedAt: Date.now(),
            processingAt: null,
            error: null
        };

        saveBulkTask(task);

        const tab = window.open(bulkTargetUrl(task, items[0]), '_blank');

        if (!tab) {
            task.status = 'failed';
            task.error = 'Pop-up blocked.';
            saveBulkTask(task);

            setImportStatus('Pop-up blocked. Allow pop-ups for YouTube and retry.');
            return;
        }

        setImportStatus(`Bulk ${type} started: 0/${items.length}.`);
    }

    likeAllButton.addEventListener('click', () => startBulkAction('like'));
    unlikeAllButton.addEventListener('click', () => startBulkAction('unlike'));
    subscribeAllButton.addEventListener('click', () => startBulkAction('subscribe'));
    unsubscribeAllButton.addEventListener('click', () => startBulkAction('unsubscribe'));

    // -------- Queue Rendering --------

    function renderQueue() {
        queueList.replaceChildren();

        const query = importSearch.value.trim().toLowerCase();

        const items = currentItems().filter(item =>
            `${item.title || ''} ${item.name || ''} ${item.channelName || ''}`
                .toLowerCase().includes(query)
        );

        if (!items.length) {
            queueList.appendChild(makeElement(
                'div',
                { style: 'padding:18px;color:#aaa;' },
                currentItems().length
                    ? 'No matching items.'
                    : activeQueue === 'videos'
                        ? 'No imported videos yet.'
                        : 'No imported channels yet.'
            ));
        }

        for (const item of items) {
            const row = makeElement('div', { class: 'ytm-queue-item' });

            if (activeQueue === 'videos') {
                const thumb = makeElement('img', {
                    class: 'ytm-queue-thumb',
                    src: `https://i.ytimg.com/vi/${item.id}/mqdefault.jpg`,
                    alt: item.title
                });

                thumb.addEventListener('error', () => {
                    if (!thumb.dataset.fallback) {
                        thumb.dataset.fallback = '1';
                        thumb.src = `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`;
                    }
                });

                row.appendChild(thumb);
            } else {
                row.appendChild(makeElement(
                    'div',
                    {
                        class: 'ytm-queue-thumb',
                        style: 'display:flex;align-items:center;justify-content:center;font-size:28px;color:#aaa;'
                    },
                    '♫'
                ));
            }

            const info = makeElement('div', { class: 'ytm-queue-info' });

            info.appendChild(makeElement(
                'div',
                { class: 'ytm-queue-title' },
                activeQueue === 'videos' ? item.title : item.name
            ));

            if (activeQueue === 'videos' && item.channelName) {
                info.appendChild(makeElement(
                    'div',
                    { class: 'ytm-queue-sub' },
                    `Channel: ${item.channelName}`
                ));
            }

            const badges = makeElement('div', { class: 'ytm-badge-row' });

            if (item.done) {
                badges.appendChild(makeElement(
                    'span',
                    { class: 'ytm-done' },
                    activeQueue === 'videos' ? '✓ LIKED' : '✓ SUBSCRIBED'
                ));
            }

            if (activeQueue === 'videos' && item.unliked) {
                badges.appendChild(makeElement(
                    'span',
                    { class: 'ytm-undone' },
                    '✕ UNLIKED'
                ));
            }

            if (activeQueue === 'channels' && item.unsubscribed) {
                badges.appendChild(makeElement(
                    'span',
                    { class: 'ytm-undone' },
                    '✕ UNSUBSCRIBED'
                ));
            }

            if (badges.childNodes.length) info.appendChild(badges);

            const buttons = makeElement('div', { class: 'ytm-queue-buttons' });

            if (activeQueue === 'videos') {
                const likeButton = makeElement(
                    'button',
                    {},
                    item.done ? 'Liked ✓' : 'Like video'
                );

                likeButton.disabled = !!item.done;
                likeButton.addEventListener('click', () => startAutomaticLike(item));

                const unlikeButton = makeElement(
                    'button',
                    { class: 'ytm-btn-reverse' },
                    item.unliked ? 'Unliked ✓' : 'Unlike video'
                );

                unlikeButton.disabled = !!item.unliked;
                unlikeButton.addEventListener(
                    'click',
                    () => startReverseTask('unlike', item)
                );

                const openButton = makeElement('button', {}, 'Open video');
                openButton.addEventListener(
                    'click',
                    () => window.open(item.url, '_blank')
                );

                buttons.append(likeButton, unlikeButton, openButton);
            } else {
                const subscribeButton = makeElement(
                    'button',
                    {},
                    item.done ? 'Subscribed ✓' : 'Subscribe'
                );

                subscribeButton.disabled = !!item.done;
                subscribeButton.addEventListener(
                    'click',
                    () => startAutomaticSubscribe(item)
                );

                const unsubButton = makeElement(
                    'button',
                    { class: 'ytm-btn-reverse' },
                    item.unsubscribed ? 'Unsubscribed ✓' : 'Unsubscribe'
                );

                unsubButton.disabled = !!item.unsubscribed;
                unsubButton.addEventListener(
                    'click',
                    () => startReverseTask('unsubscribe', item)
                );

                const openButton = makeElement('button', {}, 'Open channel');
                openButton.addEventListener(
                    'click',
                    () => window.open(item.url, '_blank')
                );

                buttons.append(subscribeButton, unsubButton, openButton);
            }

            if (item.done || item.unliked || item.unsubscribed) {
                const resetButton = makeElement('button', {}, 'Reset');

                resetButton.addEventListener('click', () => {
                    item.done = false;
                    item.unliked = false;
                    item.unsubscribed = false;

                    saveState();
                    renderQueue();

                    setImportStatus(`Item status reset. ${progressText()}`);
                });

                buttons.appendChild(resetButton);
            }

            info.appendChild(buttons);
            row.appendChild(info);
            queueList.appendChild(row);
        }

        videoQueueTab.classList.toggle('active', activeQueue === 'videos');
        channelQueueTab.classList.toggle('active', activeQueue === 'channels');

        const bulkTask = readBulkTask();

        if (bulkTask && ['running', 'paused', 'failed'].includes(bulkTask.status)) {
            pauseButton.textContent = bulkTask.status === 'failed'
                ? 'Retry bulk item'
                : paused ? 'Resume queue' : 'Stop queue';
        } else {
            pauseButton.textContent = paused ? 'Resume queue' : 'Stop queue';
        }

        if (
            !importStatus.textContent ||
            importStatus.textContent === 'No migration file imported yet.'
        ) {
            setImportStatus(progressText());
        }
    }

    videoQueueTab.addEventListener('click', () => {
        activeQueue = 'videos';
        renderQueue();
    });

    channelQueueTab.addEventListener('click', () => {
        activeQueue = 'channels';
        renderQueue();
    });

    importSearch.addEventListener('input', renderQueue);

    pauseButton.addEventListener('click', () => {
        let bulkTask = readBulkTask();

        if (bulkTask && bulkTask.status === 'failed' && !paused) {
            bulkTask.status = 'running';
            bulkTask.processingAt = null;
            bulkTask.error = null;
            saveBulkTask(bulkTask);

            if (bulkTask.index < bulkTask.items.length) {
                const target = bulkTargetUrl(
                    bulkTask,
                    bulkTask.items[bulkTask.index]
                );

                const tab = window.open(target, '_blank');

                if (!tab) {
                    bulkTask.status = 'failed';
                    bulkTask.error = 'Pop-up blocked.';
                    saveBulkTask(bulkTask);
                    setImportStatus('Pop-up blocked. Allow pop-ups and retry.');
                    renderQueue();
                    return;
                }
            }

            setImportStatus(`Retrying bulk ${bulkTask.type} at item ${bulkTask.index + 1}/${bulkTask.items.length}.`);
            renderQueue();
            return;
        }

        paused = !paused;
        saveState();

        bulkTask = readBulkTask();

        if (bulkTask && ['running', 'paused'].includes(bulkTask.status)) {
            if (paused) {
                bulkTask.status = 'paused';
                saveBulkTask(bulkTask);
            } else {
                bulkTask.status = 'running';
                bulkTask.processingAt = null;
                saveBulkTask(bulkTask);

                if (bulkTask.index < bulkTask.items.length) {
                    const target = bulkTargetUrl(
                        bulkTask,
                        bulkTask.items[bulkTask.index]
                    );

                    const tab = window.open(target, '_blank');

                    if (!tab) {
                        bulkTask.status = 'paused';
                        saveBulkTask(bulkTask);
                        setImportStatus('Pop-up blocked. Allow pop-ups and press Resume queue again.');
                        renderQueue();
                        return;
                    }
                }
            }
        }

        renderQueue();

        setImportStatus(
            paused
                ? 'Queue stopped. Progress saved.'
                : `Queue resumed. ${progressText()}`
        );
    });

    clearCompletedButton.addEventListener('click', () => {
        const before = migration.videos.length + migration.channels.length;

        migration.videos = migration.videos.filter(
            v => !v.done && !v.unliked
        );

        migration.channels = migration.channels.filter(
            c => !c.done && !c.unsubscribed
        );

        const removed =
            before - migration.videos.length - migration.channels.length;

        saveState();
        renderQueue();

        setImportStatus(`${removed} completed item(s) cleared. ${progressText()}`);
    });

    clearStuckButton.addEventListener('click', () => {
        localStorage.removeItem(LIKE_TASK_KEY);
        localStorage.removeItem(SUB_TASK_KEY);
        localStorage.removeItem(REVERSE_TASK_KEY);
        localStorage.removeItem(BULK_TASK_KEY);

        reverseBusy = false;
        likeBusy = false;
        subscribeBusy = false;
        bulkBusy = false;

        setImportStatus('All active/stuck tasks cleared.');
        renderQueue();
    });

    // -------- Cross-Tab Synchronisation & SPA Navigation --------

    window.addEventListener('storage', event => {
        if (event.key === STORAGE_KEY) {
            migration = loadState();
            paused = migration.paused;

            renderQueue();
            setImportStatus(progressText());
        }

        if (event.key === BULK_TASK_KEY) {
            const task = readBulkTask();

            if (task && ['running', 'paused', 'failed'].includes(task.status)) {
                setImportStatus(
                    `${bulkProgressMessage(task)}${task.error ? ` · ${task.error}` : ''}`
                );
            } else if (task?.status === 'complete') {
                setImportStatus(
                    `Bulk ${task.type} completed: ${task.items.length}/${task.items.length}. ${progressText()}`
                );
            }

            renderQueue();
        }

        if (event.key === COLLAB_JOB_KEY && event.newValue) {
            try {
                const job = JSON.parse(event.newValue);

                if (job?.complete && !job.downloaded && !exportDownloadStarted) {
                    handleCompletedCollabJob(job);
                } else if (job?.active) {
                    updateSourceStatus(
                        `Auto-exporting: ${job.index}/${job.videos.length} videos processed...`
                    );
                }
            } catch (_) {}
        }
    });

    function runAllPendingTasks() {
        const bulkTask = readBulkTask();

        if (bulkTask && bulkTask.status === 'running') {
            processBulkTask();
            processCollabJob();
            return;
        }

        processLikeTask();
        processSubscribeTask();
        processCollabJob();
        processReverseTask();
    }

    window.addEventListener('yt-navigate-finish', runAllPendingTasks);

    // -------- Initialisation --------

    if (isLikedPlaylist()) {
        updateSourceStatus('Liked videos playlist detected. Click Scan loaded videos.');
    } else {
        updateSourceStatus('Open YouTube → You → Liked videos to begin.');
    }

    renderQueue();
    runAllPendingTasks();

    const pendingCollabJob = readCollabJob();

    if (
        pendingCollabJob?.complete &&
        !pendingCollabJob.downloaded &&
        !exportDownloadStarted
    ) {
        handleCompletedCollabJob(pendingCollabJob);
    } else if (pendingCollabJob?.active && isLikedPlaylist()) {
        updateSourceStatus(
            `Auto-export running: ${pendingCollabJob.index}/${pendingCollabJob.videos.length} videos processed.`
        );
    }

    console.log('[YTM] Stage 4.7.1 initialized successfully.');
})();
