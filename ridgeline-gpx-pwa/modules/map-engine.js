import { TILE_CACHE_NAME, latLonToWorldPx, worldPxToLatLon, tileUrl } from './tiles.js';

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function niceScaleMeters(rawMeters) {
  const steps = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000];
  for (const s of steps) {
    if (s >= rawMeters * 0.65) return s;
  }
  return steps[steps.length - 1];
}

export class OfflineMapEngine {
  constructor(canvas, { onViewChange, onWaypointClick, onMapTap } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onViewChange = onViewChange;
    this.onWaypointClick = onWaypointClick;
    this.onMapTap = onMapTap;

    // View state
    this.center = { lat: 54.572, lon: -3.163 };
    this.zoom = 13.4;
    this.minZoom = 2;
    this.maxZoom = 17.5;
    this.width = 0;
    this.height = 0;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);

    // Data & options
    this.layer = null;
    this.routes = [];
    this.activeRouteId = null;
    this.cachedRegions = [];
    this.simulateOffline = false;
    this.theme = 'light';
    this.units = 'metric';
    this.showWaypoints = true;
    this.showDistanceMarkers = true;
    this.showCachedOutline = true;
    this.gps = null; // { lat, lon, accuracy, heading, offTrackM, nearest }
    this.scrubPoint = null; // { lat, lon, ele, dist }
    this.selectedWaypoint = null;

    // In-memory decoded bitmap cache
    this.tileBitmaps = new Map(); // url -> { img, status: 'loading'|'loaded'|'missing'|'error', source: 'cache'|'network', lastUsed }
    this.maxMemTiles = 220;
    this.cachePromise = 'caches' in window ? caches.open(TILE_CACHE_NAME) : Promise.resolve(null);
    this.visibleStats = { total: 0, cached: 0, missing: 0 };

    // Interaction state
    this.pointers = new Map();
    this.lastPan = null;
    this.lastPinch = null;
    this.velocity = { vx: 0, vy: 0 };
    this.inertiaRaf = null;
    this.lastTapTime = 0;
    this.lastTapPos = null;
    this.waypointScreenHits = [];

    this._renderPending = false;
    this._pulsePhase = 0;
    this._pulseTimer = null;

