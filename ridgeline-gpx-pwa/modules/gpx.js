const EARTH_RADIUS_M = 6371000;

export function toRad(deg) {
  return (deg * Math.PI) / 180;
}

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getTagText(parent, localName) {
  if (!parent) return '';
  const el = parent.getElementsByTagName(localName)[0] || parent.getElementsByTagNameNS('*', localName)[0];
  return el && el.textContent ? el.textContent.trim() : '';
}

function getChildrenByLocalName(parent, localName) {
  const list = [];
  for (const node of parent.childNodes) {
    if (node.nodeType === 1 && (node.localName === localName || node.tagName.toLowerCase() === localName)) {
      list.push(node);
    }
  }
  return list;
}

function parsePointElement(el) {
  const lat = parseFloat(el.getAttribute('lat'));
  const lon = parseFloat(el.getAttribute('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const eleStr = getTagText(el, 'ele');
  const eleVal = eleStr !== '' ? parseFloat(eleStr) : null;
  const timeStr = getTagText(el, 'time');
  return {
    lat,
    lon,
    ele: Number.isFinite(eleVal) ? eleVal : null,
    time: timeStr || null
  };
}

export function computeStats(segments, waypoints) {
  const flatPoints = [];
  let totalDist = 0;
  let ascent = 0;
  let descent = 0;
  let minEle = Infinity;
  let maxEle = -Infinity;
  let maxGrade = 0;
  let hasElevation = false;

  let north = -90;
  let south = 90;
  let east = -180;
  let west = 180;

  const DEADBAND_M = 2.5; // Suppresses tiny GPS elevation jitter

  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    let lastAcceptedEle = null;
    for (let i = 0; i < seg.length; i++) {
      const p = seg[i];
      if (p.lat > north) north = p.lat;
      if (p.lat < south) south = p.lat;
      if (p.lon > east) east = p.lon;
      if (p.lon < west) west = p.lon;

      let stepDist = 0;
      if (i > 0) {
        const prev = seg[i - 1];
        stepDist = haversineMeters(prev.lat, prev.lon, p.lat, p.lon);
        totalDist += stepDist;
      }

      if (p.ele !== null) {
        hasElevation = true;
        if (p.ele < minEle) minEle = p.ele;
        if (p.ele > maxEle) maxEle = p.ele;

        if (lastAcceptedEle === null) {
          lastAcceptedEle = p.ele;
        } else {
          const delta = p.ele - lastAcceptedEle;
          if (Math.abs(delta) >= DEADBAND_M) {
            if (delta > 0) ascent += delta;
            else descent += Math.abs(delta);
            lastAcceptedEle = p.ele;
          }
        }

        if (i > 0 && seg[i - 1].ele !== null && stepDist > 12) {
          const grade = ((p.ele - seg[i - 1].ele) / stepDist) * 100;
          if (Math.abs(grade) < 75 && Math.abs(grade) > Math.abs(maxGrade)) {
            maxGrade = grade;
          }
        }
      }

      flatPoints.push({
        lat: p.lat,
        lon: p.lon,
        ele: p.ele,
        dist: totalDist,
        segIndex: s
      });
    }
  }

  for (const w of waypoints) {
    if (w.lat > north) north = w.lat;
    if (w.lat < south) south = w.lat;
    if (w.lon > east) east = w.lon;
    if (w.lon < west) west = w.lon;
  }

  if (north < south) {
    throw new Error('No track points, route points, or waypoints found in this GPX file.');
  }

  // Naismith's Rule estimate: 5 km/h flat + 1 hour per 600 m ascent
  const hours = totalDist / 5000 + ascent / 600;
  const estMinutes = Math.max(1, Math.round(hours * 60));

  return {
    distanceM: Math.round(totalDist),
    ascentM: hasElevation ? Math.round(ascent) : 0,
    descentM: hasElevation ? Math.round(descent) : 0,
    minEleM: hasElevation ? Math.round(minEle) : null,
    maxEleM: hasElevation ? Math.round(maxEle) : null,
    maxGradePct: hasElevation ? Math.round(maxGrade) : null,
    estMinutes,
    hasElevation,
    pointCount: flatPoints.length,
    bounds: { north, south, east, west },
    flatPoints
  };
}

export function parseGPX(xmlText, fileName = 'Imported Route.gpx') {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');
  const parseErr = doc.querySelector('parsererror');
  if (parseErr) {
    throw new Error('Could not parse GPX file — check that it is valid XML.');
  }

  const root = doc.documentElement;
  const meta = doc.getElementsByTagName('metadata')[0] || doc.getElementsByTagNameNS('*', 'metadata')[0];
  let name = getTagText(meta, 'name');
  let desc = getTagText(meta, 'desc');

  const segments = [];
  const trks = Array.from(doc.getElementsByTagName('trk'));
  for (const trk of trks) {
    if (!name) name = getTagText(trk, 'name');
    if (!desc) desc = getTagText(trk, 'desc');
    const segs = Array.from(trk.getElementsByTagName('trkseg'));
    for (const seg of segs) {
      const pts = getChildrenByLocalName(seg, 'trkpt').map(parsePointElement).filter(Boolean);
      if (pts.length > 0) segments.push(pts);
    }
  }

  // Fallback to <rte> routes if no tracks are present
  if (segments.length === 0) {
    const rtes = Array.from(doc.getElementsByTagName('rte'));
    for (const rte of rtes) {
      if (!name) name = getTagText(rte, 'name');
      if (!desc) desc = getTagText(rte, 'desc');
      const pts = getChildrenByLocalName(rte, 'rtept').map(parsePointElement).filter(Boolean);
      if (pts.length > 0) segments.push(pts);
    }
  }

  const waypoints = Array.from(doc.getElementsByTagName('wpt'))
    .map((el) => {
      const pt = parsePointElement(el);
      if (!pt) return null;
      return {
        ...pt,
        name: getTagText(el, 'name') || 'Waypoint',
        desc: getTagText(el, 'desc') || getTagText(el, 'cmt') || '',
        sym: getTagText(el, 'sym') || ''
      };
    })
    .filter(Boolean);

  if (!name) {
    name = fileName.replace(/\.gpx$/i, '').replace(/[_-]+/g, ' ').trim() || 'Trail Route';
  }

  const stats = computeStats(segments, waypoints);
  const id = `rt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  return {
    id,
    name,
    desc,
    fileName,
    color: '#C84B24',
    createdAt: Date.now(),
    segments,
    waypoints,
    stats,
    rawXml: xmlText
  };
}

/**
 * Finds the closest point on the route polyline to a given GPS lat/lon.
 * Uses local equirectangular projection for fast, accurate segment projection.
 */
export function nearestPointOnRoute(lat, lon, flatPoints) {
  if (!flatPoints || flatPoints.length === 0) return null;
  const cosLat = Math.cos(toRad(lat));
  const mPerDegLat = 111320;
  const mPerDegLon = 111320 * cosLat;

  let bestDistSq = Infinity;
  let bestResult = null;

  for (let i = 0; i < flatPoints.length; i++) {
    const p = flatPoints[i];
    if (i === 0 || p.segIndex !== flatPoints[i - 1].segIndex) {
      const dx = (p.lon - lon) * mPerDegLon;
      const dy = (p.lat - lat) * mPerDegLat;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestResult = { lat: p.lat, lon: p.lon, ele: p.ele, distAlongM: p.dist };
      }
      continue;
    }

    const a = flatPoints[i - 1];
    const ax = (a.lon - lon) * mPerDegLon;
    const ay = (a.lat - lat) * mPerDegLat;
    const bx = (p.lon - lon) * mPerDegLon;
    const by = (p.lat - lat) * mPerDegLat;
    const abx = bx - ax;
    const aby = by - ay;
    const abLenSq = abx * abx + aby * aby;
    let t = abLenSq > 0 ? -(ax * abx + ay * aby) / abLenSq : 0;
    t = Math.max(0, Math.min(1, t));

    const px = ax + t * abx;
    const py = ay + t * aby;
    const dSq = px * px + py * py;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestResult = {
        lat: a.lat + t * (p.lat - a.lat),
        lon: a.lon + t * (p.lon - a.lon),
        ele: a.ele !== null && p.ele !== null ? a.ele + t * (p.ele - a.ele) : a.ele ?? p.ele,
        distAlongM: a.dist + t * (p.dist - a.dist)
      };
    }
  }

  if (!bestResult) return null;
  const totalDist = flatPoints[flatPoints.length - 1].dist || 0;
  return {
    ...bestResult,
    offTrackM: Math.sqrt(bestDistSq),
    remainingM: Math.max(0, totalDist - bestResult.distAlongM)
  };
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function exportGPX(route) {
  if (route.rawXml && route.rawXml.includes('<gpx')) return route.rawXml;
  const wpts = (route.waypoints || [])
    .map(
      (w) => `  <wpt lat="${w.lat}" lon="${w.lon}">
    ${w.ele !== null ? `<ele>${w.ele}</ele>` : ''}
    <name>${escapeXml(w.name)}</name>
    ${w.desc ? `<desc>${escapeXml(w.desc)}</desc>` : ''}
    ${w.sym ? `<sym>${escapeXml(w.sym)}</sym>` : ''}
  </wpt>`
    )
    .join('\n');

  const segs = (route.segments || [])
    .map(
      (seg) => `    <trkseg>
${seg.map((p) => `      <trkpt lat="${p.lat}" lon="${p.lon}">${p.ele !== null ? `<ele>${p.ele}</ele>` : ''}</trkpt>`).join('\n')}
    </trkseg>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="RidgeLine" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${escapeXml(route.name)}</name>
    ${route.desc ? `<desc>${escapeXml(route.desc)}</desc>` : ''}
  </metadata>
${wpts}
  <trk>
    <name>${escapeXml(route.name)}</name>
${segs}
  </trk>
</gpx>`;
}

export function exportKML(route) {
  const placemarks = (route.waypoints || [])
    .map(
      (w) => `    <Placemark>
      <name>${escapeXml(w.name)}</name>
      ${w.desc ? `<description>${escapeXml(w.desc)}</description>` : ''}
      <Point><coordinates>${w.lon},${w.lat}${w.ele !== null ? `,${w.ele}` : ''}</coordinates></Point>
    </Placemark>`
    )
    .join('\n');

  const tracks = (route.segments || [])
    .map((seg, i) => {
      const coords = seg.map((p) => `${p.lon},${p.lat}${p.ele !== null ? `,${p.ele}` : ''}`).join(' ');
      return `    <Placemark>
      <name>${escapeXml(route.name)}${route.segments.length > 1 ? ` (Seg ${i + 1})` : ''}</name>
      <Style><LineStyle><color>ff244bc8</color><width>4</width></LineStyle></Style>
      <LineString><tessellate>1</tessellate><coordinates>${coords}</coordinates></LineString>
    </Placemark>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>${escapeXml(route.name)}</name>
    ${route.desc ? `<description>${escapeXml(route.desc)}</description>` : ''}
${tracks}
${placemarks}
  </Document>
</kml>`;
}
