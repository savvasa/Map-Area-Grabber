# Map Area Grabber

> [!WARNING]
> **AI-generated tool.** The code, tests and documentation in this repository were written by Claude, Anthropic's AI,
> under the direction of the repository owner. It has been tested on local copies of the supported map sites, but not
> on every live site. Use it at your own risk, check its output, and respect each map site's terms of use.

A Tampermonkey userscript: drag a box on a web map and save that area as lossless images at the map service's full
native detail, with an info file, every tile, dated versions, an offline viewer and change detection.

![Offline viewer with a marked change](docs/viewer-preview.png)

## Install (once, about 3 minutes)
1. In Chrome or Edge, install the free **Tampermonkey** extension from the browser's extension store.
2. Allow userscripts. In Chrome, open `chrome://extensions`, click **Details** under Tampermonkey and switch on
   **Allow user scripts** (on older versions, turn on **Developer mode** at the top right instead). Edge works the same
   way under `edge://extensions`.
3. Open **[map-area-grabber.user.js](https://raw.githubusercontent.com/savvasa/Map-Area-Grabber/main/map-area-grabber.user.js)**.
   Tampermonkey shows an install page: click **Install**. Tampermonkey checks this address for new versions by itself.
4. The first time it downloads something, Tampermonkey may ask whether the script can connect to a site.
   Choose **Always allow all domains**.

It finds the map on most sites built with ArcGIS (JS 3.x and 4.x), Leaflet or MapLibre/Mapbox, and maps made of
plain image tiles. Image sources: ArcGIS MapServer and ImageServer, cached tiles, WMS and XYZ tiles.
It is set up for the Cyprus DLS map viewer (eservices.dls.moi.gov.cy), GPS Visualizer and Garmin Connect (untested).
Another site: Tampermonkey Dashboard → the script → **Settings** → "User matches" → add e.g. `https://example.com/*`.
Google Maps and Google Earth are not supported.

## Use
1. Open the map and choose the layer you want (e.g. the 1963 aerial photo on DLS). The **Map Area Grabber** panel
   appears on the right (drag it by its blue title, "–" minimises it).
2. On opening, it offers to **reload previous work** (from its log), then asks **whether this map has a GPX file**.
   If yes, pick the file; it can set the area to the track plus a margin.
3. **Select area**: drag a box on the map. You can save it under a name (**Saved areas**: Use, Delete, Export, Import).
   A saved area is kept as real-world coordinates, so it can be used again on another layer or site.
4. Choose the **Layer / source** (↻ reads the layers again after you switch layers) and the **Detail**
   (default: full native detail). Type the **Map name**.
5. **Download area**. The first time it asks where to save; it then makes a subfolder named like the map.
   If that subfolder exists it asks: continue in the same folder, or create a new one. It never replaces a file:
   a clashing name gets " (2)". The browser asks again each visit whether the script may use that folder: click Allow.
6. **All dates…**: finds every different satellite photo of the area by date (Esri World Imagery Wayback, since 2014)
   plus this site's dated layers. Filter by year range, minimum months apart and maximum number, then tick or untick
   individual dates. Each date is downloaded at the most detail it has.
7. When the images are saved and there are 2 or more dates, it asks **whether to identify changes** and which pairs of
   dates to compare (or none).

## Files made (in <save folder>\<map name>\)
- Normal download: `<map name> - <YYYY-MM-DD_HH-MM-SS>.png`, `.md` (info) and `.zip` (every tile as received).
  Very large areas are saved as `... part r1c1.png`, `... part r1c2.png`…
- Dated versions (All dates): `<map name> as on <photo date> - <created>.png / .md / .zip`.
  Overview of a run: `<map name> all dates - <created>.md`.
- `... with track.png`: the same image with the GPX track drawn (if a GPX was given).
- `<map name> viewer - <created>.html`: **offline viewer**. Open it by double-clicking (it reads the images from the
  same folder, so keep them together). Drag to move, wheel to zoom, a base-date dropdown, a second date on top with an
  opacity slider, a scale bar, and, where changes were identified, red marks with a sensitivity slider and a list of
  changed areas you can click to zoom to.
- The `.md` info file: source, layer, area and corner coordinates, image size, metres per pixel, paper-map scale
  (on screen, at 300 dpi, and print sizes for 1:2,500, 1:5,000…), ground height (centre, lowest, highest, from
  Copernicus DEM via Open-Meteo), eye altitude, photo date, GPX details, file list.

## When something isn't as expected
The script checks each step (map found, expected layers present, pieces downloaded, not blank…). If something doesn't
match, it shows what went wrong with a ready report (Copy / Save as file) and asks **Try to continue** or **Stop**.

**Testing mode** (the **Test** button) walks you through a test of the site you are on. Every step is logged; problem
reports, the log and a test report are saved in `_Map Area Grabber tests` inside your save folder, and the script shows
where each file is. You can attach them to an [issue](https://github.com/savvasa/Map-Area-Grabber/issues).

## Rough timings (4 × 4 km, full detail)
- Esri photos: about 4–6 minutes per date. DLS 1963: about 5 minutes.
- Identifying changes: about 10–30 seconds per pair of dates.
- Each full image needs about 1 GB of memory while it is joined; keep other heavy tabs closed.

## Known limits
- Change marks also pick up differences of season, light and camera; use the sensitivity slider.
- Maps drawn from vector data (no image tiles) can't be downloaded; the script reports that no image layer was found.
- DLS 1963 photo: native detail about 0.264 m per pixel.

## About this repository
This repository only receives published versions of the script. It is generated automatically from the author's
development copy, so changes made here directly would be overwritten.
