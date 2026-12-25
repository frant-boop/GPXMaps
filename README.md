# RidgeLine - Offline GPX Trail Maps (PWA)

A zero-dependency, offline-first Progressive Web App for loading `.gpx` hiking, trail-running, and backcountry routes, caching topographic map tiles for offline use, and navigating with live GPS in airplane mode.

## Features
- **True Offline Persistence**: Service Worker precaches the entire app shell; IndexedDB stores imported GPX routes, waypoints, and region metadata; Cache API stores map tiles.
- **Smart Trail-Corridor Tile Caching**: Downloads only tiles within a chosen buffer (`0.5–3 km`) of the GPX track rather than a giant bounding rectangle, saving storage and respecting volunteer tile servers.
- **Zero-Dependency Map Engine**: Custom HiDPI Web Mercator canvas renderer with pinch-zoom, inertia panning, directional chevrons, distance markers, collision-free waypoint labels, and **ancestor-tile overzoom fallback** when zoomed past cached levels offline.
- **Interactive Elevation Profile**: Scrub across the elevation chart to highlight the exact location on the map. Shows distance, smoothed climb/descent, max grade, and Naismith's Rule hiking time.
- **Offline GPS & Off-Track Warning**: Uses the phone's hardware GPS chip (works in airplane mode) to display position, accuracy halo, heading cone, remaining distance, and off-track warning line.
- **Interoperable Exports**: Export any route back to `.gpx` or `.kml` (for Organic Maps, OsmAnd, or Google My Maps).
- **Custom Tile URL Support**: Plug in your own API key from MapTiler, Thunderforest, Stadia, OS Maps, or a self-hosted tile server for larger trips.

## Quick Local Run
```bash
python3 -m http.server 8080 --directory /home/antigravity/ridgeline-gpx-pwa
```
Open `http://localhost:8080` in your browser.

## Installing on Your Phone (Recommended)
Browsers require **HTTPS** for Service Workers, offline caching, and GPS geolocation on mobile devices. Upload this folder to any free static host:
- **GitHub Pages**: Push this folder to a repo → Settings → Pages → Deploy from branch.
- **Netlify / Cloudflare Pages**: Drag & drop the `ridgeline-gpx-pwa` folder directly in the dashboard.

Then on your phone:
- **iPhone (Safari)**: Open the HTTPS URL → tap **Share** → **Add to Home Screen**.
- **Android (Chrome)**: Open the HTTPS URL → tap **⋮** → **Install app**.

Before losing cell signal:
1. Open RidgeLine and import your `.gpx` file.
2. Open the **Offline** tab → choose **OpenTopoMap** (or your Custom Tile URL), buffer, and zoom level → tap **Download Offline Map**.
3. Toggle **Simulate Offline Mode** to confirm your route and cached tiles stay loaded.
