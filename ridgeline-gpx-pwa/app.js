import { db } from './modules/db.js';
import { parseGPX, nearestPointOnRoute, exportGPX, exportKML } from './modules/gpx.js';
import {
  BASE_LAYERS,
  resolveLayer,
  buildCorridorTiles,
  downloadCorridorTiles,
  deleteRegionCachedTiles,
  clearAllCachedTiles,
  getStorageSummary,
  formatBytes
} from './modules/tiles.js';
import { OfflineMapEngine } from './modules/map-engine.js';
import { ElevationChart } from './modules/elevation.js';

const ROUTE_COLORS = ['#C84B24', '#1B4332', '#1D6FA5', '#9A3412', '#0F766E'];
const MAX_TILES_SOFT_WARN = 600;
const MAX_TILES_HARD_CAP = 1800;

const state = {
  routes: [],
  activeRouteId: null,
  regions: [],
  layerId: 'opentopomap',
  customTileUrl: '',
  units: 'metric',
  theme: 'light',
  simulateOffline: false,
  showCachedOutline: true,
  sheetExpanded: false,
  activeTab: 'profile',
  gpsWatchId: null,
  wakeLock: null,
  downloadAbort: null,
  currentTilePlan: []
};

const els = {
  mapCanvas: document.getElementById('mapCanvas'),
  eleCanvas: document.getElementById('eleCanvas'),
  openDrawerBtn: document.getElementById('openDrawerBtn'),
  closeDrawerBtn: document.getElementById('closeDrawerBtn'),
  drawerBackdrop: document.getElementById('drawerBackdrop'),
  routesDrawer: document.getElementById('routesDrawer'),
  routePillBtn: document.getElementById('routePillBtn'),
  topRouteName: document.getElementById('topRouteName'),
  topStatusText: document.getElementById('topStatusText'),
  statusDot: document.getElementById('statusDot'),
  quickOfflineBtn: document.getElementById('quickOfflineBtn'),
  themeToggleBtn: document.getElementById('themeToggleBtn'),
  themeIcon: document.getElementById('themeIcon'),
  offlineChip: document.getElementById('offlineChip'),
  uncachedChip: document.getElementById('uncachedChip'),
  gpsChip: document.getElementById('gpsChip'),
  gpsBtn: document.getElementById('gpsBtn'),
  fitRouteBtn: document.getElementById('fitRouteBtn'),
  zoomInBtn: document.getElementById('zoomInBtn'),
  zoomOutBtn: document.getElementById('zoomOutBtn'),
  wakeLockBtn: document.getElementById('wakeLockBtn'),
  mapAttrib: document.getElementById('mapAttrib'),
  wptCard: document.getElementById('wptCard'),
  wptCardTitle: document.getElementById('wptCardTitle'),
  wptCardMeta: document.getElementById('wptCardMeta'),
  wptCardDesc: document.getElementById('wptCardDesc'),
  wptCardClose: document.getElementById('wptCardClose'),
  sheet: document.getElementById('sheet'),
  sheetHandleArea: document.getElementById('sheetHandleArea'),
  sheetToggleBtn: document.getElementById('sheetToggleBtn'),
  sheetToggleLabel: document.getElementById('sheetToggleLabel'),
  sheetChevron: document.getElementById('sheetChevron'),
  kpiDist: document.getElementById('kpiDist'),
  kpiClimb: document.getElementById('kpiClimb'),
  kpiTime: document.getElementById('kpiTime'),
  statHigh: document.getElementById('statHigh'),
  statDescent: document.getElementById('statDescent'),
  statGrade: document.getElementById('statGrade'),
  routeDesc: document.getElementById('routeDesc'),
  goOfflineTabBtn: document.getElementById('goOfflineTabBtn'),
  exportGpxBtn: document.getElementById('exportGpxBtn'),
  exportKmlBtn: document.getElementById('exportKmlBtn'),
  unitsToggleBtn: document.getElementById('unitsToggleBtn'),
  waypointList: document.getElementById('waypointList'),
  layerGrid: document.getElementById('layerGrid'),
  customUrlWrap: document.getElementById('customUrlWrap'),
  customTileUrl: document.getElementById('customTileUrl'),
  bufferSelect: document.getElementById('bufferSelect'),
  maxZoomSelect: document.getElementById('maxZoomSelect'),
  tileEstimateText: document.getElementById('tileEstimateText'),
  downloadTilesBtn: document.getElementById('downloadTilesBtn'),
  cancelDownloadBtn: document.getElementById('cancelDownloadBtn'),
  downloadProgress: document.getElementById('downloadProgress'),
  progressFill: document.getElementById('progressFill'),
  progressCount: document.getElementById('progressCount'),
  progressBytes: document.getElementById('progressBytes'),
  simulateOfflineToggle: document.getElementById('simulateOfflineToggle'),
  showOutlineToggle: document.getElementById('showOutlineToggle'),
  storageSummaryText: document.getElementById('storageSummaryText'),
  regionList: document.getElementById('regionList'),
  clearAllTilesBtn: document.getElementById('clearAllTilesBtn'),
  importGpxBtn: document.getElementById('importGpxBtn'),
  gpxFileInput: document.getElementById('gpxFileInput'),
  loadSampleBtn: document.getElementById('loadSampleBtn'),
  routeList: document.getElementById('routeList'),
  dropOverlay: document.getElementById('dropOverlay'),
  toast: document.getElementById('toast')
};

