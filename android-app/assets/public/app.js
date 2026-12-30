(() => {
  'use strict';

  const STORAGE_KEYS = {
    deviceId: 'beamdrop_device_id',
    deviceName: 'beamdrop_device_name',
    theme: 'beamdrop_theme',
    chunkSize: 'beamdrop_chunk_size',
    viewMode: 'beamdrop_view_mode',
  };

  function getOrCreateDeviceId() {
    let id = localStorage.getItem(STORAGE_KEYS.deviceId);
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID() : `dev-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      localStorage.setItem(STORAGE_KEYS.deviceId, id);
    }
    return id;
  }

  function detectLocalDeviceType() {
    const ua = navigator.userAgent || '';
    if (/iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) {
      return 'tablet';
    }
    if (/iPhone|iPod|Android.*Mobile|Windows Phone|BlackBerry|Mobile/i.test(ua)) {
      return 'phone';
    }
    return 'laptop';
  }

  const state = {
    info: null,
    activeUrl: window.location.origin,
    files: [],
    notes: [],
    devices: [],
    filter: 'all',
    search: '',
    viewMode: localStorage.getItem(STORAGE_KEYS.viewMode) || 'list',
    selectedIds: new Set(),
    chunkSize: Number(localStorage.getItem(STORAGE_KEYS.chunkSize)) || (8 * 1024 * 1024),
    deviceId: getOrCreateDeviceId(),
    deviceType: detectLocalDeviceType(),
    deviceName: localStorage.getItem(STORAGE_KEYS.deviceName) || '',
    transfers: new Map(), // key -> transfer object
    incomingTransfers: new Map(), // uploadId -> incoming progress object
    activeUploadsCount: 0,
    maxConcurrentUploads: 2,
    eventSource: null,
    authToken: '',
  };

  const $ = (id) => document.getElementById(id);

  const el = {
    connectionStatus: $('connection-status'),
    connDot: $('conn-dot'),
    headerUrlText: $('header-url-text'),
    headerAddressBtn: $('header-address-btn'),
    openQrBtn: $('open-qr-btn'),
    themeToggleBtn: $('theme-toggle-btn'),
    settingsBtn: $('settings-btn'),

    dropzone: $('dropzone'),
    dropOverlay: $('drop-overlay'),
    pickFilesBtn: $('pick-files-btn'),
    pickMediaBtn: $('pick-media-btn'),
    pickFolderBtn: $('pick-folder-btn'),
    inputFiles: $('input-files'),
    inputMedia: $('input-media'),
    inputFolder: $('input-folder'),

    transfersSection: $('transfers-section'),
    transferList: $('transfer-list'),
    aggregateSpeed: $('aggregate-speed'),
    clearFinishedBtn: $('clear-finished-btn'),

    librarySummary: $('library-summary'),
    openFolderBtn: $('open-folder-btn'),
    downloadAllBtn: $('download-all-btn'),
    searchFiles: $('search-files'),
    viewListBtn: $('view-list-btn'),
    viewGridBtn: $('view-grid-btn'),
    bulkBar: $('bulk-bar'),
    bulkCount: $('bulk-count'),
    bulkZipBtn: $('bulk-zip-btn'),
    bulkDeleteBtn: $('bulk-delete-btn'),
    bulkClearBtn: $('bulk-clear-btn'),
    fileList: $('file-list'),
    emptyFiles: $('empty-files'),

    hotspotTypeLabel: $('hotspot-type-label'),
    sidebarQr: $('sidebar-qr'),
    sidebarUrl: $('sidebar-url'),
    copyUrlBtn: $('copy-url-btn'),
    ifacePicker: $('iface-picker'),
    ifaceSelect: $('iface-select'),

    devicesCount: $('devices-count'),
    deviceList: $('device-list'),
    deviceNameForm: $('device-name-form'),
    deviceNameInput: $('device-name-input'),

    noteForm: $('note-form'),
    noteInput: $('note-input'),
    noteList: $('note-list'),
    clearNotesBtn: $('clear-notes-btn'),

    previewDialog: $('preview-dialog'),
    previewTitle: $('preview-title'),
    previewMeta: $('preview-meta'),
    previewDownloadLink: $('preview-download-link'),
    previewBody: $('preview-body'),

    qrDialog: $('qr-dialog'),
    modalQr: $('modal-qr'),
    modalUrl: $('modal-url'),
    modalCopyUrlBtn: $('modal-copy-url-btn'),

    settingsDialog: $('settings-dialog'),
    saveDirDisplay: $('save-dir-display'),
    settingsOpenFolderBtn: $('settings-open-folder-btn'),
    chunkSizeSelect: $('chunk-size-select'),
    pinSettingsForm: $('pin-settings-form'),
    pinSetInput: $('pin-set-input'),
    pinStatusText: $('pin-status-text'),

    pinDialog: $('pin-dialog'),
    pinUnlockForm: $('pin-unlock-form'),
    pinUnlockInput: $('pin-unlock-input'),
    pinError: $('pin-error'),

    toastRegion: $('toast-region'),
  };

  // --- Utilities ---
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
    const val = b / Math.pow(1024, i);
    return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(val >= 10 ? 1 : 2)} ${units[i]}`;
  }

  function formatSpeed(bps) {
    if (!bps || bps <= 0) return '0 MB/s';
    if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
    return `${(bps / (1024 * 1024)).toFixed(bps >= 100 * 1024 * 1024 ? 0 : 1)} MB/s`;
  }

  function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    if (seconds < 60) return `${Math.ceil(seconds)}s left`;
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    if (m < 60) return `${m}m ${s}s left`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m left`;
  }

  function formatTimeAgo(iso) {
    const ms = Date.now() - new Date(iso).getTime();
    if (ms < 45000) return 'just now';
    if (ms < 3600000) return `${Math.floor(ms / 60000)}m ago`;
    if (ms < 86400000) return `${Math.floor(ms / 3600000)}h ago`;
    return new Date(iso).toLocaleDateString();
  }

  function fileExtBadge(name) {
    const m = String(name || '').match(/\.([a-z0-9]{1,5})$/i);
    return m ? m[1].toUpperCase() : 'FILE';
  }

  function toast(message, isError = false) {
    const item = document.createElement('div');
    item.className = `toast${isError ? ' error' : ''}`;
    item.textContent = message;
    el.toastRegion.appendChild(item);
    setTimeout(() => {
      item.style.transition = 'opacity 180ms ease';
      item.style.opacity = '0';
      setTimeout(() => item.remove(), 220);
    }, 2800);
  }

  async function copyText(text, successMsg = 'Copied to clipboard') {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      toast(successMsg);
    } catch {
      toast('Could not copy automatically — select text to copy', true);
    }
  }

  function authHeaders(extra = {}) {
    return state.authToken ? { ...extra, 'X-BeamDrop-Token': state.authToken } : extra;
  }

  async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
      ...options,
      headers: authHeaders(options.headers || {}),
    });
    if (res.status === 401) {
      openPinDialog();
      throw new Error('PIN required');
    }
    return res;
  }

  function linkify(text) {
    const escaped = escapeHtml(text);
    return escaped.replace(/(https?:\/\/[^\s<]+)/gi, (m) => `<a href="${m}" target="_blank" rel="noopener noreferrer">${m}</a>`);
  }

  // --- Theme ---
  function initTheme() {
    const saved = localStorage.getItem(STORAGE_KEYS.theme);
    if (saved === 'light' || saved === 'dark') {
      document.documentElement.setAttribute('data-theme', saved);
    }
    el.themeToggleBtn.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      const isDark = current ? current === 'dark' : prefersDark;
      const next = isDark ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem(STORAGE_KEYS.theme, next);
    });
  }

  // --- Dialog Helpers (with fallback light-dismiss for older browsers) ---
  function bindDialogControls() {
    document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = $(btn.getAttribute('data-close-dialog'));
        if (target && target.open) target.close();
      });
    });

    // Backdrop click fallback where closedby="any" isn't supported yet
    [el.previewDialog, el.qrDialog, el.settingsDialog].forEach((dlg) => {
      dlg.addEventListener('click', (e) => {
        if (e.target === dlg) {
          dlg.close();
        }
      });
    });

    el.previewDialog.addEventListener('close', () => {
      // Stop playing video/audio immediately on close
      el.previewBody.innerHTML = '';
    });
  }

  function openPinDialog() {
    if (!el.pinDialog.open) {
      el.pinError.hidden = true;
      el.pinUnlockInput.value = '';
      el.pinDialog.showModal();
    }
  }

  // --- QR & Network Address ---
  function renderQrForUrl(url, label) {
    state.activeUrl = url;
    const shortUrl = url.replace(/^https?:\/\//, '');
    el.headerUrlText.textContent = shortUrl;
    el.sidebarUrl.textContent = url;
    el.modalUrl.textContent = url;
    el.hotspotTypeLabel.textContent = label || 'Wi-Fi LAN';

    if (window.BeamQR && typeof window.BeamQR.renderQRCodeSVG === 'function') {
      try {
        const svg = window.BeamQR.renderQRCodeSVG(url, { margin: 3, fg: '#111827', bg: '#ffffff' });
        el.sidebarQr.innerHTML = svg;
        el.modalQr.innerHTML = svg;
      } catch {
        el.sidebarQr.textContent = url;
        el.modalQr.textContent = url;
      }
    }
  }

  function populateInterfaces(addresses) {
    if (!Array.isArray(addresses) || addresses.length === 0) {
      renderQrForUrl(window.location.origin, 'Local');
      return;
    }

    // Prefer the matching current origin host if phone opened via a specific IP
    const currentHost = window.location.hostname;
    const matched = addresses.find((a) => a.address === currentHost);
    const initial = matched || addresses[0];

    renderQrForUrl(initial.url, initial.isHotspot ? initial.label : initial.label);

    if (addresses.length > 1) {
      el.ifacePicker.hidden = false;
      el.ifaceSelect.innerHTML = addresses
        .map(
          (a) =>
            `<option value="${escapeHtml(a.url)}" data-label="${escapeHtml(a.label)}">${escapeHtml(a.label)} — ${escapeHtml(a.address)}</option>`
        )
        .join('');
      el.ifaceSelect.value = initial.url;
    } else {
      el.ifacePicker.hidden = true;
    }
  }

  // --- Server Info & SSE ---
  async function loadInfo() {
    try {
      const res = await fetch('/api/info', { headers: authHeaders() });
      const info = await res.json();
      state.info = info;
      if (info.chunkSize && !localStorage.getItem(STORAGE_KEYS.chunkSize)) {
        state.chunkSize = info.chunkSize;
      }
      el.chunkSizeSelect.value = String(state.chunkSize);
      populateInterfaces(info.addresses);

      el.saveDirDisplay.textContent = info.storageDir || 'BeamDrop Received';
      if (info.isHost) {
        el.openFolderBtn.hidden = false;
        el.settingsOpenFolderBtn.hidden = false;
      }
      el.pinStatusText.textContent = info.pinRequired
        ? 'PIN lock is currently enabled.'
        : 'Open hotspot mode — no PIN required.';

      if (info.pinRequired && !info.authorized) {
        openPinDialog();
        return false;
      }
      el.connectionStatus.textContent = 'Ready · Offline Wi-Fi';
      el.connDot.className = 'status-dot online';
      return true;
    } catch {
      el.connectionStatus.textContent = 'Offline — check hotspot';
      el.connDot.className = 'status-dot offline';
      return false;
    }
  }

  function connectSSE() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }

    const params = new URLSearchParams({
      deviceId: state.deviceId,
      type: state.deviceType,
    });
    if (state.deviceName) params.set('name', state.deviceName);
    if (state.authToken) params.set('token', state.authToken);

    const es = new EventSource(`/api/events?${params.toString()}`);
    state.eventSource = es;

    es.addEventListener('open', () => {
      el.connectionStatus.textContent = 'Ready · Offline Wi-Fi';
      el.connDot.className = 'status-dot online';
    });

    es.addEventListener('error', () => {
      el.connectionStatus.textContent = 'Reconnecting…';
      el.connDot.className = 'status-dot';
    });

    es.addEventListener('init', (e) => {
      const data = JSON.parse(e.data);
      state.files = data.files || [];
      state.notes = data.notes || [];
      state.devices = data.devices || [];
      const me = state.devices.find((d) => d.id === state.deviceId);
      if (me && !state.deviceName) {
        el.deviceNameInput.placeholder = me.name;
      }
      renderFiles();
      renderDevices();
      renderNotes();
    });

    es.addEventListener('devices', (e) => {
      state.devices = JSON.parse(e.data) || [];
      renderDevices();
    });

    es.addEventListener('file:added', (e) => {
      const file = JSON.parse(e.data);
      if (!state.files.some((f) => f.id === file.id)) {
        state.files.unshift(file);
        renderFiles();
        toast(`Received ${file.name}`);
      }
    });

    es.addEventListener('file:deleted', (e) => {
      const { id } = JSON.parse(e.data);
      state.files = state.files.filter((f) => f.id !== id);
      state.selectedIds.delete(id);
      renderFiles();
    });

    es.addEventListener('files:cleared', () => {
      state.files = [];
      state.selectedIds.clear();
      renderFiles();
    });

    es.addEventListener('transfer:progress', (e) => {
      const p = JSON.parse(e.data);
      // Skip duplicating progress bars for uploads initiated in this same tab
      for (const t of state.transfers.values()) {
        if (t.uploadId === p.uploadId) return;
      }
      const prev = state.incomingTransfers.get(p.uploadId);
      const now = Date.now();
      let speed = prev ? prev.speed : 0;
      if (prev && now > prev.ts) {
        const inst = ((p.receivedBytes - prev.receivedBytes) * 1000) / (now - prev.ts);
        if (inst >= 0) speed = prev.speed ? prev.speed * 0.65 + inst * 0.35 : inst;
      }
      state.incomingTransfers.set(p.uploadId, {
        ...p,
        speed,
        ts: now,
      });
      renderTransfers();
    });

    es.addEventListener('transfer:done', (e) => {
      const { uploadId } = JSON.parse(e.data);
      state.incomingTransfers.delete(uploadId);
      renderTransfers();
    });

    es.addEventListener('note:added', (e) => {
      const note = JSON.parse(e.data);
      if (!state.notes.some((n) => n.id === note.id)) {
        state.notes.unshift(note);
        renderNotes();
        if (note.sender !== state.deviceName) toast('New note received');
      }
    });

    es.addEventListener('note:deleted', (e) => {
      const { id } = JSON.parse(e.data);
      state.notes = state.notes.filter((n) => n.id !== id);
      renderNotes();
    });

    es.addEventListener('notes:cleared', () => {
      state.notes = [];
      renderNotes();
    });

    es.addEventListener('settings', (e) => {
      const s = JSON.parse(e.data);
      el.pinStatusText.textContent = s.pinRequired
        ? 'PIN lock is currently enabled.'
        : 'Open hotspot mode — no PIN required.';
      if (s.pinRequired) {
        loadInfo();
      }
    });
  }

  // --- Rendering ---
  function getFilteredFiles() {
    const q = state.search.trim().toLowerCase();
    return state.files.filter((f) => {
      if (state.filter !== 'all' && f.category !== state.filter) return false;
      if (q && !f.name.toLowerCase().includes(q) && !(f.relativePath || '').toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }

  function renderFiles() {
    const totalBytes = state.files.reduce((sum, f) => sum + (f.size || 0), 0);
    el.librarySummary.textContent = `${state.files.length} ${state.files.length === 1 ? 'file' : 'files'} · ${formatBytes(totalBytes)}`;
    el.downloadAllBtn.hidden = state.files.length < 2;

    const visible = getFilteredFiles();
    el.fileList.classList.toggle('is-grid', state.viewMode === 'grid');

    if (visible.length === 0) {
      el.fileList.innerHTML = '';
      el.emptyFiles.hidden = false;
      el.emptyFiles.querySelector('h3').textContent =
        state.files.length === 0 ? 'No files shared yet' : 'No matching files';
    } else {
      el.emptyFiles.hidden = true;
      el.fileList.innerHTML = visible
        .map((f) => {
          const isSelected = state.selectedIds.has(f.id);
          const streamUrl = `/api/files/${encodeURIComponent(f.id)}/stream`;
          const downloadUrl = `/api/files/${encodeURIComponent(f.id)}/download`;
          const hasSubpath = f.relativePath && f.relativePath !== f.name;
          const thumbHtml =
            f.previewType === 'image'
              ? `<img src="${streamUrl}" alt="" loading="lazy" width="64" height="64">`
              : `<span>${escapeHtml(fileExtBadge(f.name))}</span>`;
          const canPreview = Boolean(f.previewType);
          return `
            <li class="file-row${isSelected ? ' selected' : ''}" data-id="${escapeHtml(f.id)}">
              <label class="file-check-label" aria-label="Select ${escapeHtml(f.name)}">
                <input type="checkbox" class="file-select-check" data-id="${escapeHtml(f.id)}"${isSelected ? ' checked' : ''}>
              </label>
              <button type="button" class="file-thumb ${escapeHtml(f.category)}" data-action="${canPreview ? 'preview' : 'download'}" data-id="${escapeHtml(f.id)}" aria-label="${canPreview ? 'Preview' : 'Download'} ${escapeHtml(f.name)}">
                ${thumbHtml}
              </button>
              <div class="file-info">
                <button type="button" class="file-name" data-action="${canPreview ? 'preview' : 'download'}" data-id="${escapeHtml(f.id)}" title="${escapeHtml(f.relativePath || f.name)}">
                  ${escapeHtml(f.name)}
                </button>
                <div class="file-meta">
                  <span>${formatBytes(f.size)}</span>
                  <span>${escapeHtml(f.sender || 'Device')}</span>
                  <span>${formatTimeAgo(f.createdAt)}</span>
                  ${hasSubpath ? `<span class="file-path-tag">${escapeHtml(f.relativePath)}</span>` : ''}
                </div>
              </div>
              <div class="file-actions">
                ${canPreview ? `<button type="button" class="btn btn-ghost btn-sm" data-action="preview" data-id="${escapeHtml(f.id)}">${f.previewType === 'video' ? 'Play' : 'View'}</button>` : ''}
                <a class="btn btn-secondary btn-sm" href="${downloadUrl}" download="${escapeHtml(f.name)}">Download</a>
                <button type="button" class="icon-btn" data-action="delete" data-id="${escapeHtml(f.id)}" aria-label="Delete ${escapeHtml(f.name)}">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>
                  </svg>
                </button>
              </div>
            </li>
          `;
        })
        .join('');
    }

    if (state.selectedIds.size > 0) {
      el.bulkBar.hidden = false;
      el.bulkCount.textContent = `${state.selectedIds.size} selected`;
    } else {
      el.bulkBar.hidden = true;
    }
  }

  function renderDevices() {
    el.devicesCount.textContent = `${state.devices.length} online`;
    el.deviceList.innerHTML = state.devices
      .map((d) => {
        const isMe = d.id === state.deviceId;
        const icon =
          d.type === 'phone'
            ? `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>`
            : d.type === 'tablet'
            ? `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="2" width="16" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>`
            : `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>`;
        return `
          <li class="device-item">
            <span class="device-icon">${icon}</span>
            <div class="device-meta">
              <span class="device-name">${escapeHtml(d.name)}${isMe ? ' (This device)' : ''}</span>
              <span class="device-sub">${escapeHtml(d.ip)}${d.isHost ? ' · Host' : ''}</span>
            </div>
          </li>
        `;
      })
      .join('');
  }

  function renderNotes() {
    el.clearNotesBtn.hidden = state.notes.length === 0;
    el.noteList.innerHTML = state.notes
      .map(
        (n) => `
        <li class="note-item" data-id="${escapeHtml(n.id)}">
          <div class="note-text">${linkify(n.text)}</div>
          <div class="note-foot">
            <span>${escapeHtml(n.sender)} · ${formatTimeAgo(n.createdAt)}</span>
            <div class="note-actions">
              <button type="button" class="btn btn-ghost btn-sm" data-note-action="copy" data-id="${escapeHtml(n.id)}">Copy</button>
              <button type="button" class="btn btn-danger-ghost btn-sm" data-note-action="delete" data-id="${escapeHtml(n.id)}" aria-label="Delete note">×</button>
            </div>
          </div>
        </li>
      `
      )
      .join('');
  }

  function renderTransfers() {
    const outgoing = Array.from(state.transfers.values());
    const incoming = Array.from(state.incomingTransfers.values());
    const totalCount = outgoing.length + incoming.length;

    el.transfersSection.hidden = totalCount === 0;
    if (totalCount === 0) return;

    let aggSpeed = 0;
    for (const t of outgoing) {
      if (t.status === 'uploading') aggSpeed += t.speed || 0;
    }
    for (const p of incoming) {
      aggSpeed += p.speed || 0;
    }
    el.aggregateSpeed.textContent = formatSpeed(aggSpeed);

    const rows = [];

    for (const p of incoming) {
      const pct = p.totalSize > 0 ? Math.min(100, Math.round((p.receivedBytes / p.totalSize) * 100)) : 0;
      const eta = p.speed > 0 && p.totalSize > p.receivedBytes ? formatEta((p.totalSize - p.receivedBytes) / p.speed) : '';
      rows.push(`
        <li class="transfer-item">
          <div class="transfer-top">
            <div class="transfer-name-wrap">
              <span class="transfer-name">Receiving: ${escapeHtml(p.name)}</span>
              <div class="transfer-meta">
                <span>From ${escapeHtml(p.sender)}</span>
                <span>${formatBytes(p.receivedBytes)} / ${formatBytes(p.totalSize)} (${pct}%)</span>
                <span>${formatSpeed(p.speed)}</span>
                ${eta ? `<span>${eta}</span>` : ''}
              </div>
            </div>
          </div>
          <progress class="transfer-progress" value="${pct}" max="100" aria-label="Receiving ${escapeHtml(p.name)}"></progress>
        </li>
      `);
    }

    for (const t of outgoing) {
      const pct = t.totalSize > 0 ? Math.min(100, Math.round((t.uploadedBytes / t.totalSize) * 100)) : (t.status === 'done' ? 100 : 0);
      const eta = t.status === 'uploading' && t.speed > 0 && t.totalSize > t.uploadedBytes
        ? formatEta((t.totalSize - t.uploadedBytes) / t.speed)
        : '';
      const statusLabel =
        t.status === 'done'
          ? '<span class="transfer-status-done">Sent</span>'
          : t.status === 'paused'
          ? '<span>Paused</span>'
          : t.status === 'error'
          ? `<span class="transfer-status-error">${escapeHtml(t.error || 'Error')}</span>`
          : t.status === 'queued'
          ? '<span>Queued</span>'
          : `<span>${formatSpeed(t.speed)}</span>`;

      const controls = [];
      if (t.status === 'uploading' || t.status === 'queued') {
        controls.push(`<button type="button" class="btn btn-ghost btn-sm" data-tx-action="pause" data-key="${escapeHtml(t.key)}">Pause</button>`);
        controls.push(`<button type="button" class="btn btn-danger-ghost btn-sm" data-tx-action="cancel" data-key="${escapeHtml(t.key)}">Cancel</button>`);
      } else if (t.status === 'paused' || t.status === 'error') {
        controls.push(`<button type="button" class="btn btn-primary btn-sm" data-tx-action="resume" data-key="${escapeHtml(t.key)}">Resume</button>`);
        controls.push(`<button type="button" class="btn btn-danger-ghost btn-sm" data-tx-action="cancel" data-key="${escapeHtml(t.key)}">Remove</button>`);
      }

      rows.push(`
        <li class="transfer-item">
          <div class="transfer-top">
            <div class="transfer-name-wrap">
              <span class="transfer-name">${escapeHtml(t.relativePath || t.file.name)}</span>
              <div class="transfer-meta">
                <span>${formatBytes(t.uploadedBytes)} / ${formatBytes(t.totalSize)} (${pct}%)</span>
                ${statusLabel}
                ${eta ? `<span>${eta}</span>` : ''}
                ${t.resumed ? '<span>Resumed</span>' : ''}
              </div>
            </div>
            <div class="transfer-controls">${controls.join('')}</div>
          </div>
          <progress class="transfer-progress ${t.status === 'done' ? 'done' : t.status === 'paused' ? 'paused' : t.status === 'error' ? 'error' : ''}" value="${pct}" max="100" aria-label="Uploading ${escapeHtml(t.file.name)}"></progress>
        </li>
      `);
    }

    el.transferList.innerHTML = rows.join('');
  }

  // --- Preview / Video Stream Modal ---
  async function openPreview(fileId) {
    const file = state.files.find((f) => f.id === fileId);
    if (!file) return;

    const streamUrl = `/api/files/${encodeURIComponent(file.id)}/stream`;
    const downloadUrl = `/api/files/${encodeURIComponent(file.id)}/download`;
    el.previewTitle.textContent = file.name;
    el.previewMeta.textContent = `${formatBytes(file.size)} · ${file.sender || 'Device'}`;
    el.previewDownloadLink.href = downloadUrl;
    el.previewDownloadLink.setAttribute('download', file.name);
    el.previewBody.innerHTML = '';

    if (file.previewType === 'video') {
      const video = document.createElement('video');
      video.src = streamUrl;
      video.controls = true;
      video.preload = 'metadata';
      video.playsInline = true;
      el.previewBody.appendChild(video);
    } else if (file.previewType === 'audio') {
      const audio = document.createElement('audio');
      audio.src = streamUrl;
      audio.controls = true;
      audio.preload = 'metadata';
      el.previewBody.appendChild(audio);
    } else if (file.previewType === 'image') {
      const img = document.createElement('img');
      img.src = streamUrl;
      img.alt = file.name;
      el.previewBody.appendChild(img);
    } else if (file.previewType === 'pdf') {
      const iframe = document.createElement('iframe');
      iframe.src = streamUrl;
      iframe.title = file.name;
      el.previewBody.appendChild(iframe);
    } else if (file.previewType === 'text') {
      const pre = document.createElement('pre');
      pre.className = 'preview-text-block';
      const code = document.createElement('code');
      code.textContent = 'Loading…';
      pre.appendChild(code);
      el.previewBody.appendChild(pre);
      try {
        const res = await apiFetch(streamUrl);
        const text = await res.text();
        code.textContent = text.length > 300000 ? text.slice(0, 300000) + '\n\n… (truncated preview — download for full file)' : text;
      } catch {
        code.textContent = 'Unable to load preview.';
      }
    }

    el.previewDialog.showModal();
  }

  // --- Resumable Unlimited High-Speed Chunked Upload Engine ---
  function getSenderName() {
    if (state.deviceName) return state.deviceName;
    const me = state.devices.find((d) => d.id === state.deviceId);
    return me ? me.name : (state.deviceType === 'phone' ? 'Phone' : 'Laptop');
  }

  function enqueueFiles(fileEntries) {
    if (!fileEntries || fileEntries.length === 0) return;
    let added = 0;
    for (const entry of fileEntries) {
      const file = entry.file || entry;
      const relativePath = entry.relativePath || file.webkitRelativePath || file.name;
      if (!file || typeof file.size !== 'number') continue;
      const key = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      state.transfers.set(key, {
        key,
        file,
        relativePath,
        totalSize: file.size,
        uploadedBytes: 0,
        uploadId: null,
        status: 'queued',
        speed: 0,
        resumed: false,
        xhr: null,
        error: null,
      });
      added++;
    }
    if (added > 0) {
      renderTransfers();
      pumpUploadQueue();
    }
  }

  function pumpUploadQueue() {
    while (state.activeUploadsCount < state.maxConcurrentUploads) {
      const next = Array.from(state.transfers.values()).find((t) => t.status === 'queued');
      if (!next) break;
      runTransfer(next);
    }
  }

  function sendChunkXHR(uploadId, offset, blob, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', `/api/upload/${encodeURIComponent(uploadId)}/chunk`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-Offset', String(offset));
      if (state.authToken) xhr.setRequestHeader('X-BeamDrop-Token', state.authToken);
      xhr.timeout = 0; // No timeout on large Wi-Fi hotspot chunks

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText));
          } catch {
            resolve({ receivedBytes: offset + blob.size });
          }
        } else if (xhr.status === 409) {
          let expected = offset;
          try {
            expected = JSON.parse(xhr.responseText).expectedOffset ?? offset;
          } catch {}
          const err = new Error('Offset mismatch');
          err.code = 409;
          err.expectedOffset = expected;
          reject(err);
        } else if (xhr.status === 401) {
          openPinDialog();
          reject(Object.assign(new Error('PIN required'), { fatal: true }));
        } else {
          reject(new Error(`Server error (${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error('Wi-Fi connection interrupted'));
      xhr.onabort = () => reject(Object.assign(new Error('Aborted'), { aborted: true }));

      onProgress(0, xhr);
      xhr.send(blob);
    });
  }

  async function runTransfer(t) {
    t.status = 'uploading';
    t.error = null;
    state.activeUploadsCount++;
    renderTransfers();

    try {
      const clientKey = `${state.deviceId}:${t.relativePath}:${t.totalSize}:${t.file.lastModified || 0}`;
      const initRes = await apiFetch('/api/upload/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: t.relativePath,
          size: t.totalSize,
          mimeType: t.file.type || '',
          sender: getSenderName(),
          senderType: state.deviceType,
          clientKey,
        }),
      });
      if (!initRes.ok) {
        const body = await initRes.json().catch(() => ({}));
        throw new Error(body.error || 'Could not start upload');
      }
      const initData = await initRes.json();
      t.uploadId = initData.uploadId;
      let offset = initData.offset || 0;
      t.uploadedBytes = offset;
      t.resumed = Boolean(initData.resumed);

      let sampleBytes = offset;
      let sampleTime = performance.now();
      let lastRender = 0;

      let retries = 0;
      while (offset < t.totalSize) {
        if (t.status !== 'uploading') return;

        const end = Math.min(t.totalSize, offset + state.chunkSize);
        const blob = t.file.slice(offset, end);

        try {
          const result = await sendChunkXHR(t.uploadId, offset, blob, (loaded, xhrRef) => {
            if (xhrRef) t.xhr = xhrRef;
            const current = offset + loaded;
            t.uploadedBytes = current;
            const now = performance.now();
            if (now - sampleTime >= 250) {
              const inst = ((current - sampleBytes) * 1000) / (now - sampleTime);
              if (inst >= 0) t.speed = t.speed ? t.speed * 0.6 + inst * 0.4 : inst;
              sampleBytes = current;
              sampleTime = now;
            }
            if (now - lastRender >= 120) {
              lastRender = now;
              renderTransfers();
            }
          });
          t.xhr = null;
          offset = result.receivedBytes;
          t.uploadedBytes = offset;
          retries = 0;
        } catch (err) {
          t.xhr = null;
          if (err.aborted || t.status !== 'uploading') return;
          if (err.fatal) throw err;
          if (err.code === 409 && typeof err.expectedOffset === 'number') {
            offset = err.expectedOffset;
            t.uploadedBytes = offset;
            continue;
          }
          if (retries < 4) {
            retries++;
            await new Promise((r) => setTimeout(r, 800 * retries));
            // Query server for exact persisted byte offset before retrying
            try {
              const statusRes = await apiFetch(`/api/upload/${encodeURIComponent(t.uploadId)}/status`);
              if (statusRes.ok) {
                const s = await statusRes.json();
                offset = s.receivedBytes;
                t.uploadedBytes = offset;
              }
            } catch {}
            continue;
          }
          throw err;
        }
      }

      // Finalize on disk
      const completeRes = await apiFetch(`/api/upload/${encodeURIComponent(t.uploadId)}/complete`, {
        method: 'POST',
      });
      if (!completeRes.ok) {
        const body = await completeRes.json().catch(() => ({}));
        throw new Error(body.error || 'Could not finalize file');
      }
      t.status = 'done';
      t.uploadedBytes = t.totalSize;
      t.speed = 0;
      renderTransfers();
    } catch (err) {
      if (t.status === 'uploading') {
        t.status = 'error';
        t.error = err.message || 'Transfer failed';
        t.speed = 0;
        renderTransfers();
        toast(`Failed to send ${t.file.name}: ${t.error}`, true);
      }
    } finally {
      state.activeUploadsCount = Math.max(0, state.activeUploadsCount - 1);
      pumpUploadQueue();
    }
  }

  // --- Recursive Folder Drag-and-Drop ---
  async function extractDroppedEntries(dataTransfer) {
    const out = [];
    const items = Array.from(dataTransfer.items || []);

    async function readEntry(entry, prefix) {
      if (!entry) return;
      if (entry.isFile) {
        await new Promise((resolve) => {
          entry.file(
            (file) => {
              out.push({ file, relativePath: prefix ? `${prefix}/${file.name}` : file.name });
              resolve();
            },
            () => resolve()
          );
        });
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const dirPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        const readAllBatch = async () => {
          const batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
          if (batch.length === 0) return;
          for (const child of batch) await readEntry(child, dirPath);
          await readAllBatch();
        };
        await readAllBatch();
      }
    }

    if (items.some((i) => typeof i.webkitGetAsEntry === 'function')) {
      for (const item of items) {
        if (item.kind !== 'file') continue;
        const entry = item.webkitGetAsEntry();
        if (entry) await readEntry(entry, '');
      }
    }

    if (out.length === 0 && dataTransfer.files?.length) {
      for (const f of dataTransfer.files) {
        out.push({ file: f, relativePath: f.name });
      }
    }
    return out;
  }

  function bindDragAndDrop() {
    let dragDepth = 0;
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');

    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      el.dropOverlay.classList.add('visible');
      el.dropzone.classList.add('is-dragover');
    });

    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });

    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        el.dropOverlay.classList.remove('visible');
        el.dropzone.classList.remove('is-dragover');
      }
    });

    window.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      el.dropOverlay.classList.remove('visible');
      el.dropzone.classList.remove('is-dragover');
      const entries = await extractDroppedEntries(e.dataTransfer);
      enqueueFiles(entries);
    });
  }

  // --- Event Listeners ---
  function bindEvents() {
    // File pickers
    el.pickFilesBtn.addEventListener('click', () => el.inputFiles.click());
    el.pickMediaBtn.addEventListener('click', () => el.inputMedia.click());
    el.pickFolderBtn.addEventListener('click', () => el.inputFolder.click());

    [el.inputFiles, el.inputMedia, el.inputFolder].forEach((input) => {
      input.addEventListener('change', () => {
        if (input.files && input.files.length > 0) {
          const entries = Array.from(input.files).map((f) => ({
            file: f,
            relativePath: f.webkitRelativePath || f.name,
          }));
          enqueueFiles(entries);
        }
        input.value = '';
      });
    });

    // QR & URL actions
    el.headerAddressBtn.addEventListener('click', () => el.qrDialog.showModal());
    el.openQrBtn.addEventListener('click', () => el.qrDialog.showModal());
    el.copyUrlBtn.addEventListener('click', () => copyText(state.activeUrl, 'Hotspot URL copied'));
    el.modalCopyUrlBtn.addEventListener('click', () => copyText(state.activeUrl, 'Hotspot URL copied'));
    el.ifaceSelect.addEventListener('change', () => {
      const opt = el.ifaceSelect.selectedOptions[0];
      renderQrForUrl(el.ifaceSelect.value, opt ? opt.getAttribute('data-label') : 'Wi-Fi LAN');
    });

    // Settings
    el.settingsBtn.addEventListener('click', () => el.settingsDialog.showModal());
    el.chunkSizeSelect.addEventListener('change', () => {
      state.chunkSize = Number(el.chunkSizeSelect.value);
      localStorage.setItem(STORAGE_KEYS.chunkSize, String(state.chunkSize));
      toast(`Chunk size set to ${formatBytes(state.chunkSize)}`);
    });

    const openHostFolder = async () => {
      try {
        const res = await apiFetch('/api/open-folder', { method: 'POST' });
        if (res.ok) toast('Opened folder on laptop');
      } catch {
        toast('Could not open folder', true);
      }
    };
    el.openFolderBtn.addEventListener('click', openHostFolder);
    el.settingsOpenFolderBtn.addEventListener('click', openHostFolder);

    el.pinSettingsForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = el.pinSetInput.value.trim();
      try {
        const res = await apiFetch('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin }),
        });
        const data = await res.json();
        if (!res.ok) return toast(data.error || 'Could not update PIN', true);
        el.pinSetInput.value = '';
        el.pinStatusText.textContent = data.pinRequired
          ? 'PIN lock is currently enabled.'
          : 'Open hotspot mode — no PIN required.';
        toast(data.pinRequired ? 'PIN lock enabled' : 'PIN lock disabled');
      } catch {
        toast('Could not update PIN', true);
      }
    });

    el.pinUnlockForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      el.pinError.hidden = true;
      try {
        const res = await fetch('/api/auth/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: el.pinUnlockInput.value }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          el.pinError.textContent = data.error || 'Incorrect PIN';
          el.pinError.hidden = false;
          return;
        }
        state.authToken = data.token || '';
        el.pinDialog.close();
        await loadInfo();
        connectSSE();
        toast('Unlocked');
      } catch {
        el.pinError.textContent = 'Connection error';
        el.pinError.hidden = false;
      }
    });

    // Clear finished transfers
    el.clearFinishedBtn.addEventListener('click', () => {
      for (const [key, t] of state.transfers.entries()) {
        if (t.status === 'done' || t.status === 'error') {
          state.transfers.delete(key);
        }
      }
      renderTransfers();
    });

    // Transfer item actions (pause / resume / cancel)
    el.transferList.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-tx-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-tx-action');
      const key = btn.getAttribute('data-key');
      const t = state.transfers.get(key);
      if (!t) return;

      if (action === 'pause') {
        t.status = 'paused';
        t.speed = 0;
        if (t.xhr) t.xhr.abort();
        renderTransfers();
      } else if (action === 'resume') {
        t.status = 'queued';
        t.error = null;
        renderTransfers();
        pumpUploadQueue();
      } else if (action === 'cancel') {
        t.status = 'cancelled';
        if (t.xhr) t.xhr.abort();
        if (t.uploadId) {
          apiFetch(`/api/upload/${encodeURIComponent(t.uploadId)}`, { method: 'DELETE' }).catch(() => {});
        }
        state.transfers.delete(key);
        renderTransfers();
      }
    });

    // Filter tabs & search
    document.querySelectorAll('.filter-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.filter-tab').forEach((x) => {
          x.classList.remove('active');
          x.setAttribute('aria-selected', 'false');
        });
        tab.classList.add('active');
        tab.setAttribute('aria-selected', 'true');
        state.filter = tab.getAttribute('data-filter');
        renderFiles();
      });
    });

    el.searchFiles.addEventListener('input', () => {
      state.search = el.searchFiles.value;
      renderFiles();
    });

    // View toggle
    const updateViewBtns = () => {
      const isGrid = state.viewMode === 'grid';
      el.viewListBtn.classList.toggle('active', !isGrid);
      el.viewListBtn.setAttribute('aria-pressed', String(!isGrid));
      el.viewGridBtn.classList.toggle('active', isGrid);
      el.viewGridBtn.setAttribute('aria-pressed', String(isGrid));
    };
    updateViewBtns();

    el.viewListBtn.addEventListener('click', () => {
      state.viewMode = 'list';
      localStorage.setItem(STORAGE_KEYS.viewMode, 'list');
      updateViewBtns();
      renderFiles();
    });
    el.viewGridBtn.addEventListener('click', () => {
      state.viewMode = 'grid';
      localStorage.setItem(STORAGE_KEYS.viewMode, 'grid');
      updateViewBtns();
      renderFiles();
    });

    // File list actions
    el.fileList.addEventListener('change', (e) => {
      if (e.target.matches('.file-select-check')) {
        const id = e.target.getAttribute('data-id');
        if (e.target.checked) state.selectedIds.add(id);
        else state.selectedIds.delete(id);
        renderFiles();
      }
    });

    el.fileList.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      const id = btn.getAttribute('data-id');
      if (action === 'preview') {
        openPreview(id);
      } else if (action === 'download') {
        window.location.href = `/api/files/${encodeURIComponent(id)}/download`;
      } else if (action === 'delete') {
        try {
          const res = await apiFetch(`/api/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
          if (res.ok) toast('File deleted');
        } catch {
          toast('Could not delete file', true);
        }
      }
    });

    // Bulk actions
    el.downloadAllBtn.addEventListener('click', () => {
      window.location.href = '/api/download-zip';
    });
    el.bulkZipBtn.addEventListener('click', () => {
      const ids = Array.from(state.selectedIds);
      if (ids.length === 0) return;
      window.location.href = `/api/download-zip?ids=${encodeURIComponent(ids.join(','))}`;
    });
    el.bulkDeleteBtn.addEventListener('click', async () => {
      const ids = Array.from(state.selectedIds);
      for (const id of ids) {
        await apiFetch(`/api/files/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
      }
      state.selectedIds.clear();
      renderFiles();
      toast(`Deleted ${ids.length} ${ids.length === 1 ? 'file' : 'files'}`);
    });
    el.bulkClearBtn.addEventListener('click', () => {
      state.selectedIds.clear();
      renderFiles();
    });

    // Device rename
    el.deviceNameInput.value = state.deviceName;
    el.deviceNameForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = el.deviceNameInput.value.trim();
      if (!name) return;
      state.deviceName = name;
      localStorage.setItem(STORAGE_KEYS.deviceName, name);
      try {
        await apiFetch('/api/device', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: state.deviceId, name }),
        });
        toast(`Renamed to ${name}`);
      } catch {}
    });

    // Notes
    el.noteForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = el.noteInput.value.trim();
      if (!text) return;
      try {
        const res = await apiFetch('/api/notes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            sender: getSenderName(),
            senderType: state.deviceType,
          }),
        });
        if (res.ok) {
          el.noteInput.value = '';
        }
      } catch {
        toast('Could not send note', true);
      }
    });

    el.noteInput.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        el.noteForm.requestSubmit();
      }
    });

    el.noteList.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-note-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-note-action');
      const id = btn.getAttribute('data-id');
      const note = state.notes.find((n) => n.id === id);
      if (action === 'copy' && note) {
        copyText(note.text, 'Note copied');
      } else if (action === 'delete') {
        await apiFetch(`/api/notes/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
      }
    });

    el.clearNotesBtn.addEventListener('click', async () => {
      await apiFetch('/api/notes/clear', { method: 'POST' }).catch(() => {});
    });
  }

  async function init() {
    initTheme();
    bindDialogControls();
    bindDragAndDrop();
    bindEvents();

    const ready = await loadInfo();
    if (ready) {
      connectSSE();
    }

    if ('serviceWorker' in navigator && (window.isSecureContext || window.location.hostname === 'localhost')) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }

  init();
})();