    this._bindEvents();
    this.resize();
  }

  resize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    this.width = Math.max(1, rect.width);
    this.height = Math.max(1, rect.height);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    this.requestRender();
  }

  setLayer(layer) {
    if (this.layer && this.layer.url === layer.url) return;
    this.layer = layer;
    this.tileBitmaps.clear();
    this.requestRender();
  }

  setState(patch) {
    Object.assign(this, patch);
    if ('simulateOffline' in patch && !patch.simulateOffline) {
      // Retry previously missing tiles when returning online
      for (const [key, entry] of this.tileBitmaps.entries()) {
        if (entry.status === 'missing' || entry.status === 'error') {
          this.tileBitmaps.delete(key);
        }
      }
    }
    if (this.gps) this._startPulse();
    else this._stopPulse();
    this.requestRender();
  }

  clearTileMemory() {
    this.tileBitmaps.clear();
    this.requestRender();
  }

  _startPulse() {
    if (this._pulseTimer) return;
    this._pulseTimer = setInterval(() => {
      this._pulsePhase = (this._pulsePhase + 0.08) % (Math.PI * 2);
      this.requestRender();
    }, 65);
  }

  _stopPulse() {
    if (this._pulseTimer) {
      clearInterval(this._pulseTimer);
      this._pulseTimer = null;
    }
  }

  setView(lat, lon, zoom = this.zoom) {
    this.center = {
      lat: clamp(lat, -82, 82),
      lon: clamp(lon, -180, 180)
    };
    this.zoom = clamp(zoom, this.minZoom, this.maxZoom);
    this._emitView();
    this.requestRender();
  }

  zoomBy(delta, focalX = this.width / 2, focalY = this.height / 2) {
    const newZoom = clamp(this.zoom + delta, this.minZoom, this.maxZoom);
    if (Math.abs(newZoom - this.zoom) < 0.001) return;

    const before = this._screenToLatLon(focalX, focalY);
    this.zoom = newZoom;
    const afterPx = latLonToWorldPx(before.lat, before.lon, this.zoom);
    const centerWorldX = afterPx.x - (focalX - this.width / 2);
    const centerWorldY = afterPx.y - (focalY - this.height / 2);
    this.center = worldPxToLatLon(centerWorldX, centerWorldY, this.zoom);
    this.center.lat = clamp(this.center.lat, -82, 82);
    this._emitView();
    this.requestRender();
  }

  fitBounds(bounds, { padding = { top: 82, right: 56, bottom: 200, left: 56 }, maxZoom = 15.2 } = {}) {
    if (!bounds) return;
    const availW = Math.max(80, this.width - padding.left - padding.right);
    const availH = Math.max(80, this.height - padding.top - padding.bottom);

    let targetZoom = maxZoom;
    for (let z = maxZoom; z >= 2; z -= 0.1) {
      const nw = latLonToWorldPx(bounds.north, bounds.west, z);
      const se = latLonToWorldPx(bounds.south, bounds.east, z);
      const spanX = Math.max(1, Math.abs(se.x - nw.x));
      const spanY = Math.max(1, Math.abs(se.y - nw.y));
      if (spanX <= availW && spanY <= availH) {
        targetZoom = z;
        break;
      }
    }

    const nw = latLonToWorldPx(bounds.north, bounds.west, targetZoom);
    const se = latLonToWorldPx(bounds.south, bounds.east, targetZoom);
    const midX = (nw.x + se.x) / 2;
    const midY = (nw.y + se.y) / 2;
    // Offset center so route sits nicely in the visible window above the bottom sheet
    const offsetX = (padding.right - padding.left) / 2;
    const offsetY = (padding.bottom - padding.top) / 2;
    this.center = worldPxToLatLon(midX + offsetX, midY + offsetY, targetZoom);
    this.zoom = clamp(targetZoom, this.minZoom, maxZoom);
    this._emitView();
    this.requestRender();
  }

  _latLonToScreen(lat, lon) {
    const c = latLonToWorldPx(this.center.lat, this.center.lon, this.zoom);
    const p = latLonToWorldPx(lat, lon, this.zoom);
    return {
      x: this.width / 2 + (p.x - c.x),
      y: this.height / 2 + (p.y - c.y)
    };
  }

  _screenToLatLon(sx, sy) {
    const c = latLonToWorldPx(this.center.lat, this.center.lon, this.zoom);
    return worldPxToLatLon(c.x + (sx - this.width / 2), c.y + (sy - this.height / 2), this.zoom);
  }

  _emitView() {
    this.onViewChange?.({
      center: { ...this.center },
      zoom: this.zoom,
      visibleStats: { ...this.visibleStats }
    });
  }

  _pruneMemCache() {
    if (this.tileBitmaps.size <= this.maxMemTiles) return;
    const entries = Array.from(this.tileBitmaps.entries()).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    const removeCount = this.tileBitmaps.size - this.maxMemTiles;
    for (let i = 0; i < removeCount; i++) {
      this.tileBitmaps.delete(entries[i][0]);
    }
  }

  _requestTile(z, x, y) {
    if (!this.layer || !this.layer.url) return null;
    const url = tileUrl(this.layer, z, x, y);
    const existing = this.tileBitmaps.get(url);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing;
    }

    const entry = { img: null, status: 'loading', source: null, lastUsed: Date.now() };
    this.tileBitmaps.set(url, entry);
    this._pruneMemCache();

    (async () => {
      // 1. Always try Cache API first for instant offline reliability
      try {
        const cache = await this.cachePromise;
        if (cache) {
          const cachedRes = await cache.match(url);
          if (cachedRes) {
            const blob = await cachedRes.blob();
            const objUrl = URL.createObjectURL(blob);
            const img = new Image();
            img.onload = () => {
              entry.img = img;
              entry.status = 'loaded';
              entry.source = 'cache';
              URL.revokeObjectURL(objUrl);
              this.requestRender();
            };
            img.onerror = () => {
              entry.status = 'error';
              URL.revokeObjectURL(objUrl);
              this.requestRender();
            };
            img.src = objUrl;
            return;
          }
        }
      } catch {
        // continue to network if allowed
      }

      // 2. If offline or simulating offline, stop here — never hang waiting on network
      if (this.simulateOffline || !navigator.onLine) {
        entry.status = 'missing';
        this.requestRender();
        return;
      }

      // 3. Online fetch with CORS so successful tiles can also be saved to Cache API
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 7000);
      try {
        const res = await fetch(url, { mode: 'cors', signal: controller.signal });
        clearTimeout(timeoutId);
        if (!res.ok) {
          entry.status = 'missing';
          this.requestRender();
          return;
        }
        const clone = res.clone();
        const blob = await res.blob();
        // Opportunistically persist in offline cache
        this.cachePromise.then((cache) => cache && cache.put(url, clone)).catch(() => {});

        const objUrl = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          entry.img = img;
          entry.status = 'loaded';
          entry.source = 'network';
          URL.revokeObjectURL(objUrl);
          this.requestRender();
        };
        img.onerror = () => {
          entry.status = 'error';
          URL.revokeObjectURL(objUrl);
          this.requestRender();
        };
        img.src = objUrl;
      } catch {
        clearTimeout(timeoutId);
        entry.status = 'missing';
        this.requestRender();
      }
    })();

    return entry;
  }

  /**
   * Finds an already-loaded ancestor tile (up to 4 zooms up) so offline users
   * can still zoom in smoothly past their highest cached zoom level.
   */
  _findAncestorBitmap(z, x, y) {
    if (!this.layer || !this.layer.url) return null;
    for (let dz = 1; dz <= 4; dz++) {
      const pz = z - dz;
      if (pz < 2) break;
      const factor = Math.pow(2, dz);
      const px = Math.floor(x / factor);
      const py = Math.floor(y / factor);
      const pUrl = tileUrl(this.layer, pz, px, py);
      const entry = this.tileBitmaps.get(pUrl);
      if (entry && entry.status === 'loaded' && entry.img) {
        const subX = x - px * factor;
        const subY = y - py * factor;
        const tileSrcSize = entry.img.width / factor;
        return {
          img: entry.img,
          sx: subX * tileSrcSize,
          sy: subY * tileSrcSize,
          sw: tileSrcSize,
          sh: tileSrcSize
        };
      }
    }
    return null;
  }

  requestRender() {
    if (this._renderPending) return;
    this._renderPending = true;
    requestAnimationFrame(() => {
      this._renderPending = false;
      this.render();
    });
  }

  render() {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const isDark = this.theme === 'dark';

    ctx.save();
    ctx.scale(this.dpr, this.dpr);

    // 1. Cartographic base background
    ctx.fillStyle = isDark ? '#141B17' : '#ECE7DC';
    ctx.fillRect(0, 0, w, h);

    // 2. Draw crisp lat/lon graticule behind/under missing tiles
    this._drawGraticule(ctx, w, h, isDark);

    // 3. Draw map tiles
    const tileZoom = Math.max(
      this.layer?.minZoom || 2,
      Math.min(this.layer?.maxZoom || 16, Math.round(this.zoom))
    );
    const scaleFactor = Math.pow(2, this.zoom - tileZoom);
    const drawSize = 256 * scaleFactor;
    const maxTile = Math.pow(2, tileZoom);

    const centerTileWorld = latLonToWorldPx(this.center.lat, this.center.lon, tileZoom);
    const minTileX = Math.floor((centerTileWorld.x - w / (2 * scaleFactor)) / 256) - 1;
    const maxTileX = Math.floor((centerTileWorld.x + w / (2 * scaleFactor)) / 256) + 1;
    const minTileY = Math.max(0, Math.floor((centerTileWorld.y - h / (2 * scaleFactor)) / 256) - 1);
    const maxTileY = Math.min(maxTile - 1, Math.floor((centerTileWorld.y + h / (2 * scaleFactor)) / 256) + 1);

    if (isDark) {
      ctx.filter = 'brightness(0.76) contrast(1.06) saturate(0.78)';
    }

    let totalVis = 0;
    let cachedVis = 0;
    let missingVis = 0;

    for (let tx = minTileX; tx <= maxTileX; tx++) {
      const wrappedX = ((tx % maxTile) + maxTile) % maxTile;
      for (let ty = minTileY; ty <= maxTileY; ty++) {
        const dx = w / 2 + (tx * 256 - centerTileWorld.x) * scaleFactor;
        const dy = h / 2 + (ty * 256 - centerTileWorld.y) * scaleFactor;

        if (dx + drawSize < 0 || dx > w || dy + drawSize < 0 || dy > h) continue;
        totalVis++;

        const entry = this._requestTile(tileZoom, wrappedX, ty);
        if (entry && entry.status === 'loaded' && entry.img) {
          // Slight +0.5px overlap prevents hairline seams between fractional tiles
          ctx.drawImage(entry.img, dx, dy, drawSize + 0.5, drawSize + 0.5);
          cachedVis++;
        } else {
          // Smooth overzoom fallback from cached ancestor tile!
          const ancestor = this._findAncestorBitmap(tileZoom, wrappedX, ty);
          if (ancestor) {
            ctx.drawImage(
              ancestor.img,
              ancestor.sx, ancestor.sy, ancestor.sw, ancestor.sh,
              dx, dy, drawSize + 0.5, drawSize + 0.5
            );
            cachedVis++;
          } else if (entry && (entry.status === 'missing' || entry.status === 'error')) {
            missingVis++;
            this._drawMissingTileHint(ctx, dx, dy, drawSize, tileZoom, wrappedX, ty, isDark);
          }
        }
      }
    }
    ctx.filter = 'none';

    this.visibleStats = { total: totalVis, cached: cachedVis, missing: missingVis };

    // 4. Cached offline region outlines
    if (this.showCachedOutline && this.cachedRegions.length > 0) {
      this._drawCachedRegions(ctx, isDark);
    }

    // 5. Inactive routes (subtle muted line)
    for (const r of this.routes) {
      if (r.id === this.activeRouteId) continue;
      this._drawRoute(ctx, r, false, isDark);
    }

    // 6. Active GPX route + distance markers + start/finish pins + waypoints
    const active = this.routes.find((r) => r.id === this.activeRouteId);
    this.waypointScreenHits = [];
    if (active) {
      this._drawRoute(ctx, active, true, isDark);
      if (this.showWaypoints) {
        this._drawWaypoints(ctx, active, isDark);
      }
    }

    // 7. Elevation scrub marker
    if (this.scrubPoint) {
      this._drawScrubMarker(ctx, this.scrubPoint, isDark);
    }

    // 8. Live GPS position & off-track guide line
    if (this.gps) {
      this._drawGPS(ctx, this.gps, isDark);
    }

    // 9. Crisp scale bar
    this._drawScaleBar(ctx, w, h, isDark);

    ctx.restore();
    this.onViewChange?.({
      center: { ...this.center },
      zoom: this.zoom,
      visibleStats: { ...this.visibleStats }
    });
  }

  _drawGraticule(ctx, w, h, isDark) {
    const nw = this._screenToLatLon(0, 0);
    const se = this._screenToLatLon(w, h);
    const span = Math.max(Math.abs(nw.lat - se.lat), Math.abs(se.lon - nw.lon));
    const step = span > 20 ? 5 : span > 8 ? 2 : span > 2 ? 0.5 : span > 0.5 ? 0.1 : span > 0.15 ? 0.02 : span > 0.04 ? 0.01 : 0.005;

    ctx.save();
    ctx.strokeStyle = isDark ? 'rgba(210, 224, 214, 0.07)' : 'rgba(65, 76, 62, 0.09)';
    ctx.lineWidth = 1;
    ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = isDark ? 'rgba(210, 224, 214, 0.34)' : 'rgba(65, 76, 62, 0.38)';

    const startLat = Math.floor(se.lat / step) * step;
    const endLat = Math.ceil(nw.lat / step) * step;
    for (let lat = startLat; lat <= endLat; lat += step) {
      const p = this._latLonToScreen(lat, this.center.lon);
      if (p.y < -10 || p.y > h + 10) continue;
      ctx.beginPath();
      ctx.moveTo(0, Math.round(p.y) + 0.5);
      ctx.lineTo(w, Math.round(p.y) + 0.5);
      ctx.stroke();
      if (p.y > 72 && p.y < h - 180) {
        ctx.fillText(`${lat.toFixed(step < 0.05 ? 3 : 2)}°`, 10, p.y - 4);
      }
    }

    const startLon = Math.floor(nw.lon / step) * step;
    const endLon = Math.ceil(se.lon / step) * step;
    for (let lon = startLon; lon <= endLon; lon += step) {
      const p = this._latLonToScreen(this.center.lat, lon);
      if (p.x < -10 || p.x > w + 10) continue;
      ctx.beginPath();
      ctx.moveTo(Math.round(p.x) + 0.5, 0);
      ctx.lineTo(Math.round(p.x) + 0.5, h);
      ctx.stroke();
      if (p.x > 46 && p.x < w - 58) {
        ctx.fillText(`${lon.toFixed(step < 0.05 ? 3 : 2)}°`, p.x + 4, 72);
      }
    }
    ctx.restore();
  }

  _drawMissingTileHint(ctx, dx, dy, size, z, x, y, isDark) {
    ctx.save();
    ctx.strokeStyle = isDark ? 'rgba(210, 224, 214, 0.09)' : 'rgba(110, 102, 86, 0.14)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(dx + 0.5, dy + 0.5, size - 1, size - 1);
    ctx.setLineDash([]);
    // Subtle corner crosshair
    const cx = dx + size / 2;
    const cy = dy + size / 2;
    ctx.strokeStyle = isDark ? 'rgba(210, 224, 214, 0.08)' : 'rgba(110, 102, 86, 0.12)';
    ctx.beginPath();
    ctx.moveTo(cx - 6, cy);
    ctx.lineTo(cx + 6, cy);
    ctx.moveTo(cx, cy - 6);
    ctx.lineTo(cx, cy + 6);
    ctx.stroke();
    ctx.restore();
  }

  _drawCachedRegions(ctx, isDark) {
    ctx.save();
    ctx.strokeStyle = isDark ? 'rgba(82, 183, 136, 0.45)' : 'rgba(37, 99, 75, 0.40)';
    ctx.fillStyle = isDark ? 'rgba(82, 183, 136, 0.04)' : 'rgba(37, 99, 75, 0.03)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 5]);
    for (const reg of this.cachedRegions) {
      if (!reg.bounds) continue;
      const nw = this._latLonToScreen(reg.bounds.north, reg.bounds.west);
      const se = this._latLonToScreen(reg.bounds.south, reg.bounds.east);
      const rw = se.x - nw.x;
      const rh = se.y - nw.y;
      if (rw > 4 && rh > 4) {
        ctx.fillRect(nw.x, nw.y, rw, rh);
        ctx.strokeRect(nw.x, nw.y, rw, rh);
      }
    }
    ctx.restore();
  }

  _drawRoute(ctx, route, isActive, isDark) {
    const segs = route.segments || [];
    if (!segs.length) return;
    const strokeColor = isActive ? (route.color || '#C84B24') : (isDark ? 'rgba(200,210,204,0.45)' : 'rgba(65,76,62,0.4)');

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    for (const seg of segs) {
      if (seg.length < 2) continue;
      ctx.beginPath();
      for (let i = 0; i < seg.length; i++) {
        const s = this._latLonToScreen(seg[i].lat, seg[i].lon);
        if (i === 0) ctx.moveTo(s.x, s.y);
        else ctx.lineTo(s.x, s.y);
      }

      if (isActive) {
        // High-contrast casing for instant legibility on topographic contours
        ctx.strokeStyle = isDark ? 'rgba(12, 18, 14, 0.92)' : 'rgba(255, 255, 255, 0.94)';
        ctx.lineWidth = 7.5;
        ctx.stroke();

        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = 4.2;
        ctx.stroke();
      } else {
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = 2.5;
        ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    if (isActive) {
      const flat = route.stats?.flatPoints || [];
      // Directional chevrons along trail
      let accumPx = 45;
      for (let i = 1; i < flat.length; i++) {
        if (flat[i].segIndex !== flat[i - 1].segIndex) continue;
        const a = this._latLonToScreen(flat[i - 1].lat, flat[i - 1].lon);
        const b = this._latLonToScreen(flat[i].lat, flat[i].lon);
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len < 1) continue;
        accumPx += len;
        if (accumPx >= 115) {
          accumPx = 0;
          const mx = (a.x + b.x) / 2;
          const my = (a.y + b.y) / 2;
          const ang = Math.atan2(b.y - a.y, b.x - a.x);
          ctx.save();
          ctx.translate(mx, my);
          ctx.rotate(ang);
          ctx.beginPath();
          ctx.moveTo(-4, -3.8);
          ctx.lineTo(3, 0);
          ctx.lineTo(-4, 3.8);
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1.8;
          ctx.stroke();
          ctx.restore();
        }
      }

      // Distance mile/km markers
      if (this.showDistanceMarkers && flat.length > 2) {
        const unitM = this.units === 'imperial' ? 1609.344 : 1000;
        const labelUnit = this.units === 'imperial' ? 'mi' : 'km';
        let nextMark = unitM;
        const total = flat[flat.length - 1].dist;
        const step = total > unitM * 25 ? unitM * 5 : total > unitM * 12 ? unitM * 2 : unitM;
        nextMark = step;

        for (let i = 1; i < flat.length; i++) {
          if (flat[i].dist >= nextMark && nextMark < total - unitM * 0.25) {
            const p = this._latLonToScreen(flat[i].lat, flat[i].lon);
            const num = Math.round(nextMark / unitM);
            this._drawBadge(ctx, p.x, p.y, `${num}`, isDark, labelUnit);
            nextMark += step;
          }
        }
      }

      // Start & finish pins
      const firstSeg = segs[0];
      const lastSeg = segs[segs.length - 1];
      const startPt = firstSeg?.[0];
      const endPt = lastSeg?.[lastSeg.length - 1];
      if (startPt) {
        const sp = this._latLonToScreen(startPt.lat, startPt.lon);
        const isLoop = endPt && Math.hypot(sp.x - this._latLonToScreen(endPt.lat, endPt.lon).x, sp.y - this._latLonToScreen(endPt.lat, endPt.lon).y) < 16;
        if (!isLoop && endPt) {
          const ep = this._latLonToScreen(endPt.lat, endPt.lon);
          ctx.beginPath();
          ctx.arc(ep.x, ep.y, 7.5, 0, Math.PI * 2);
          ctx.fillStyle = strokeColor;
          ctx.fill();
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = '#FFFFFF';
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, 8, 0, Math.PI * 2);
        ctx.fillStyle = '#1B4332';
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = '#FFFFFF';
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, 2.8, 0, Math.PI * 2);
        ctx.fillStyle = '#FFFFFF';
        ctx.fill();
      }
    }

    ctx.restore();
  }

  _drawBadge(ctx, x, y, text, isDark) {
    ctx.save();
    ctx.font = '700 10px Inter, system-ui, sans-serif';
    const w = Math.max(18, ctx.measureText(text).width + 8);
    const h = 16;
    ctx.beginPath();
    ctx.roundRect(x - w / 2, y - h / 2, w, h, 8);
    ctx.fillStyle = isDark ? '#1F2C24' : '#1B241E';
    ctx.fill();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = isDark ? '#C7D3CB' : '#FFFFFF';
    ctx.stroke();
    ctx.fillStyle = '#FFFFFF';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y + 0.5);
    ctx.restore();
  }

  _drawWaypoints(ctx, route, isDark) {
    const wpts = route.waypoints || [];
    const placedLabels = [];
    ctx.save();

    for (const w of wpts) {
      const p = this._latLonToScreen(w.lat, w.lon);
      if (p.x < -40 || p.x > this.width + 40 || p.y < -40 || p.y > this.height + 40) continue;

      const sym = (w.sym || '').toLowerCase();
      const isSummit = sym.includes('summit') || sym.includes('peak') || w.name.toLowerCase().includes('summit');
      const isWater = sym.includes('water') || w.name.toLowerCase().includes('stream');
      const isSelected = this.selectedWaypoint && this.selectedWaypoint.name === w.name && this.selectedWaypoint.lat === w.lat;

      const bg = isSummit ? '#C84B24' : isWater ? '#1D6FA5' : sym.includes('camp') ? '#2D6A4F' : '#1B4332';

      ctx.beginPath();
      ctx.arc(p.x, p.y, isSelected ? 10 : 7.5, 0, Math.PI * 2);
      ctx.fillStyle = bg;
      ctx.fill();
      ctx.lineWidth = isSelected ? 2.8 : 2;
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();

      // Inner glyph
      ctx.fillStyle = '#FFFFFF';
      if (isSummit) {
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - 3.6);
        ctx.lineTo(p.x + 3.8, p.y + 2.8);
        ctx.lineTo(p.x - 3.8, p.y + 2.8);
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }

      this.waypointScreenHits.push({ waypoint: w, x: p.x, y: p.y, r: 18 });

      // Collision-free label
      if (this.zoom >= 12.2 || isSummit || isSelected) {
        ctx.font = '600 11px Inter, system-ui, sans-serif';
        const label = w.name;
        const tw = ctx.measureText(label).width;
        const lx = p.x + 12;
        const ly = p.y;
        const box = { x1: lx - 3, y1: ly - 9, x2: lx + tw + 5, y2: ly + 9 };
        const overlaps = placedLabels.some(
          (b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2)
        );
        if (!overlaps || isSelected) {
          placedLabels.push(box);
          ctx.lineWidth = 3.5;
          ctx.strokeStyle = isDark ? 'rgba(18, 24, 20, 0.9)' : 'rgba(250, 247, 240, 0.94)';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.strokeText(label, lx, ly);
          ctx.fillStyle = isDark ? '#F3F6F4' : '#1B241E';
          ctx.fillText(label, lx, ly);
        }
      }
    }
    ctx.restore();
  }

  _drawScrubMarker(ctx, pt, isDark) {
    const p = this._latLonToScreen(pt.lat, pt.lon);
    ctx.save();
    ctx.beginPath();
    ctx.arc(p.x, p.y, 13, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(200, 75, 36, 0.22)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(p.x, p.y, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = isDark ? '#F7F5F0' : '#1B241E';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#C84B24';
    ctx.stroke();
    ctx.restore();
  }

  _drawGPS(ctx, gps, isDark) {
    const p = this._latLonToScreen(gps.lat, gps.lon);
    const metersPerPx = (156543.03392 * Math.cos((gps.lat * Math.PI) / 180)) / Math.pow(2, this.zoom);
    const accPx = clamp((gps.accuracy || 12) / metersPerPx, 10, 140);

    ctx.save();

    // Dashed warning line to trail if off-track
    if (gps.nearest && gps.offTrackM > 35) {
      const np = this._latLonToScreen(gps.nearest.lat, gps.nearest.lon);
      ctx.beginPath();
      ctx.setLineDash([5, 5]);
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(np.x, np.y);
      ctx.strokeStyle = '#C84B24';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Accuracy halo
    ctx.beginPath();
    ctx.arc(p.x, p.y, accPx, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(37, 99, 235, 0.14)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(37, 99, 235, 0.35)';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Pulse ring
    const pulse = (Math.sin(this._pulsePhase) + 1) / 2;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 10 + pulse * 10, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(37, 99, 235, ${0.45 * (1 - pulse)})`;
    ctx.lineWidth = 2;
    ctx.stroke();

    // Heading cone
    if (Number.isFinite(gps.heading)) {
      const rad = ((gps.heading - 90) * Math.PI) / 180;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.arc(p.x, p.y, 32, rad - 0.36, rad + 0.36);
      ctx.closePath();
      ctx.fillStyle = 'rgba(37, 99, 235, 0.24)';
      ctx.fill();
    }

    // Core blue dot
    ctx.beginPath();
    ctx.arc(p.x, p.y, 7.5, 0, Math.PI * 2);
    ctx.fillStyle = '#2563EB';
    ctx.fill();
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = isDark ? '#141B17' : '#FFFFFF';
    ctx.stroke();

    ctx.restore();
  }

  _drawScaleBar(ctx, w, h, isDark) {
    const metersPerPx = (156543.03392 * Math.cos((this.center.lat * Math.PI) / 180)) / Math.pow(2, this.zoom);
    const maxBarPx = 96;
    const isImp = this.units === 'imperial';
    const rawMeters = isImp ? (metersPerPx * maxBarPx) * 3.28084 : metersPerPx * maxBarPx;
    const nice = niceScaleMeters(rawMeters);
    const barMeters = isImp ? nice / 3.28084 : nice;
    const barPx = barMeters / metersPerPx;
    if (barPx < 24 || barPx > 180) return;

    const label = isImp
      ? nice >= 5280
        ? `${(nice / 5280).toFixed(nice % 5280 === 0 ? 0 : 1)} mi`
        : `${Math.round(nice)} ft`
      : nice >= 1000
      ? `${nice / 1000} km`
      : `${nice} m`;

    const isDesktop = w >= 820;
    const x = w - 14 - barPx;
    const y = isDesktop ? h - 38 : h - 114;
    ctx.save();
    ctx.strokeStyle = isDark ? 'rgba(240,244,241,0.85)' : 'rgba(27,36,30,0.82)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, y - 4);
    ctx.lineTo(x, y);
    ctx.lineTo(x + barPx, y);
    ctx.lineTo(x + barPx, y - 4);
    ctx.stroke();

    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = isDark ? 'rgba(240,244,241,0.88)' : 'rgba(27,36,30,0.86)';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.lineWidth = 3;
    ctx.strokeStyle = isDark ? 'rgba(20,27,23,0.85)' : 'rgba(247,245,240,0.85)';
    ctx.strokeText(label, x + barPx, y - 4);
    ctx.fillText(label, x + barPx, y - 4);
    ctx.restore();
  }

  _panBy(dx, dy) {
    const c = latLonToWorldPx(this.center.lat, this.center.lon, this.zoom);
    this.center = worldPxToLatLon(c.x - dx, c.y - dy, this.zoom);
    this.center.lat = clamp(this.center.lat, -82, 82);
    this.requestRender();
  }

  _bindEvents() {
    const el = this.canvas;
    el.style.touchAction = 'none';

    el.addEventListener('pointerdown', (e) => {
      if (this.inertiaRaf) {
        cancelAnimationFrame(this.inertiaRaf);
        this.inertiaRaf = null;
      }
      el.setPointerCapture(e.pointerId);
      const rect = el.getBoundingClientRect();
      const pt = { x: e.clientX - rect.left, y: e.clientY - rect.top, t: performance.now() };
      this.pointers.set(e.pointerId, pt);

      if (this.pointers.size === 1) {
        this.lastPan = { ...pt, startX: pt.x, startY: pt.y, moved: false };
        this.velocity = { vx: 0, vy: 0 };
      } else if (this.pointers.size === 2) {
        const [a, b] = Array.from(this.pointers.values());
        this.lastPinch = {
          dist: Math.max(10, Math.hypot(b.x - a.x, b.y - a.y)),
          midX: (a.x + b.x) / 2,
          midY: (a.y + b.y) / 2
        };
      }
    });

    el.addEventListener('pointermove', (e) => {
      if (!this.pointers.has(e.pointerId)) return;
      const rect = el.getBoundingClientRect();
      const pt = { x: e.clientX - rect.left, y: e.clientY - rect.top, t: performance.now() };
      this.pointers.set(e.pointerId, pt);

      if (this.pointers.size === 2 && this.lastPinch) {
        const [a, b] = Array.from(this.pointers.values());
        const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        const deltaZoom = Math.log2(dist / this.lastPinch.dist);
        this._panBy(midX - this.lastPinch.midX, midY - this.lastPinch.midY);
        this.zoomBy(deltaZoom, midX, midY);
        this.lastPinch = { dist, midX, midY };
        return;
      }

      if (this.pointers.size === 1 && this.lastPan) {
        const dx = pt.x - this.lastPan.x;
        const dy = pt.y - this.lastPan.y;
        const dt = Math.max(8, pt.t - this.lastPan.t);
        if (Math.hypot(pt.x - this.lastPan.startX, pt.y - this.lastPan.startY) > 6) {
          this.lastPan.moved = true;
        }
        this._panBy(dx, dy);
        this.velocity = { vx: (dx / dt) * 16, vy: (dy / dt) * 16 };
        this.lastPan.x = pt.x;
        this.lastPan.y = pt.y;
        this.lastPan.t = pt.t;
      }
    });

    const endPointer = (e) => {
      if (!this.pointers.has(e.pointerId)) return;
      const wasSingle = this.pointers.size === 1;
      const pan = this.lastPan;
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.lastPinch = null;

      if (wasSingle && pan && !pan.moved) {
        // Check waypoint hit
        const hit = this.waypointScreenHits.find((h) => Math.hypot(pan.startX - h.x, pan.startY - h.y) <= h.r);
        if (hit) {
          this.selectedWaypoint = hit.waypoint;
          this.onWaypointClick?.(hit.waypoint);
          this.requestRender();
        } else {
          // Double-tap zoom check
          const now = performance.now();
          if (this.lastTapPos && now - this.lastTapTime < 280 && Math.hypot(pan.startX - this.lastTapPos.x, pan.startY - this.lastTapPos.y) < 30) {
            this.zoomBy(1, pan.startX, pan.startY);
            this.lastTapTime = 0;
          } else {
            this.lastTapTime = now;
            this.lastTapPos = { x: pan.startX, y: pan.startY };
            this.selectedWaypoint = null;
            this.onMapTap?.(this._screenToLatLon(pan.startX, pan.startY));
            this.requestRender();
          }
        }
      } else if (wasSingle && pan && pan.moved && Math.hypot(this.velocity.vx, this.velocity.vy) > 1.2) {
        const step = () => {
          this.velocity.vx *= 0.91;
          this.velocity.vy *= 0.91;
          this._panBy(this.velocity.vx, this.velocity.vy);
          if (Math.hypot(this.velocity.vx, this.velocity.vy) > 0.35) {
            this.inertiaRaf = requestAnimationFrame(step);
          } else {
            this.inertiaRaf = null;
          }
        };
        this.inertiaRaf = requestAnimationFrame(step);
      }

      if (this.pointers.size === 0) this.lastPan = null;
    };

    el.addEventListener('pointerup', endPointer);
    el.addEventListener('pointercancel', endPointer);

    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        const delta = -e.deltaY * 0.0028;
        this.zoomBy(clamp(delta, -0.8, 0.8), e.clientX - rect.left, e.clientY - rect.top);
      },
      { passive: false }
    );
  }
}
