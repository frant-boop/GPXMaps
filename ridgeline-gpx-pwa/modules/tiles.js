import { toRad } from './gpx.js';

export const TILE_CACHE_NAME = 'ridgeline-tiles-v1';

export const BASE_LAYERS = {
  opentopomap: {
    id: 'opentopomap',
    name: 'OpenTopoMap',
    subtitle: 'Contours, peaks & hiking trails',
    url: 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
    minZoom: 2,
    maxZoom: 16,
    attribution: '© OpenTopoMap (CC-BY-SA) · © OSM',
    avgBytes: 34000
  },
  cyclosm: {
    id: 'cyclosm',
    name: 'CyclOSM',
    subtitle: 'Detailed footpaths, tracks & shelters',
    url: 'https://a.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png',
    minZoom: 2,
    maxZoom: 17,
    attribution: '© CyclOSM · © OpenStreetMap',
    avgBytes: 28000
  },
  osm: {
    id: 'osm',
    name: 'OpenStreetMap',
    subtitle: 'Clean standard roads & trails',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    minZoom: 2,
    maxZoom: 18,
    attribution: '© OpenStreetMap contributors',
    avgBytes: 22000
  },
  custom: {
    id: 'custom',
    name: 'Custom Tile URL',
    subtitle: 'MapTiler, Thunderforest, Stadia, OS Maps',
    url: '',
    minZoom: 2,
    maxZoom: 18,
    attribution: 'Custom tile provider',
    avgBytes: 28000
  }
};

export function resolveLayer(layerId, customUrl, customAttribution) {
  if (layerId === 'custom' && customUrl && customUrl.includes('{z}') && customUrl.includes('{x}') && customUrl.includes('{y}')) {
    return {
      ...BASE_LAYERS.custom,
      url: customUrl.trim(),
      attribution: customAttribution || BASE_LAYERS.custom.attribution
    };
  }
  return BASE_LAYERS[layerId] || BASE_LAYERS.opentopomap;
}

export function tileUrl(layer, z, x, y) {
  return layer.url
    .replace('{s}', 'a')
    .replace('{z}', String(z))
    .replace('{x}', String(x))
    .replace('{y}', String(y));
}

export function latLonToWorldPx(lat, lon, zoom) {
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const scale = 256 * Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * scale;
  const sinLat = Math.sin(toRad(clampedLat));
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

export function worldPxToLatLon(wx, wy, zoom) {
  const scale = 256 * Math.pow(2, zoom);
  const lon = (wx / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * wy) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lon };
}

export function latLonToTile(lat, lon, z) {
  const px = latLonToWorldPx(lat, lon, z);
  const maxTile = Math.pow(2, z) - 1;
  return {
    x: Math.max(0, Math.min(maxTile, Math.floor(px.x / 256))),
    y: Math.max(0, Math.min(maxTile, Math.floor(px.y / 256)))
  };
}

/**
 * Computes a corridor of XYZ tiles along a GPX route so offline downloads
 * stay compact and focused on the trail + buffer instead of a huge rectangle.
 */