let toastTimer = null;
function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2800);
}

function activeRoute() {
  return state.routes.find((r) => r.id === state.activeRouteId) || null;
}

function currentLayer() {
  return resolveLayer(state.layerId, state.customTileUrl);
}

function fmtDist(meters, decimals = 1) {
  if (state.units === 'imperial') {
    const mi = meters * 0.000621371;
    return `${mi.toFixed(mi >= 10 ? 1 : decimals)} mi`;
  }
  const km = meters / 1000;
  return `${km.toFixed(km >= 10 ? 1 : decimals)} km`;
}

function fmtEle(meters) {
  if (meters === null || meters === undefined || !Number.isFinite(meters)) return '—';
  if (state.units === 'imperial') return `${Math.round(meters * 3.28084)} ft`;
  return `${Math.round(meters)} m`;
}

function fmtTime(minutes) {
  if (!minutes) return '—';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function fmtShortDist(meters) {
  if (state.units === 'imperial') {
    const ft = meters * 3.28084;
    return ft >= 1000 ? `${(ft / 5280).toFixed(2)} mi` : `${Math.round(ft)} ft`;
  }
  return meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${Math.round(meters)} m`;
}

// Initialize Map Engine & Elevation Chart
const map = new OfflineMapEngine(els.mapCanvas, {
  onViewChange: ({ visibleStats }) => {
    const isOffline = state.simulateOffline || !navigator.onLine;
    if (isOffline && visibleStats.missing > 0) {
      els.uncachedChip.classList.remove('hidden');
      els.uncachedChip.textContent = `${visibleStats.missing} uncached tile${visibleStats.missing === 1 ? '' : 's'} in view`;
    } else {
      els.uncachedChip.classList.add('hidden');
    }
  },
  onWaypointClick: (wpt) => showWaypointCard(wpt),
  onMapTap: () => els.wptCard.classList.add('hidden')
});

const chart = new ElevationChart(els.eleCanvas, {
  onScrub: (pt) => map.setState({ scrubPoint: pt }),
  onScrubEnd: () => map.setState({ scrubPoint: null })
});

function showWaypointCard(wpt) {
  els.wptCardTitle.textContent = wpt.name;
  const parts = [];
  if (wpt.ele !== null) parts.push(fmtEle(wpt.ele));
  parts.push(`${wpt.lat.toFixed(5)}, ${wpt.lon.toFixed(5)}`);
  els.wptCardMeta.textContent = parts.join(' · ');
  els.wptCardDesc.textContent = wpt.desc || (wpt.sym ? `Symbol: ${wpt.sym}` : 'No description provided.');
  els.wptCard.classList.remove('hidden');
}

function updateOnlineUI() {
  const offline = state.simulateOffline || !navigator.onLine;
  const layer = currentLayer();
  els.statusDot.classList.toggle('offline', offline);
  els.offlineChip.classList.toggle('hidden', !offline);
  els.offlineChip.textContent = state.simulateOffline
    ? 'Offline Test Mode · Network blocked'
    : 'Offline Mode · Using cached data';
  els.topStatusText.textContent = `${offline ? 'Offline' : 'Online'} · ${layer.name}`;
  els.mapAttrib.textContent = layer.attribution;
}

function updateThemeUI() {
  document.documentElement.setAttribute('data-theme', state.theme);
  const isDark = state.theme === 'dark';
  els.themeIcon.innerHTML = isDark
    ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>'
    : '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>';
  map.setState({ theme: state.theme });
  const r = activeRoute();
  chart.setData(r?.stats?.flatPoints || [], { units: state.units, theme: state.theme });
}

function setSheetExpanded(expanded) {
  state.sheetExpanded = expanded;
  els.sheet.classList.toggle('expanded', expanded);
  els.sheetToggleLabel.textContent = expanded ? 'Hide' : 'Details';
  els.sheetChevron.style.transform = expanded ? 'rotate(180deg)' : 'rotate(0deg)';
  if (expanded && state.activeTab === 'profile') {
    setTimeout(() => chart.render(), 290);
  }
}

function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabId));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabId}`));
  if (tabId === 'profile') setTimeout(() => chart.render(), 30);
  if (tabId === 'offline') {
    updateTileEstimate();
    refreshStorageSummary();
  }
}

function openDrawer(open) {
  els.routesDrawer.classList.toggle('open', open);
  els.drawerBackdrop.classList.toggle('open', open);
}

function renderActiveRoute() {
  const r = activeRoute();
  map.setState({
    routes: state.routes,
    activeRouteId: state.activeRouteId,
    cachedRegions: state.regions,
    units: state.units,
    showCachedOutline: state.showCachedOutline,
    simulateOffline: state.simulateOffline
  });

  if (!r) {
    els.topRouteName.textContent = 'No route loaded';
    els.kpiDist.textContent = '—';
    els.kpiClimb.textContent = '—';
    els.kpiTime.textContent = '—';
    els.statHigh.textContent = '—';
    els.statDescent.textContent = '—';
    els.statGrade.textContent = '—';
    els.routeDesc.textContent = 'Import a GPX file from the menu or drag and drop one onto the map.';
    chart.setData([], { units: state.units, theme: state.theme });
    els.waypointList.innerHTML = '<div style="font-size:12.5px;color:var(--ink-muted);">No waypoints loaded.</div>';
    return;
  }

  els.topRouteName.textContent = r.name;
  els.kpiDist.textContent = fmtDist(r.stats.distanceM);
  els.kpiClimb.textContent = r.stats.hasElevation ? `+${fmtEle(r.stats.ascentM)}` : '—';
  els.kpiTime.textContent = fmtTime(r.stats.estMinutes);

  els.statHigh.textContent = r.stats.hasElevation ? fmtEle(r.stats.maxEleM) : '—';
  els.statDescent.textContent = r.stats.hasElevation ? `-${fmtEle(r.stats.descentM)}` : '—';
  els.statGrade.textContent = r.stats.maxGradePct !== null ? `${Math.abs(r.stats.maxGradePct)}%` : '—';
  els.routeDesc.textContent = r.desc || `${r.stats.pointCount.toLocaleString()} track points · ${(r.waypoints || []).length} waypoints`;
  els.unitsToggleBtn.textContent = `Units: ${state.units === 'metric' ? 'Metric' : 'Imperial'}`;

  chart.setData(r.stats.flatPoints, { units: state.units, theme: state.theme });

  // Waypoints list
  const wpts = r.waypoints || [];
  if (!wpts.length) {
    els.waypointList.innerHTML = '<div style="font-size:12.5px;color:var(--ink-muted);">This GPX file has no waypoints.</div>';
  } else {
    els.waypointList.innerHTML = '';
    wpts.forEach((w, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'list-item';
      const sym = (w.sym || '').toLowerCase();
      const cls = sym.includes('summit') || w.name.toLowerCase().includes('summit')
        ? 'summit'
        : sym.includes('water') || w.name.toLowerCase().includes('stream')
        ? 'water'
        : '';
      const glyph = cls === 'summit' ? '▲' : cls === 'water' ? '●' : String(idx + 1);
      btn.innerHTML = `
        <span class="wpt-badge ${cls}">${glyph}</span>
        <span class="list-item-main">
          <div class="list-item-title"></div>
          <div class="list-item-sub"></div>
        </span>
        <span class="list-item-meta">${w.ele !== null ? fmtEle(w.ele) : ''}</span>
      `;
      btn.querySelector('.list-item-title').textContent = w.name;
      btn.querySelector('.list-item-sub').textContent = w.desc || `${w.lat.toFixed(4)}, ${w.lon.toFixed(4)}`;
      btn.addEventListener('click', () => {
        map.setState({ selectedWaypoint: w });
        map.setView(w.lat, w.lon, Math.max(map.zoom, 14.5));
        showWaypointCard(w);
        if (window.innerWidth < 820) setSheetExpanded(false);
      });
      els.waypointList.appendChild(btn);
    });
  }

  renderRouteList();
  updateTileEstimate();
}