export function buildCorridorTiles(flatPoints, bounds, bufferKm, minZoom, maxZoom) {
  const safeMin = Math.max(2, Math.min(minZoom, maxZoom));
  const safeMax = Math.min(17, Math.max(safeMin, maxZoom));
  const latPad = bufferKm / 111.32;
  const midLat = (bounds.north + bounds.south) / 2;
  const lonPad = bufferKm / (111.32 * Math.max(0.15, Math.cos(toRad(midLat))));

  const paddedBounds = {
    north: Math.min(85, bounds.north + latPad),
    south: Math.max(-85, bounds.south - latPad),
    east: Math.min(180, bounds.east + lonPad),
    west: Math.max(-180, bounds.west - lonPad)
  };

  // Sample points modestly for fast corridor tile marking
  const step = Math.max(1, Math.floor((flatPoints?.length || 0) / 350));
  const samples = [];
  if (flatPoints && flatPoints.length > 0) {
    for (let i = 0; i < flatPoints.length; i += step) {
      samples.push(flatPoints[i]);
    }
    samples.push(flatPoints[flatPoints.length - 1]);
  }

  const tiles = [];

  for (let z = safeMin; z <= safeMax; z++) {
    const maxTile = Math.pow(2, z) - 1;
    // Use full padded bbox for low zooms or if no track points exist
    if (z <= 12 || samples.length === 0) {
      const nw = latLonToTile(paddedBounds.north, paddedBounds.west, z);
      const se = latLonToTile(paddedBounds.south, paddedBounds.east, z);
      for (let x = nw.x; x <= se.x; x++) {
        for (let y = nw.y; y <= se.y; y++) {
          tiles.push({ z, x, y });
        }
      }
    } else {
      const set = new Set();
      for (const p of samples) {
        const nw = latLonToTile(p.lat + latPad, p.lon - lonPad, z);
        const se = latLonToTile(p.lat - latPad, p.lon + lonPad, z);
        for (let x = Math.max(0, nw.x); x <= Math.min(maxTile, se.x); x++) {
          for (let y = Math.max(0, nw.y); y <= Math.min(maxTile, se.y); y++) {
            set.add(`${x}:${y}`);
          }
        }
      }
      for (const key of set) {
        const [x, y] = key.split(':').map(Number);
        tiles.push({ z, x, y });
      }
    }
  }

  return tiles;
}

export function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function downloadCorridorTiles(tiles, layer, { concurrency = 3, delayMs = 80, signal, onProgress } = {}) {
  const cache = await caches.open(TILE_CACHE_NAME);
  let completed = 0;
  let saved = 0;
  let skippedCached = 0;
  let failed = 0;
  let totalBytes = 0;
  const savedUrls = [];
  let cursor = 0;

  async function worker() {
    while (cursor < tiles.length) {
      if (signal?.aborted) break;
      const idx = cursor++;
      const t = tiles[idx];
      const url = tileUrl(layer, t.z, t.x, t.y);

      try {
        const existing = await cache.match(url);
        if (existing) {
          skippedCached++;
          saved++;
          savedUrls.push(url);
          const blob = await existing.clone().blob().catch(() => null);
          if (blob) totalBytes += blob.size;
        } else {
          const res = await fetch(url, { mode: 'cors', signal });
          if (res && res.ok) {
            const clone = res.clone();
            const blob = await res.blob().catch(() => null);
            await cache.put(url, clone);
            saved++;
            savedUrls.push(url);
            totalBytes += blob ? blob.size : layer.avgBytes;
          } else {
            failed++;
          }
          if (delayMs > 0) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
        }
      } catch (err) {
        if (err && err.name === 'AbortError') break;
        failed++;
      }

      completed++;
      onProgress?.({ completed, total: tiles.length, saved, skippedCached, failed, totalBytes });
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, tiles.length)) }, () => worker());
  await Promise.all(workers);

  return {
    aborted: Boolean(signal?.aborted),
    total: tiles.length,
    saved,
    skippedCached,
    failed,
    totalBytes,
    savedUrls
  };
}

export async function deleteRegionCachedTiles(urls = []) {
  if (!urls.length) return;
  const cache = await caches.open(TILE_CACHE_NAME);
  await Promise.all(urls.map((u) => cache.delete(u)));
}

export async function clearAllCachedTiles() {
  await caches.delete(TILE_CACHE_NAME);
}

export async function getStorageSummary() {
  let tileCount = 0;
  try {
    const cache = await caches.open(TILE_CACHE_NAME);
    const keys = await cache.keys();
    tileCount = keys.length;
  } catch {
    tileCount = 0;
  }

  let usageBytes = null;
  let quotaBytes = null;
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      usageBytes = est.usage ?? null;
      quotaBytes = est.quota ?? null;
    } catch {
      // ignore
    }
  }

  return { tileCount, usageBytes, quotaBytes };
}