function renderRouteList() {
  els.routeList.innerHTML = '';
  if (!state.routes.length) {
    els.routeList.innerHTML = '<div style="font-size:12.5px;color:var(--ink-muted);padding:8px 0;">No saved routes yet.</div>';
    return;
  }
  const sorted = [...state.routes].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  for (const r of sorted) {
    const hasRegion = state.regions.some((reg) => reg.routeId === r.id);
    const card = document.createElement('div');
    card.className = `route-item${r.id === state.activeRouteId ? ' active' : ''}`;
    card.innerHTML = `
      <span class="route-swatch" style="background:${r.color || '#C84B24'};"></span>
      <div class="route-item-info">
        <div class="route-item-title"></div>
        <div class="route-item-meta">${fmtDist(r.stats.distanceM)} · +${fmtEle(r.stats.ascentM)}${hasRegion ? '<span class="badge-cached">CACHED</span>' : ''}</div>
      </div>
      <button class="icon-btn" style="width:32px;height:32px;border:none;background:transparent;" type="button" aria-label="Delete route" title="Delete route">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>
      </button>
    `;
    card.querySelector('.route-item-title').textContent = r.name;
    card.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      selectRoute(r.id);
      openDrawer(false);
    });
    card.querySelector('button').addEventListener('click', async (e) => {
      e.stopPropagation();
      await removeRoute(r.id);
    });
    els.routeList.appendChild(card);
  }
}

async function selectRoute(id, fit = true) {
  state.activeRouteId = id;
  await db.setSetting('activeRouteId', id);
  renderActiveRoute();
  const r = activeRoute();
  if (r && fit) map.fitBounds(r.stats.bounds);
}

async function removeRoute(id) {
  await db.deleteRoute(id);
  state.routes = state.routes.filter((r) => r.id !== id);
  if (state.activeRouteId === id) {
    state.activeRouteId = state.routes[0]?.id || null;
    await db.setSetting('activeRouteId', state.activeRouteId);
  }
  renderActiveRoute();
  const r = activeRoute();
  if (r) map.fitBounds(r.stats.bounds);
  showToast('Route removed from device');
}

function renderLayerGrid() {
  els.layerGrid.innerHTML = '';
  for (const layer of Object.values(BASE_LAYERS)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `layer-option${layer.id === state.layerId ? ' active' : ''}`;
    btn.innerHTML = `<strong>${layer.name}</strong><span>${layer.subtitle}</span>`;
    btn.addEventListener('click', async () => {
      state.layerId = layer.id;
      await db.setSetting('layerId', layer.id);
      renderLayerGrid();
      els.customUrlWrap.classList.toggle('hidden', layer.id !== 'custom');
      map.setLayer(currentLayer());
      updateOnlineUI();
      updateTileEstimate();
    });
    els.layerGrid.appendChild(btn);
  }
  els.customUrlWrap.classList.toggle('hidden', state.layerId !== 'custom');
}

function updateTileEstimate() {
  const r = activeRoute();
  if (!r) {
    state.currentTilePlan = [];
    els.tileEstimateText.textContent = 'Load a GPX route first';
    els.downloadTilesBtn.disabled = true;
    return;
  }
  const bufferKm = parseFloat(els.bufferSelect.value) || 1.5;
  const maxZoom = parseInt(els.maxZoomSelect.value, 10) || 14;
  const minZoom = Math.min(11, maxZoom);
  const tiles = buildCorridorTiles(r.stats.flatPoints, r.stats.bounds, bufferKm, minZoom, maxZoom);
  state.currentTilePlan = tiles;
  const layer = currentLayer();
  const estBytes = tiles.length * (layer.avgBytes || 28000);
  const warn = tiles.length > MAX_TILES_HARD_CAP ? ' (too large)' : tiles.length > MAX_TILES_SOFT_WARN ? ' (large)' : '';
  els.tileEstimateText.textContent = `${tiles.length.toLocaleString()} tiles (~${formatBytes(estBytes)})${warn}`;
  els.downloadTilesBtn.disabled = tiles.length === 0 || tiles.length > MAX_TILES_HARD_CAP || !layer.url;
}

async function refreshStorageSummary() {
  const { tileCount, usageBytes, quotaBytes } = await getStorageSummary();
  const usageStr = usageBytes !== null ? formatBytes(usageBytes) : '—';
  const quotaStr = quotaBytes !== null ? ` / ${formatBytes(quotaBytes)}` : '';
  els.storageSummaryText.textContent = `${tileCount.toLocaleString()} cached tiles · ${usageStr}${quotaStr}`;
  renderRegionsList();
}

function renderRegionsList() {
  els.regionList.innerHTML = '';
  if (!state.regions.length) {
    els.regionList.innerHTML = '<div style="font-size:12px;color:var(--ink-muted);">No corridor packs downloaded yet.</div>';
    return;
  }
  const sorted = [...state.regions].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  for (const reg of sorted) {
    const row = document.createElement('div');
    row.className = 'list-item';
    row.style.cursor = 'default';
    row.innerHTML = `
      <span class="list-item-main">
        <div class="list-item-title"></div>
        <div class="list-item-sub">${reg.layerName} · Z${reg.minZoom}–${reg.maxZoom} · ${reg.savedCount}/${reg.tileCount} tiles (${formatBytes(reg.byteSize)})</div>
      </span>
      <button class="btn btn-danger btn-sm" type="button">Delete</button>
    `;
    row.querySelector('.list-item-title').textContent = reg.name;
    row.querySelector('button').addEventListener('click', async () => {
      await deleteRegionCachedTiles(reg.tileUrls || []);
      await db.deleteRegion(reg.id);
      state.regions = state.regions.filter((x) => x.id !== reg.id);
      map.setState({ cachedRegions: state.regions });
      map.clearTileMemory();
      renderRouteList();
      refreshStorageSummary();
      showToast('Offline pack deleted');
    });
    els.regionList.appendChild(row);
  }
}

async function handleDownloadTiles() {
  const r = activeRoute();
  const layer = currentLayer();
  if (!r || !layer.url) {
    showToast('Enter a valid tile URL first');
    return;
  }
  if (state.simulateOffline || !navigator.onLine) {
    showToast('Connect to Wi-Fi and turn off offline test mode to download');
    return;
  }
  if (state.currentTilePlan.length > MAX_TILES_HARD_CAP) {
    showToast('Pick a tighter corridor or lower zoom level');
    return;
  }

  const bufferKm = parseFloat(els.bufferSelect.value) || 1.5;
  const maxZoom = parseInt(els.maxZoomSelect.value, 10) || 14;
  const minZoom = Math.min(11, maxZoom);
  const controller = new AbortController();
  state.downloadAbort = controller;

  els.downloadTilesBtn.disabled = true;
  els.cancelDownloadBtn.classList.remove('hidden');
  els.downloadProgress.classList.remove('hidden');
  els.progressFill.style.width = '0%';
  els.progressCount.textContent = `0 / ${state.currentTilePlan.length} tiles`;
  els.progressBytes.textContent = '0 KB';

  const result = await downloadCorridorTiles(state.currentTilePlan, layer, {
    concurrency: 3,
    delayMs: 80,
    signal: controller.signal,
    onProgress: ({ completed, total, totalBytes }) => {
      const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
      els.progressFill.style.width = `${pct}%`;
      els.progressCount.textContent = `${completed} / ${total} tiles (${pct}%)`;
      els.progressBytes.textContent = formatBytes(totalBytes);
    }
  });

  state.downloadAbort = null;
  els.cancelDownloadBtn.classList.add('hidden');
  els.downloadTilesBtn.disabled = false;

  if (result.saved > 0) {
    const padLat = bufferKm / 111.32;
    const midLat = (r.stats.bounds.north + r.stats.bounds.south) / 2;
    const padLon = bufferKm / (111.32 * Math.max(0.15, Math.cos((midLat * Math.PI) / 180)));
    const region = {
      id: `reg_${Date.now()}`,
      routeId: r.id,
      name: r.name,
      layerId: layer.id,
      layerName: layer.name,
      minZoom,
      maxZoom,
      bufferKm,
      tileCount: result.total,
      savedCount: result.saved,
      failedCount: result.failed,
      byteSize: result.totalBytes,
      tileUrls: result.savedUrls,
      bounds: {
        north: r.stats.bounds.north + padLat,
        south: r.stats.bounds.south - padLat,
        east: r.stats.bounds.east + padLon,
        west: r.stats.bounds.west - padLon
      },
      createdAt: Date.now()
    };
    await db.saveRegion(region);
    state.regions.push(region);
    map.setState({ cachedRegions: state.regions });
    map.clearTileMemory();
    renderRouteList();
    showToast(
      result.aborted
        ? `Saved ${result.saved} tiles before cancelling`
        : result.failed > 0
        ? `Cached ${result.saved}/${result.total} tiles (${result.failed} unavailable)`
        : `Offline pack ready (${result.saved} tiles)`
    );
  } else if (!result.aborted) {
    showToast('Could not reach tile server — try another layer or check connection');
  }

  refreshStorageSummary();
}

async function importFiles(fileList) {
  if (!fileList || !fileList.length) return;
  let lastId = null;
  for (const file of fileList) {
    try {
      const text = await file.text();
      const route = parseGPX(text, file.name);
      route.color = ROUTE_COLORS[state.routes.length % ROUTE_COLORS.length];
      await db.saveRoute(route);
      state.routes.push(route);
      lastId = route.id;
    } catch (err) {
      showToast(err.message || `Failed to import ${file.name}`);
    }
  }
  if (lastId) {
    await selectRoute(lastId, true);
    setSheetExpanded(true);
    switchTab('profile');
    showToast(`Imported ${fileList.length} GPX route${fileList.length > 1 ? 's' : ''}`);
  }
}

async function loadSampleRoute(force = false) {
  if (!force && state.routes.length > 0) return;
  try {
    const res = await fetch('./sample/catbells-loop.gpx');
    const xml = await res.text();
    const route = parseGPX(xml, 'catbells-loop.gpx');
    route.color = '#C84B24';
    await db.saveRoute(route);
    state.routes.push(route);
    await selectRoute(route.id, true);
    if (force) showToast('Loaded sample Lake District loop');
  } catch {
    showToast('Could not load sample GPX file');
  }
}

function triggerDownload(content, fileName, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function toggleGPS() {
  if (state.gpsWatchId !== null) {
    navigator.geolocation.clearWatch(state.gpsWatchId);
    state.gpsWatchId = null;
    els.gpsBtn.classList.remove('active');
    els.gpsChip.classList.add('hidden');
    map.setState({ gps: null });
    showToast('GPS tracking stopped');
    return;
  }

  if (!('geolocation' in navigator)) {
    showToast('GPS geolocation is not supported on this device');
    return;
  }

  els.gpsBtn.classList.add('active');
  showToast('Requesting GPS fix (works offline)…');
  let centeredOnce = false;

  state.gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, accuracy, heading } = pos.coords;
      const r = activeRoute();
      const nearest = r ? nearestPointOnRoute(latitude, longitude, r.stats.flatPoints) : null;
      const gpsObj = {
        lat: latitude,
        lon: longitude,
        accuracy,
        heading: Number.isFinite(heading) ? heading : null,
        offTrackM: nearest ? nearest.offTrackM : 0,
        nearest
      };
      map.setState({ gps: gpsObj });

      els.gpsChip.classList.remove('hidden');
      if (nearest && nearest.offTrackM > 40) {
        els.gpsChip.className = 'chip gps-offtrack';
        els.gpsChip.textContent = `OFF TRACK ${fmtShortDist(nearest.offTrackM)} · ±${Math.round(accuracy)}m`;
      } else {
        els.gpsChip.className = 'chip gps-live';
        const rem = nearest ? ` · ${fmtDist(nearest.remainingM)} left` : '';
        els.gpsChip.textContent = `GPS ±${Math.round(accuracy)}m${rem}`;
      }

      if (!centeredOnce) {
        centeredOnce = true;
        map.setView(latitude, longitude, Math.max(map.zoom, 14.5));
      }
    },
    (err) => {
      showToast(err.code === 1 ? 'Location permission denied' : 'Waiting for GPS signal…');
    },
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 15000 }
  );
}

async function toggleWakeLock() {
  if (state.wakeLock) {
    await state.wakeLock.release().catch(() => {});
    state.wakeLock = null;
    els.wakeLockBtn.classList.remove('active');
    showToast('Screen sleep restored');
    return;
  }
  if (!('wakeLock' in navigator)) {
    showToast('Screen wake lock not supported in this browser');
    return;
  }
  try {
    state.wakeLock = await navigator.wakeLock.request('screen');
    state.wakeLock.addEventListener('release', () => {
      state.wakeLock = null;
      els.wakeLockBtn.classList.remove('active');
    });
    els.wakeLockBtn.classList.add('active');
    showToast('Screen will stay awake on trail');
  } catch {
    showToast('Could not enable screen wake lock');
  }
}

function bindUI() {
  els.openDrawerBtn.addEventListener('click', () => openDrawer(true));
  els.closeDrawerBtn.addEventListener('click', () => openDrawer(false));
  els.drawerBackdrop.addEventListener('click', () => openDrawer(false));
  els.routePillBtn.addEventListener('click', () => setSheetExpanded(!state.sheetExpanded));
  els.sheetHandleArea.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    setSheetExpanded(!state.sheetExpanded);
  });
  els.sheetToggleBtn.addEventListener('click', () => setSheetExpanded(!state.sheetExpanded));

  els.quickOfflineBtn.addEventListener('click', () => {
    setSheetExpanded(true);
    switchTab('offline');
  });
  els.goOfflineTabBtn.addEventListener('click', () => switchTab('offline'));

  els.themeToggleBtn.addEventListener('click', async () => {
    state.theme = state.theme === 'light' ? 'dark' : 'light';
    await db.setSetting('theme', state.theme);
    updateThemeUI();
  });

  document.querySelectorAll('.tab-btn').forEach((btn) =>
    btn.addEventListener('click', () => switchTab(btn.dataset.tab))
  );

  els.gpsBtn.addEventListener('click', toggleGPS);
  els.wakeLockBtn.addEventListener('click', toggleWakeLock);
  els.fitRouteBtn.addEventListener('click', () => {
    const r = activeRoute();
    if (r) map.fitBounds(r.stats.bounds);
  });
  els.zoomInBtn.addEventListener('click', () => map.zoomBy(0.8));
  els.zoomOutBtn.addEventListener('click', () => map.zoomBy(-0.8));
  els.wptCardClose.addEventListener('click', () => {
    els.wptCard.classList.add('hidden');
    map.setState({ selectedWaypoint: null });
  });

  els.unitsToggleBtn.addEventListener('click', async () => {
    state.units = state.units === 'metric' ? 'imperial' : 'metric';
    await db.setSetting('units', state.units);
    renderActiveRoute();
  });

  els.exportGpxBtn.addEventListener('click', () => {
    const r = activeRoute();
    if (!r) return;
    const slug = r.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'route';
    triggerDownload(exportGPX(r), `${slug}.gpx`, 'application/gpx+xml');
    showToast('Exported GPX file');
  });

  els.exportKmlBtn.addEventListener('click', () => {
    const r = activeRoute();
    if (!r) return;
    const slug = r.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'route';
    triggerDownload(exportKML(r), `${slug}.kml`, 'application/vnd.google-earth.kml+xml');
    showToast('Exported KML (ready for Organic Maps / My Maps)');
  });

  els.importGpxBtn.addEventListener('click', () => els.gpxFileInput.click());
  els.gpxFileInput.addEventListener('change', (e) => {
    importFiles(e.target.files);
    e.target.value = '';
    openDrawer(false);
  });
  els.loadSampleBtn.addEventListener('click', () => {
    loadSampleRoute(true);
    openDrawer(false);
  });

  els.bufferSelect.addEventListener('change', updateTileEstimate);
  els.maxZoomSelect.addEventListener('change', updateTileEstimate);
  els.customTileUrl.addEventListener('change', async () => {
    state.customTileUrl = els.customTileUrl.value.trim();
    await db.setSetting('customTileUrl', state.customTileUrl);
    map.setLayer(currentLayer());
    updateOnlineUI();
    updateTileEstimate();
  });

  els.downloadTilesBtn.addEventListener('click', handleDownloadTiles);
  els.cancelDownloadBtn.addEventListener('click', () => state.downloadAbort?.abort());

  els.simulateOfflineToggle.addEventListener('change', async () => {
    state.simulateOffline = els.simulateOfflineToggle.checked;
    await db.setSetting('simulateOffline', state.simulateOffline);
    map.setState({ simulateOffline: state.simulateOffline });
    updateOnlineUI();
    showToast(state.simulateOffline ? 'Offline test mode enabled' : 'Online mode restored');
  });

  els.showOutlineToggle.addEventListener('change', async () => {
    state.showCachedOutline = els.showOutlineToggle.checked;
    await db.setSetting('showCachedOutline', state.showCachedOutline);
    map.setState({ showCachedOutline: state.showCachedOutline });
  });

  els.clearAllTilesBtn.addEventListener('click', async () => {
    await clearAllCachedTiles();
    for (const reg of state.regions) await db.deleteRegion(reg.id);
    state.regions = [];
    map.setState({ cachedRegions: [] });
    map.clearTileMemory();
    renderRouteList();
    refreshStorageSummary();
    showToast('Cleared all cached map tiles');
  });

  // Drag & drop GPX anywhere on screen
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    els.dropOverlay.classList.add('active');
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropOverlay.classList.remove('active');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    els.dropOverlay.classList.remove('active');
    if (e.dataTransfer?.files?.length) importFiles(e.dataTransfer.files);
  });

  window.addEventListener('online', () => {
    updateOnlineUI();
    map.setState({ simulateOffline: state.simulateOffline });
    showToast('Back online');
  });
  window.addEventListener('offline', () => {
    updateOnlineUI();
    showToast('Connection lost — switched to offline cache');
  });
  window.addEventListener('resize', () => {
    map.resize();
    if (state.sheetExpanded && state.activeTab === 'profile') chart.render();
  });

  // Android/Desktop PWA file handler launch support
  if ('launchQueue' in window && window.launchQueue.setConsumer) {
    window.launchQueue.setConsumer(async (launchParams) => {
      if (!launchParams?.files?.length) return;
      const files = [];
      for (const handle of launchParams.files) {
        files.push(await handle.getFile());
      }
      importFiles(files);
    });
  }
}

async function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('./sw.js');
  } catch (err) {
    console.warn('Service Worker registration skipped:', err);
  }
}

async function init() {
  bindUI();
  registerSW();

  const settings = await db.getAllSettings();
  state.layerId = settings.layerId || 'opentopomap';
  state.customTileUrl = settings.customTileUrl || '';
  state.units = settings.units || 'metric';
  state.theme = settings.theme || 'light';
  state.simulateOffline = Boolean(settings.simulateOffline);
  state.showCachedOutline = settings.showCachedOutline !== false;

  els.customTileUrl.value = state.customTileUrl;
  els.simulateOfflineToggle.checked = state.simulateOffline;
  els.showOutlineToggle.checked = state.showCachedOutline;

  state.routes = await db.getAllRoutes();
  state.regions = await db.getAllRegions();
  state.activeRouteId = settings.activeRouteId || state.routes[0]?.id || null;

  renderLayerGrid();
  map.setLayer(currentLayer());
  updateThemeUI();
  updateOnlineUI();

  if (state.routes.length === 0) {
    await loadSampleRoute(false);
  } else {
    renderActiveRoute();
    const r = activeRoute();
    if (r) map.fitBounds(r.stats.bounds);
  }

  refreshStorageSummary();
}

init();
