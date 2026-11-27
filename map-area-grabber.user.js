// ==UserScript==
// @name         Map Area Grabber
// @namespace    https://github.com/savvasa/Map-Area-Grabber
// @version      0.7.1
// @description  AI-generated (written by Claude, Anthropic's AI). Drag a box on a web map and download that area at the map service's full native detail: lossless PNG, all tiles (ZIP) and an info .md. Saved areas, work log, GPX tracks, dated versions, offline viewer.
// @homepageURL  https://github.com/savvasa/Map-Area-Grabber
// @supportURL   https://github.com/savvasa/Map-Area-Grabber/issues
// @updateURL    https://raw.githubusercontent.com/savvasa/Map-Area-Grabber/main/map-area-grabber.user.js
// @downloadURL  https://raw.githubusercontent.com/savvasa/Map-Area-Grabber/main/map-area-grabber.user.js
// @match        https://eservices.dls.moi.gov.cy/*
// @match        https://www.gpsvisualizer.com/*
// @match        https://gpsvisualizer.com/*
// @match        https://connect.garmin.com/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      *
// @require      https://cdn.jsdelivr.net/npm/proj4@2.11.0/dist/proj4.js
// @require      https://cdn.jsdelivr.net/npm/fflate@0.8.2/umd/index.js
// ==/UserScript==

/* Editions: this one file is the full edition. Lines between "// #if full" and "// #endif" are left out of the
 * public edition, and lines starting "//: " between "// #if public" and "// #endif" are switched on in it
 * (see build.js).
 *
 * How it works (short):
 * 1. Finds the page's map (ArcGIS JS 3.x/4.x, Leaflet, or any map built from <img> tiles).
 * 2. Lists the image sources the map uses (ArcGIS MapServer/ImageServer, cached tiles, WMS, XYZ tiles).
 * 3. You drag a box. The box is stored as real-world coordinates (WGS84), so it can be reused on
 *    another layer or site.
 * 4. It asks the source itself for that area at native detail, joins the pieces, and saves
 *    "<map> - <created>.png" (or parts if huge), .md (info) and .zip (tiles). Dated versions:
 *    "<map> as on <photo date> - <created>.png/.md/.zip".
 */
(function () {
  'use strict';
  const W = unsafeWindow;
  const proj4 = window.proj4 || W.proj4;
  const fflate = window.fflate || W.fflate;

  // ------------------------------------------------------------------ settings
  const MAX_PART_SIDE = 16000;        // browser canvas side limit (safe)
  const MAX_PART_PIXELS = 200e6;      // browser canvas area limit (safe, ~268M hard)
  const CONCURRENCY = 6;
  const SCRIPT_VERSION = '0.7.1';

  // ------------------------------------------------------------------ storage
  const store = {
    get(k, d) { try { const v = GM_getValue(k); return v === undefined ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { GM_setValue(k, JSON.stringify(v)); },
  };
  const jobs = () => store.get('mag_jobs', []);
  const areas = () => store.get('mag_areas', []);
  function saveJob(j) { const a = jobs(); a.unshift(j); store.set('mag_jobs', a.slice(0, 200)); }
  function saveArea(a) { const all = areas().filter(x => x.name !== a.name); all.unshift(a); store.set('mag_areas', all); }

  // ------------------------------------------------------------------ helpers
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const fmt = (n, d = 0) => Number(n).toLocaleString('en-GB', { maximumFractionDigits: d, minimumFractionDigits: d });
  const today = () => new Date().toISOString().slice(0, 10);
  // local date-time to the second, e.g. 2026-11-27_11-25-30
  const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`; };
  // keeps the name as typed; only removes characters Windows doesn't allow in file names
  const winName = s => String(s).replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 100) || 'map';
  const safeName = s => String(s).replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'map';
  function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'style') e.style.cssText = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
    }
    for (const k of kids) e.append(k);
    return e;
  }
  function haversine(lon1, lat1, lon2, lat2) {
    const R = 6371008.8, r = Math.PI / 180;
    const a = Math.sin((lat2 - lat1) * r / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  function http(url, type = 'blob') {
    const t0 = Date.now(), lg = (m) => { if (T.on || !/^2/.test(m)) dbg('http', `${m} ${Date.now() - t0} ms ${String(url).slice(0, 300)}`); };
    return new Promise((res, rej) => GM_xmlhttpRequest({
      method: 'GET', url, responseType: type, timeout: 120000,
      onload: r => { lg(String(r.status)); (r.status >= 200 && r.status < 300) ? res(r) : rej(new Error('HTTP ' + r.status + ' ' + url)); },
      onerror: () => { lg('network error'); rej(new Error('Network error ' + url)); }, ontimeout: () => { lg('timeout'); rej(new Error('Timeout ' + url)); },
    }));
  }
  async function httpJson(url) { const r = await http(url, 'text'); return JSON.parse(r.responseText); }
  async function httpImage(url, tries = 4) {
    for (let i = 0; ; i++) {
      try {
        const r = await http(url, 'blob');
        const blob = r.response;
        const ct = (/content-type:\s*([^\r\n;]+)/i.exec(r.responseHeaders || '') || [])[1] || blob.type || '';
        if (!/^image\//i.test(ct)) { const t = await blob.text(); throw new Error('Not an image (' + ct + '): ' + t.slice(0, 200)); }
        return blob;
      } catch (e) { if (i >= tries - 1) throw e; await sleep(800 * (i + 1)); }
    }
  }
  async function pool(items, n, fn, onProgress) {
    let i = 0, done = 0; const out = new Array(items.length);
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); done++; onProgress && onProgress(done, items.length); }
    }));
    return out;
  }
  function download(blob, name) {
    const a = el('a', { href: URL.createObjectURL(blob), download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  // ------------------------------------------------------------------ saving to a folder you choose
  // Uses the browser's folder access (Chrome / Edge). Never overwrites: an existing name gets " (2)", " (3)"…
  const idb = (() => {
    const open = () => new Promise((res, rej) => { const r = indexedDB.open('map-area-grabber', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    return {
      async get(k) { const db = await open(); return new Promise(res => { const r = db.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); r.onerror = () => res(undefined); }); },
      async set(k, v) { const db = await open(); return new Promise(res => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = res; t.onerror = res; }); },
    };
  })();
  const canPickFolder = () => typeof W.showDirectoryPicker === 'function';
  async function exists(dir, name, kind) {
    try { if (kind === 'dir') await dir.getDirectoryHandle(name); else await dir.getFileHandle(name); return true; } catch (e) { return false; }
  }
  async function uniqueName(dir, name) {
    if (!(await exists(dir, name))) return name;
    const m = /^(.*?)(\.[^.]+)?$/.exec(name);
    for (let i = 2; ; i++) { const n = `${m[1]} (${i})${m[2] || ''}`; if (!(await exists(dir, n))) return n; }
  }
  // returns a writer {label, write(name, blob) -> savedName}
  async function folderWriter(root, sub) {
    const dir = await root.getDirectoryHandle(sub, { create: true });
    return {
      label: root.name + '\\' + sub,
      async write(name, blob) {
        const n = await uniqueName(dir, name);
        const fh = await dir.getFileHandle(n, { create: true });
        const w = await fh.createWritable({ keepExistingData: false }); await w.write(blob); await w.close();
        T.files.push(root.name + '\\' + sub + '\\' + n); dbg('file', `saved ${n} (${blob.size} bytes)`);
        return n;
      },
    };
  }
  const downloadsWriter = sub => ({ label: 'Downloads (folder access not available in this browser; files start with the map name)', async write(name, blob) { download(blob, sub + '__' + name); T.files.push('Downloads\\' + sub + '__' + name); dbg('file', 'downloaded ' + sub + '__' + name); return sub + '__' + name; } });
  async function getRoot(forceAsk) {
    if (!canPickFolder()) return null;
    let root = forceAsk ? null : await idb.get('root');
    if (root) {
      let perm = await root.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') perm = await root.requestPermission({ mode: 'readwrite' });
      if (perm === 'granted') return root;
    }
    root = await W.showDirectoryPicker({ id: 'map-area-grabber', mode: 'readwrite', startIn: 'pictures' });
    await idb.set('root', root);
    return root;
  }

  // ------------------------------------------------------------------ coordinates
  const crsCache = {};
  // Coordinate systems some services give only as text (WKT). Matched by name; wkid = what the server accepts.
  const KNOWN_WKT = [
    { test: /Cyprus|CGRS|LTM/i, code: 'EPSG:6312', wkid: 6312, def: '+proj=tmerc +lat_0=0 +lon_0=33 +k=0.99995 +x_0=200000 +y_0=-3500000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs' },
  ];
  // Native detail for services that don't state it (measured). Others are measured automatically.
  const KNOWN_RES = [{ test: /\/BASEMAPS\/Imagery_Orthophoto_1963\/MapServer/i, res: 0.264 }];
  function wkidCode(sr) {
    if (!sr) return 'EPSG:3857';
    const id = sr.latestWkid || sr.wkid;
    if (id === 102100 || id === 102113 || id === 900913 || id === 3857) return 'EPSG:3857';
    if (id === 4326) return 'EPSG:4326';
    return id ? 'EPSG:' + id : null;
  }
  async function ensureCRS(sr) {
    // sr: ArcGIS spatialReference object, or 'EPSG:xxxx' string
    let code = typeof sr === 'string' ? sr : wkidCode(sr);
    if (!code && sr && sr.wkt) { const k = KNOWN_WKT.find(k => k.test.test(sr.wkt)); if (k) { if (!proj4.defs(k.code)) proj4.defs(k.code, k.def); return k.code; } }
    if (!code && sr && sr.wkt) { code = 'WKT:' + sr.wkt.length + ':' + sr.wkt.slice(0, 40); if (!proj4.defs(code)) proj4.defs(code, sr.wkt); return code; }
    if (proj4.defs(code)) return code;
    if (crsCache[code]) return crsCache[code];
    const num = code.split(':')[1];
    crsCache[code] = (async () => {
      if (sr && sr.wkt) { proj4.defs(code, sr.wkt); return code; }
      for (const u of [`https://epsg.io/${num}.proj4`, `https://spatialreference.org/ref/epsg/${num}/proj4.txt`]) {
        try { const t = (await http(u, 'text')).responseText.trim(); if (t.startsWith('+proj')) { proj4.defs(code, t); return code; } } catch (e) { /* next */ }
      }
      throw new Error('Unknown coordinate system ' + code);
    })();
    return crsCache[code];
  }
  const toLonLat = (crs, x, y) => crs === 'EPSG:4326' ? [x, y] : proj4(crs, 'EPSG:4326', [x, y]);
  const fromLonLat = (crs, lon, lat) => crs === 'EPSG:4326' ? [lon, lat] : proj4('EPSG:4326', crs, [lon, lat]);
  // bbox of a lon/lat quad (4 corners) in another CRS, densified edges for accuracy
  function quadToBBox(crs, corners) {
    let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
    for (let i = 0; i < 4; i++) {
      const a = corners[i], b = corners[(i + 1) % 4];
      for (let t = 0; t <= 1; t += 0.1) {
        const [x, y] = fromLonLat(crs, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
        xmin = Math.min(xmin, x); ymin = Math.min(ymin, y); xmax = Math.max(xmax, x); ymax = Math.max(ymax, y);
      }
    }
    return { xmin, ymin, xmax, ymax };
  }

  // ------------------------------------------------------------------ map adapters
  // Each adapter returns a "view": { kind, container, crs, screenToMap(px,py), mapToScreen(x,y), sources() }
  const hooked = { leaflet: [], maplibre: [] };
  function hookGlobal(name, onSet) {
    try {
      let val = W[name];
      if (val) { onSet(val); return; }
      Object.defineProperty(W, name, { configurable: true, enumerable: true, get() { return val; }, set(v) { val = v; try { onSet(v); } catch (e) { console.warn('[MapGrab]', e); } } });
    } catch (e) { /* not hookable */ }
  }
  hookGlobal('L', L => { if (L && L.Map && L.Map.addInitHook && !L.__magHooked) { L.__magHooked = true; L.Map.addInitHook(function () { hooked.leaflet.push(this); }); } });
  for (const g of ['maplibregl', 'mapboxgl']) hookGlobal(g, lib => {
    if (!lib || !lib.Map || lib.__magHooked) return; lib.__magHooked = true;
    const Orig = lib.Map;
    lib.Map = class extends Orig { constructor(...a) { super(...a); hooked.maplibre.push(this); } };
  });

  function linearView(kind, container, crs, getExtent, getSize, sourcesFn, extra = {}) {
    return Object.assign({
      kind, container, crs,
      screenToMap(px, py) { const e = getExtent(), s = getSize(); return [e.xmin + px / s.w * (e.xmax - e.xmin), e.ymax - py / s.h * (e.ymax - e.ymin)]; },
      mapToScreen(x, y) { const e = getExtent(), s = getSize(); return [(x - e.xmin) / (e.xmax - e.xmin) * s.w, (e.ymax - y) / (e.ymax - e.ymin) * s.h]; },
      sources: sourcesFn,
    }, extra);
  }

  async function arcgisSourceFromUrl(url, name, opts = {}) {
    url = url.replace(/\/+$/, '').replace(/\?.*$/, '');
    const info = await httpJson(url + '?f=json');
    const sr = info.spatialReference || (info.extent && info.extent.spatialReference) || (info.tileInfo && info.tileInfo.spatialReference);
    const crs = await ensureCRS(sr);
    const isImage = /\/ImageServer$/i.test(url);
    const kw = sr && sr.wkt && !(sr.latestWkid || sr.wkid) ? KNOWN_WKT.find(k => k.test.test(sr.wkt)) : null;
    const srParam = sr && (sr.latestWkid || sr.wkid) ? (sr.latestWkid || sr.wkid) : kw ? kw.wkid : encodeURIComponent(JSON.stringify({ wkt: sr && sr.wkt }));
    const base = { url, info, crs, wkid: srParam, name: name || url.split('/').slice(-2, -1)[0].replace(/_/g, ' ') || info.mapName };
    const out = [];
    if (isImage) {
      out.push(Object.assign({}, base, { id: url + '#image', type: 'arcgis-image', nativeRes: info.pixelSizeX, maxW: info.maxImageWidth || 4000, maxH: info.maxImageHeight || 4000, label: base.name + ' (image service, native ' + fmt(info.pixelSizeX, 3) + ' per px)' }));
    } else {
      const ti = info.tileInfo;
      if (info.singleFusedMapCache && ti && ti.lods && ti.lods.length) {
        const lods = ti.lods.slice().sort((a, b) => a.resolution - b.resolution);
        out.push(Object.assign({}, base, { id: url + '#tiles', type: 'arcgis-tiles', tileInfo: ti, lods, nativeRes: lods[0].resolution, label: base.name + ' (cached tiles, level ' + lods[0].level + ', ' + fmt(lods[0].resolution, 3) + ' per px)' }));
      }
      if (/Map/i.test(info.capabilities || 'Map') && (!info.singleFusedMapCache || info.supportsDynamicLayers !== undefined || info.maxImageWidth)) {
        let nat = opts.nativeRes; const known = KNOWN_RES.find(k => k.test.test(url)); if (!nat && known) nat = known.res;
        if (!nat && ti && ti.lods && ti.lods.length) nat = Math.min(...ti.lods.map(l => l.resolution));
        if (!nat && info.maxScale) nat = info.maxScale * 0.0254 / 96;
        out.push(Object.assign({}, base, { id: url + '#export', type: 'arcgis-export', nativeRes: nat || 0.5, guessedRes: !nat, maxW: Math.min(info.maxImageWidth || 2048, 2048), maxH: Math.min(info.maxImageHeight || 2048, 2048), visibleLayers: opts.visibleLayers, label: base.name + ' (drawn on request' + (nat ? ', ' + fmt(nat, 3) + ' m per px' : ', detail measured when you download') + ')' }));
      }
    }
    return out;
  }

  async function arcgis4View() {
    if (!W.require || !W.require.on) return null;
    const View = await new Promise(r => { try { W.require(['esri/views/View'], r, () => r(null)); } catch (e) { r(null); } setTimeout(() => r(null), 3000); });
    const views = View && View.views && View.views.toArray ? View.views.toArray() : [];
    const view = views.find(v => v.type === '2d' && v.ready) || views[0];
    if (!view || !view.extent) return null;
    const crs = await ensureCRS(view.spatialReference.toJSON ? view.spatialReference.toJSON() : view.spatialReference);
    return linearView('ArcGIS JS 4.x', view.container, crs,
      () => view.extent, () => ({ w: view.width, h: view.height }),
      async () => {
        const out = [];
        for (const l of view.map.allLayers.toArray()) {
          try {
            if (['tile', 'map-image', 'imagery', 'imagery-tile'].includes(l.type) && l.url) out.push(...await arcgisSourceFromUrl(l.url, l.title, { visibleLayers: l.sublayers && l.sublayers.filter(s => s.visible).map(s => s.id).toArray() }));
            else if (l.type === 'web-tile' && l.urlTemplate) out.push(xyzSource(l.urlTemplate.replace('{level}', '{z}').replace('{col}', '{x}').replace('{row}', '{y}'), l.title, { subdomains: l.subDomains }));
            else if (l.type === 'wms' && l.url) out.push(await wmsSource(l.url, l.title, l.sublayers.filter(s => s.visible).map(s => s.name).toArray().join(',')));
            else if (l.type === 'vector-tile') { /* not an image source */ }
          } catch (e) { console.warn('[MapGrab] layer', l.title, e); }
        }
        return out;
      }, { goTo: bb => view.goTo({ target: { type: 'extent', ...bb, spatialReference: view.spatialReference } }) });
  }

  function findArcgis3Map() {
    const seen = new Set();
    const isMap = o => o && typeof o === 'object' && o.declaredClass === 'esri.Map';
    const roots = [W, W.app, W.viewer, W.mapViewer].filter(Boolean);
    for (const root of roots) {
      let keys; try { keys = Object.keys(root); } catch (e) { continue; }
      for (const k of keys) {
        let v; try { v = root[k]; } catch (e) { continue; }
        if (isMap(v)) return v;
        if (v && typeof v === 'object' && !seen.has(v) && !(v instanceof Node)) {
          seen.add(v);
          let k2; try { k2 = Object.keys(v).slice(0, 300); } catch (e) { continue; }
          for (const kk of k2) { let vv; try { vv = v[kk]; } catch (e) { continue; } if (isMap(vv)) return vv; }
        }
      }
    }
    try { const inj = W.angular && W.angular.element(document.body).injector(); if (inj && inj.has('mapService')) { const m = inj.get('mapService').getMap(); if (isMap(m)) return m; } } catch (e) { }
    try { const reg = W.dijit && W.dijit.registry; if (reg) for (const w of reg.toArray()) if (isMap(w.map)) return w.map; } catch (e) { }
    return null;
  }
  async function arcgis3View() {
    const map = findArcgis3Map(); if (!map || !map.extent) return null;
    const crs = await ensureCRS(map.spatialReference.toJson ? map.spatialReference.toJson() : map.spatialReference);
    return linearView('ArcGIS JS 3.x', map.container || map.root, crs,
      () => map.extent, () => ({ w: map.width, h: map.height }),
      async () => {
        const out = [];
        for (const id of map.layerIds || []) {
          const l = map.getLayer(id); if (!l) continue;
          try {
            const dc = l.declaredClass || '';
            if (/WebTiledLayer/.test(dc) && (l.urlTemplate || l.template)) out.push(xyzSource((l.urlTemplate || l.template).replace('{level}', '{z}').replace('{col}', '{x}').replace('{row}', '{y}').replace('{subDomain}', '{s}'), id, { subdomains: l.subDomains }));
            else if (/WMSLayer/.test(dc) && l.url) out.push(await wmsSource(l.url, id, (l.visibleLayers || []).join(',')));
            else if (l.url && /ArcGIS|Image/.test(dc)) out.push(...await arcgisSourceFromUrl(l.url, (l.arcgisProps && l.arcgisProps.title) || l._title || l.title || null, { visibleLayers: l.visibleLayers }));
          } catch (e) { console.warn('[MapGrab] layer', id, e); }
        }
        return out;
      }, { goTo: bb => W.require(['esri/geometry/Extent'], Ext => map.setExtent(new Ext({ ...bb, spatialReference: map.spatialReference }))) });
  }

  function leafletView() {
    if (W.L && W.L.Map) for (const g of ['gmap', 'map']) if (W[g] instanceof W.L.Map && !hooked.leaflet.includes(W[g])) hooked.leaflet.push(W[g]);
    const map = hooked.leaflet.find(m => m._loaded && m.getContainer && document.contains(m.getContainer()));
    if (!map) return null;
    const L = W.L;
    return {
      kind: 'Leaflet', container: map.getContainer(), crs: 'EPSG:4326',
      screenToMap(px, py) { const ll = map.containerPointToLatLng([px, py]); return [ll.lng, ll.lat]; },
      mapToScreen(x, y) { const p = map.latLngToContainerPoint([y, x]); return [p.x, p.y]; },
      goTo: bb => map.fitBounds([[bb.ymin, bb.xmin], [bb.ymax, bb.xmax]]),
      async sources() {
        const out = [];
        map.eachLayer(l => {
          try {
            if (L.TileLayer.WMS && l instanceof L.TileLayer.WMS) out.push({ deferred: wmsSource(l._url, l.options.attribution ? stripTags(l.options.attribution) : 'WMS', l.wmsParams.layers, l.wmsParams) });
            else if (l instanceof L.TileLayer && l._url) {
              const o = l.options;
              const tpl = l._url.replace(/\{(\w+)\}/g, (m, k) => (['s', 'x', 'y', 'z', 'r', '-y'].includes(k) ? m : (o[k] !== undefined ? o[k] : m)));
              out.push(xyzSource(tpl, (o.attribution ? stripTags(o.attribution) : tpl.split('/')[2]), { subdomains: o.subdomains, maxZoom: o.maxNativeZoom || o.maxZoom, tileSize: o.tileSize, zoomOffset: o.zoomOffset, tms: o.tms }));
            }
          } catch (e) { console.warn('[MapGrab]', e); }
        });
        return Promise.all(out.map(s => s.deferred || s));
      },
    };
  }
  const stripTags = s => String(s).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);

  function maplibreView() {
    const map = hooked.maplibre.find(m => m.loaded && m.getContainer && document.contains(m.getContainer()));
    if (!map) return null;
    return {
      kind: 'MapLibre/Mapbox GL', container: map.getContainer(), crs: 'EPSG:4326',
      screenToMap(px, py) { const ll = map.unproject([px, py]); return [ll.lng, ll.lat]; },
      mapToScreen(x, y) { const p = map.project([x, y]); return [p.x, p.y]; },
      goTo: bb => map.fitBounds([[bb.xmin, bb.ymin], [bb.xmax, bb.ymax]]),
      async sources() {
        const out = []; const st = map.getStyle();
        for (const [id, s] of Object.entries(st.sources || {})) {
          if (s.type === 'raster' && s.tiles && s.tiles.length) out.push(xyzSource(s.tiles[0], id, { maxZoom: s.maxzoom, tileSize: s.tileSize, tms: s.scheme === 'tms' }));
        }
        return out;
      },
    };
  }

  // Universal fallback: any map made of <img> tiles in Web Mercator z/x/y (Leaflet bundles, OpenLayers 2, etc.)
  function domTilesView() {
    const imgs = [...document.images].filter(i => i.complete && i.naturalWidth >= 128 && i.naturalWidth === i.naturalHeight && /\d+\D+\d+\D+\d+/.test(i.src));
    const groups = {};
    for (const img of imgs) {
      const nums = [...img.src.matchAll(/(?<=[\/=_-])(\d{1,7})(?=[\/&._?-]|$)/g)];
      if (nums.length < 3) continue;
      const last3 = nums.slice(-3);
      const key = img.src.slice(0, last3[0].index) + '#' + last3.map(m => m.index - last3[0].index).join(',');
      (groups[key] = groups[key] || []).push({ img, nums: last3.map(m => +m[1]), idx: last3.map(m => m.index), rect: img.getBoundingClientRect() });
    }
    const best = Object.values(groups).filter(g => g.length >= 4).sort((a, b) => b.length - a.length)[0];
    if (!best) return null;
    // which position is z (constant), x (grows with left), y (grows with top)?
    const pos = [0, 1, 2];
    const zPos = pos.find(p => best.every(t => t.nums[p] === best[0].nums[p]));
    if (zPos === undefined) return null;
    const corr = p => { let s = 0, sy = 0; for (const t of best) { s += (t.nums[p] - best[0].nums[p]) * (t.rect.left - best[0].rect.left); sy += (t.nums[p] - best[0].nums[p]) * (t.rect.top - best[0].rect.top); } return [s, sy]; };
    const others = pos.filter(p => p !== zPos);
    const [a, b] = others; const ca = corr(a), cb = corr(b);
    const xPos = Math.abs(ca[0]) >= Math.abs(cb[0]) ? a : b, yPos = xPos === a ? b : a;
    const t0 = best[0], z = t0.nums[zPos], size = t0.rect.width;
    const ySign = corr(yPos)[1] >= 0 ? 1 : -1; // -1 = TMS (y grows upward)
    const src0 = t0.img.src;
    const tpl = (() => {
      let s = src0; const reps = { [zPos]: '{z}', [xPos]: '{x}', [yPos]: ySign > 0 ? '{y}' : '{-y}' };
      for (const p of [2, 1, 0]) { const i = t0.idx[p]; s = s.slice(0, i) + reps[p] + s.slice(i + String(t0.nums[p]).length); }
      return s;
    })();
    const container = t0.img.closest('.leaflet-container, .ol-viewport, .olMap, [class*="map" i]') || t0.img.parentElement;
    const n = 2 ** z;
    // screen px -> fractional tile coords using tile t0 as anchor; then to lon/lat (Web Mercator)
    const crect = () => container.getBoundingClientRect();
    const anchor = () => { const r = t0.img.getBoundingClientRect(); return { left: r.left, top: r.top, w: r.width }; };
    const tile2ll = (tx, ty) => [tx / n * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * ty / n))) * 180 / Math.PI];
    const ll2tile = (lon, lat) => [(lon + 180) / 360 * n, (1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * n];
    const tyOf = t => ySign > 0 ? t.nums[yPos] : (n - 1 - t.nums[yPos]);
    return {
      kind: 'Image tiles (generic)', container, crs: 'EPSG:4326',
      screenToMap(px, py) { const c = crect(), an = anchor(); const tx = t0.nums[xPos] + (c.left + px - an.left) / an.w, ty = tyOf(t0) + (c.top + py - an.top) / an.w; return tile2ll(tx, ty); },
      mapToScreen(lon, lat) { const c = crect(), an = anchor(); const [tx, ty] = ll2tile(lon, lat); return [an.left + (tx - t0.nums[xPos]) * an.w - c.left, an.top + (ty - tyOf(t0)) * an.w - c.top]; },
      async sources() { return [xyzSource(tpl.replace('{-y}', '{y}'), new URL(src0).hostname + ' tiles', { tms: ySign < 0, probeFrom: z, tileSize: t0.img.naturalWidth })]; },
      note: size !== t0.img.naturalWidth ? 'Tiles are shown scaled; native detail is probed.' : '',
    };
  }


  async function detectView() {
    const adapters = [arcgis4View, arcgis3View, leafletView, maplibreView, domTilesView];
    for (const fn of adapters) {
      try { const v = await fn(); if (v && v.container) return v; } catch (e) { console.warn('[MapGrab] adapter', fn.name, e); }
    }
    return null;
  }

  // ------------------------------------------------------------------ sources
  function xyzSource(template, name, o = {}) {
    return {
      id: 'xyz:' + template, type: 'xyz', name: name || template.split('/')[2], url: template, crs: 'EPSG:3857',
      subdomains: typeof o.subdomains === 'string' ? o.subdomains.split('') : (o.subdomains || ['a', 'b', 'c']),
      maxZoom: o.maxZoom, tileSize: o.tileSize || 256, zoomOffset: o.zoomOffset || 0, tms: !!o.tms, probeFrom: o.probeFrom,
      label: (name || template.split('/')[2]) + ' (map tiles)',
    };
  }
  async function wmsSource(url, name, layers, params = {}) {
    return { id: 'wms:' + url + layers, type: 'wms', name: name || 'WMS ' + layers, url: url.replace(/\?.*$/, ''), layers, crs: 'EPSG:3857', version: params.version || '1.1.1', styles: params.styles || '', nativeRes: null, label: (name || 'WMS') + ' (WMS: ' + layers + ')' };
  }
  const xyzUrl = (s, z, x, y) => {
    const yy = s.tms ? (2 ** z - 1 - y) : y;
    return s.url.replace('{z}', z + s.zoomOffset).replace('{x}', x).replace('{y}', yy).replace('{-y}', 2 ** z - 1 - y)
      .replace('{s}', s.subdomains[Math.abs(x + y) % s.subdomains.length] || '').replace('{r}', '');
  };
  // An image is "blank" when it is (nearly) one colour.
  async function isBlank(blob) {
    const bmp = await createImageBitmap(blob); const c = document.createElement('canvas'); c.width = 64; c.height = 64;
    const x = c.getContext('2d'); x.drawImage(bmp, 0, 0, 64, 64); const d = x.getImageData(0, 0, 64, 64).data;
    let s = 0, s2 = 0, n = 0; for (let i = 0; i < d.length; i += 4) { const v = (d[i] + d[i + 1] + d[i + 2]) / 3; s += v; s2 += v * v; n++; }
    return Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2)) < 1.5;
  }
  // Finds the finest detail a draw-on-request service really has: finer requests come back blank.
  async function probeExportRes(src, ctrLonLat) {
    if (src.probedRes) return src.probedRes;
    const [cx, cy] = fromLonLat(src.crs, ctrLonLat[0], ctrLonLat[1]);
    const ok = async res => {
      const h = 256 * res / 2, b = [cx - h, cy - h, cx + h, cy + h].map(v => v.toFixed(3)).join(',');
      const u = src.type === 'arcgis-image' ? `${src.url}/exportImage?bbox=${b}&bboxSR=${src.wkid}&imageSR=${src.wkid}&size=256,256&format=png&f=image` : `${src.url}/export?bbox=${b}&bboxSR=${src.wkid}&imageSR=${src.wkid}&size=256,256&dpi=96&format=png32&transparent=false&f=image`;
      try { return !(await isBlank(await httpImage(u, 2))); } catch (e) { return false; }
    };
    const cands = [0.05, 0.075, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10];
    let lo = -1; for (let i = 0; i < cands.length; i++) if (await ok(cands[i])) { lo = i; break; }
    if (lo < 0) return null;
    // refine between the last blank and the first good value
    let good = cands[lo], bad = lo > 0 ? cands[lo - 1] : null;
    for (let k = 0; bad && k < 5; k++) { const mid = (good + bad) / 2; if (await ok(mid)) good = mid; else bad = mid; }
    src.probedRes = Math.ceil(good * 1000) / 1000;
    return src.probedRes;
  }
  async function xyzNativeZoom(s, lon, lat) {
    if (s.nativeZoom) return s.nativeZoom;
    const tileAt = k => { const n = 2 ** k; return [Math.floor((lon + 180) / 360 * n), Math.floor((1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * n)]; };
    const same = (a, b) => a && b && a.size === b.size;
    // a "no data" placeholder looks the same on neighbouring tiles; step down until real data
    const real = async k => { const [x0, y0] = tileAt(k); for (const [x, y] of [[x0, y0], [x0 + 2, y0 + 1], [x0 - 3, y0 - 2]]) if (await realAt(k, x, y)) return true; return false; };
    const realAt = async (k, x, y) => { try { const a = await httpImage(xyzUrl(s, k, x, y), 1), b = await httpImage(xyzUrl(s, k, x + 1, y), 1); if (same(a, b)) { const A = new Uint8Array(await a.arrayBuffer()), B = new Uint8Array(await b.arrayBuffer()); if (A.every((v, i) => v === B[i])) return false; } return !(await isBlank(a)); } catch (e) { return false; } };
    if (s.maxZoom && !s.probeFrom) { for (let k = s.maxZoom; k > Math.max(0, s.maxZoom - 6); k--) if (await real(k)) return (s.nativeZoom = k); return (s.nativeZoom = s.maxZoom); }
    // probe deeper levels until tiles stop existing or stop changing
    let z = s.probeFrom || s.maxZoom || 15, lastSize = 0;
    for (let k = z + 1; k <= 22; k++) {
      const n = 2 ** k, x = Math.floor((lon + 180) / 360 * n), y = Math.floor((1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * n);
      try { const b = await httpImage(xyzUrl(s, k, x, y), 1); if (b.size < 200 || b.size === lastSize) break; lastSize = b.size; z = k; } catch (e) { break; }
    }
    return z;
  }

  // Build a download plan: output grid size + list of requests placed on it.
  async function makePlan(src, sel, resFactor = 1, customRes) {
    const corners = sel.corners; // lon/lat quad
    const ctr = sel.center;
    if (src.type === 'xyz') {
      const zNat = await xyzNativeZoom(src, ctr[0], ctr[1]);
      const z = Math.max(0, zNat - Math.round(Math.log2(resFactor)));
      const n = 2 ** z, R = 6378137, world = 2 * Math.PI * R, res = world / (n * src.tileSize);
      const bb = quadToBBox('EPSG:3857', corners);
      const px0 = (bb.xmin + world / 2) / res, px1 = (bb.xmax + world / 2) / res, py0 = (world / 2 - bb.ymax) / res, py1 = (world / 2 - bb.ymin) / res;
      const X0 = Math.floor(px0), Y0 = Math.floor(py0), Wd = Math.round(px1 - px0), Ht = Math.round(py1 - py0);
      const T = src.tileSize, reqs = [];
      for (let ty = Math.floor(Y0 / T); ty <= Math.floor((Y0 + Ht - 1) / T); ty++)
        for (let tx = Math.floor(X0 / T); tx <= Math.floor((X0 + Wd - 1) / T); tx++)
          reqs.push({ url: xyzUrl(src, z, ((tx % n) + n) % n, ty), x: tx * T - X0, y: ty * T - Y0, w: T, h: T, name: `${z}_${tx}_${ty}` });
      return { W: Wd, H: Ht, reqs, crs: 'EPSG:3857', bbox: { xmin: X0 * res - world / 2, xmax: (X0 + Wd) * res - world / 2, ymax: world / 2 - Y0 * res, ymin: world / 2 - (Y0 + Ht) * res }, res, level: 'zoom ' + z + (z === zNat ? ' (deepest available)' : ''), native: z === zNat };
    }
    if (src.type === 'arcgis-tiles') {
      const lod = src.lods[Math.min(src.lods.length - 1, Math.round(Math.log2(resFactor)))];
      const ti = src.tileInfo, res = lod.resolution, T = ti.cols, TR = ti.rows, ox = ti.origin.x, oy = ti.origin.y;
      const bb = quadToBBox(src.crs, corners);
      const px0 = (bb.xmin - ox) / res, px1 = (bb.xmax - ox) / res, py0 = (oy - bb.ymax) / res, py1 = (oy - bb.ymin) / res;
      const X0 = Math.floor(px0), Y0 = Math.floor(py0), Wd = Math.round(px1 - px0), Ht = Math.round(py1 - py0), reqs = [];
      for (let r = Math.floor(Y0 / TR); r <= Math.floor((Y0 + Ht - 1) / TR); r++)
        for (let c = Math.floor(X0 / T); c <= Math.floor((X0 + Wd - 1) / T); c++)
          reqs.push({ url: `${src.url}/tile/${lod.level}/${r}/${c}`, x: c * T - X0, y: r * TR - Y0, w: T, h: TR, name: `${lod.level}_${r}_${c}` });
      return { W: Wd, H: Ht, reqs, crs: src.crs, bbox: { xmin: ox + X0 * res, xmax: ox + (X0 + Wd) * res, ymax: oy - Y0 * res, ymin: oy - (Y0 + Ht) * res }, res, level: 'cache level ' + lod.level, native: lod === src.lods[0] };
    }
    // export-type sources (ArcGIS export / exportImage, WMS): request chunks of max size
    if (src.guessedRes && !customRes) { ui.msg.textContent = 'Measuring the finest detail this layer has…'; const pr = await probeExportRes(src, ctr); if (pr) { src.nativeRes = pr; src.guessedRes = false; src.measured = true; } else await problem('Could not measure the finest detail of this layer (every test image came back blank or failed). If you continue it uses 0.5 m per pixel.', { layerUrl: src.url }); ui.msg.textContent = ''; }
    const res = customRes || (src.nativeRes || 0.5) * resFactor;
    const bb = quadToBBox(src.crs, corners);
    const Wd = Math.ceil((bb.xmax - bb.xmin) / res), Ht = Math.ceil((bb.ymax - bb.ymin) / res);
    const CW = src.maxW || 2048, CH = src.maxH || 2048, reqs = [];
    for (let y = 0; y < Ht; y += CH) for (let x = 0; x < Wd; x += CW) {
      const w = Math.min(CW, Wd - x), h = Math.min(CH, Ht - y);
      const b = { xmin: bb.xmin + x * res, xmax: bb.xmin + (x + w) * res, ymax: bb.ymax - y * res, ymin: bb.ymax - (y + h) * res };
      const bstr = [b.xmin, b.ymin, b.xmax, b.ymax].map(v => v.toFixed(3)).join(',');
      let url;
      if (src.type === 'arcgis-image') url = `${src.url}/exportImage?bbox=${bstr}&bboxSR=${src.wkid}&imageSR=${src.wkid}&size=${w},${h}&format=png&pixelType=U8&noDataInterpretation=esriNoDataMatchAny&interpolation=RSP_NearestNeighbor&f=image`;
      else if (src.type === 'arcgis-export') url = `${src.url}/export?bbox=${bstr}&bboxSR=${src.wkid}&imageSR=${src.wkid}&size=${w},${h}&dpi=96&format=png32&transparent=false${src.visibleLayers && src.visibleLayers.length ? '&layers=show:' + src.visibleLayers.join(',') : ''}&f=image`;
      else url = `${src.url}?SERVICE=WMS&REQUEST=GetMap&VERSION=${src.version}&LAYERS=${encodeURIComponent(src.layers)}&STYLES=${src.styles}&${src.version === '1.3.0' ? 'CRS' : 'SRS'}=EPSG:3857&BBOX=${bstr}&WIDTH=${w}&HEIGHT=${h}&FORMAT=image/png&TRANSPARENT=FALSE`;
      reqs.push({ url, x, y, w, h, name: `chunk_r${y / CH}_c${x / CW}` });
    }
    return { W: Wd, H: Ht, reqs, crs: src.crs, bbox: { xmin: bb.xmin, ymax: bb.ymax, xmax: bb.xmin + Wd * res, ymin: bb.ymax - Ht * res }, res, level: (resFactor === 1 && !customRes ? 'native ' : '') + fmt(res, 3) + (src.crs === 'EPSG:4326' ? ' degrees' : ' m') + ' per px' + (src.guessedRes ? ' (could not measure the native detail)' : src.measured ? ' (measured)' : ''), native: resFactor === 1 && !src.guessedRes };
  }

  // ------------------------------------------------------------------ info file
  async function elevations(corners) {
    // Copernicus DEM GLO-90 via Open-Meteo (free, worldwide). 5x5 grid + centre.
    const pts = [];
    for (let i = 0; i <= 4; i++) for (let j = 0; j <= 4; j++) {
      const u = i / 4, v = j / 4; const [a, b, c, d] = corners; // tl,tr,br,bl
      pts.push([a[0] * (1 - u) * (1 - v) + b[0] * u * (1 - v) + c[0] * u * v + d[0] * (1 - u) * v, a[1] * (1 - u) * (1 - v) + b[1] * u * (1 - v) + c[1] * u * v + d[1] * (1 - u) * v]);
    }
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${pts.map(p => p[1].toFixed(6)).join(',')}&longitude=${pts.map(p => p[0].toFixed(6)).join(',')}`;
    try { const j = await httpJson(url); const e = j.elevation; return { centre: e[12], min: Math.min(...e), max: Math.max(...e), source: 'Copernicus DEM GLO-90 (about 90 m grid) via Open-Meteo, sampled at 25 points' }; } catch (e) { return null; }
  }
  async function siteElevation(view, ctr) { return view.siteElevation ? view.siteElevation(ctr) : null; }

  function infoMarkdown(job, plan, src, elev, parts, gpx) {
    const c = job.corners, ctr = job.center;
    const wM = haversine(c[0][0], c[0][1], c[1][0], c[1][1]), hM = haversine(c[0][0], c[0][1], c[3][0], c[3][1]);
    const gres = wM / plan.W; // ground metres per pixel
    const screenScale = gres / (0.0254 / 96), printScale = gres / (0.0254 / 300);
    const eye = (Math.max(wM, hM * 16 / 9) / 2) / Math.tan(30 * Math.PI / 180);
    const printSize = s => `${fmt(wM / s * 100, 1)} × ${fmt(hM / s * 100, 1)} cm`;
    const dpiFor = s => plan.W / (wM / s * 100 / 2.54);
    const L = [];
    L.push(`# ${job.name}`, '');
    L.push(`Downloaded ${job.date} with Map Area Grabber ${SCRIPT_VERSION}.`, '');
    L.push('## Source', `- Site: ${job.site}`, `- Page: ${job.page}`, `- Layer: ${src.name}`, `- Service: ${src.url}`, `- Service type: ${src.type}`, `- Map library on the page: ${job.viewKind}`, '');
    L.push('## Area', `- Size on the ground: ${fmt(wM)} m × ${fmt(hM)} m (${fmt(wM * hM / 1e6, 3)} km²)`,
      `- Centre (WGS84): ${ctr[1].toFixed(6)}, ${ctr[0].toFixed(6)}`,
      `- Corners (WGS84 lat, lon): top-left ${c[0][1].toFixed(6)}, ${c[0][0].toFixed(6)} · top-right ${c[1][1].toFixed(6)}, ${c[1][0].toFixed(6)} · bottom-right ${c[2][1].toFixed(6)}, ${c[2][0].toFixed(6)} · bottom-left ${c[3][1].toFixed(6)}, ${c[3][0].toFixed(6)}`,
      `- Image extent in ${plan.crs}: xmin ${fmt(plan.bbox.xmin, 3)}, ymin ${fmt(plan.bbox.ymin, 3)}, xmax ${fmt(plan.bbox.xmax, 3)}, ymax ${fmt(plan.bbox.ymax, 3)}`,
      `- Saved area name: ${job.areaName || '(not saved)'}`, '');
    L.push('## Detail', `- Image size: ${fmt(plan.W)} × ${fmt(plan.H)} px (${fmt(plan.W * plan.H / 1e6, 1)} megapixels)`,
      `- Ground resolution: ${fmt(gres, 3)} m per pixel`, `- Level used: ${plan.level}${plan.native ? ' — the most detail this source offers' : ''}`, '');
    L.push('## Scale (like a paper map)', 'A digital image has no fixed scale; it depends on display or print size.',
      `- On screen at 100% (96 dpi): about 1:${fmt(Math.round(screenScale / 10) * 10)}`,
      `- Printed at 300 dpi (photo quality): about 1:${fmt(Math.round(printScale / 10) * 10)}, print size ${printSize(printScale)}`,
      ...[1000, 2500, 5000, 10000, 25000].filter(s => dpiFor(s) >= 72 && dpiFor(s) <= 1200).map(s => `- For exactly 1:${fmt(s)}: print at ${printSize(s)} (${fmt(dpiFor(s))} dpi)`), '');
    L.push('## Height', elev && elev.site ? `- Ground elevation (site's own service): centre ${fmt(elev.site.centre, 1)} m` : '- Ground elevation from the site itself: not available',
      elev && elev.dem ? `- Ground elevation above sea level: centre ${fmt(elev.dem.centre)} m, lowest ${fmt(elev.dem.min)} m, highest ${fmt(elev.dem.max)} m (${elev.dem.source}; approximate)` : '- Ground elevation from a world elevation model: not available',
      `- Eye altitude (camera height that shows this whole area on a 16:9 screen, 60° field of view, as in 3D globe viewers): about ${fmt(eye)} m above the ground`, '');
    if (gpx) L.push('## GPX track', `- File: ${gpx.fileName}`, `- Points: ${fmt(gpx.points.length)}${gpx.name ? ', name: ' + gpx.name : ''}`, `- Track copy drawn on: ${parts.trackFiles.length ? parts.trackFiles.join(', ') : 'not drawn'}`, '');
    L.push('## Files', `- Folder: ${parts.folder || ''}`, ...parts.files.map(f => `- ${f}`), `- Tiles: ${parts.zip} (${plan.reqs.length} pieces as received from the service; names give level/row/column or chunk position)`, '');
    if (parts.layout) L.push('## How the parts fit', parts.layout, '');
    return L.join('\n');
  }

  // ------------------------------------------------------------------ GPX
  function parseGpx(text, fileName) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const pts = [...doc.querySelectorAll('trkpt, rtept')].map(p => [+p.getAttribute('lon'), +p.getAttribute('lat')]).filter(p => isFinite(p[0]) && isFinite(p[1]));
    const wpts = [...doc.querySelectorAll('wpt')].map(p => ({ lon: +p.getAttribute('lon'), lat: +p.getAttribute('lat'), name: (p.querySelector('name') || {}).textContent || '' }));
    if (!pts.length && !wpts.length) throw new Error('No track points found in ' + fileName);
    const nm = doc.querySelector('trk > name, rte > name, metadata > name');
    return { fileName, name: nm ? nm.textContent : '', points: pts, wpts, text };
  }
  function pickFile(accept) {
    return new Promise(res => { const i = el('input', { type: 'file', accept, style: 'display:none' }); i.onchange = () => res(i.files[0] || null); document.body.append(i); i.click(); setTimeout(() => i.remove(), 60000); });
  }

  // ------------------------------------------------------------------ UI
  const state = { view: null, sources: [], sel: null, gpx: null, busy: false };
  let ui = {};
  const css = `
  #mag-panel{position:fixed;top:70px;right:12px;z-index:2147483646;width:330px;background:#fff;color:#222;font:13px/1.4 system-ui,Segoe UI,sans-serif;border:1px solid #bbb;border-radius:8px;box-shadow:0 4px 18px rgba(0,0,0,.25)}
  #mag-panel header{display:flex;justify-content:space-between;align-items:center;padding:6px 10px;background:#1f4e79;color:#fff;border-radius:8px 8px 0 0;cursor:move}
  #mag-panel .b{padding:8px 10px;display:grid;gap:6px;max-height:calc(100vh - 120px);overflow:auto}
  #mag-panel.testing .b{max-height:calc(100vh - 470px);min-height:160px}
  #mag-panel button{font:inherit;padding:4px 8px;border:1px solid #888;border-radius:5px;background:#f4f4f4;cursor:pointer}
  #mag-panel button.p{background:#1f4e79;color:#fff;border-color:#1f4e79}
  #mag-panel button:disabled{opacity:.5;cursor:default}
  #mag-panel select,#mag-panel input[type=text],#mag-panel input[type=number]{font:inherit;width:100%;box-sizing:border-box}
  #mag-panel .row{display:flex;gap:6px;flex-wrap:wrap}
  #mag-panel .muted{color:#666;font-size:12px}
  #mag-panel progress{width:100%}
  #mag-overlay{position:fixed;inset:0;z-index:2147483645;cursor:crosshair;background:rgba(0,0,0,.05)}
  .mag-box{position:fixed;z-index:2147483644;border:2px dashed #e00;background:rgba(255,0,0,.06);pointer-events:none}
  #mag-modal{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center}
  #mag-modal .m{background:#fff;color:#222;max-width:560px;width:92%;max-height:80vh;overflow:auto;border-radius:8px;padding:14px;font:13px/1.4 system-ui,Segoe UI,sans-serif}
  #mag-modal .m h3{margin:0 0 8px}
  #mag-modal .m .it{border:1px solid #ddd;border-radius:6px;padding:6px 8px;margin:6px 0;display:flex;justify-content:space-between;gap:8px;align-items:center}
  #mag-modal button{font:inherit;padding:4px 8px;border:1px solid #888;border-radius:5px;background:#f4f4f4;cursor:pointer}
  #mag-svg{position:fixed;inset:0;z-index:2147483643;pointer-events:none}
  `;

  // ---------------- problem reports: when something isn't as expected, explain it, give a ready prompt
  // for Claude to fix the script, and ask whether to try to carry on.
  const consoleErrors = [];
  addEventListener('error', e => { if (consoleErrors.length < 20) consoleErrors.push(String(e.message || e.error)); });
  class Stop extends Error { }
  // ---------------- testing mode: a guided live test per site. Every step is logged; problem reports, the log
  // and a test report are saved in "<save folder>\_Map Area Grabber tests\<test> - <created>\", and the script
  // says where each file is, with a link to open it.
  const REPO = 'https://github.com/savvasa/Map-Area-Grabber', ISSUES = false;
  const TEST_DIR = '_Map Area Grabber tests';
  const T = { on: store.get('mag_testing', false), log: [], files: [], dir: null, dirLabel: '', test: null, results: {}, notes: {}, problems: 0, started: null, ui: null };
  function dbg(kind, msg, data) {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    const line = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')} [${kind}] ${msg}` + (data === undefined ? '' : ' ' + (typeof data === 'string' ? data : JSON.stringify(data)));
    T.log.push(line); if (T.log.length > 5000) T.log.splice(0, 1000);
  }
  const _warn = console.warn.bind(console), _err = console.error.bind(console);
  console.warn = (...a) => { if (String(a[0]).includes('[MapGrab]')) dbg('warn', a.map(x => x instanceof Error ? x.message : typeof x === 'string' ? x : JSON.stringify(x)).join(' ').slice(0, 1500)); _warn(...a); };
  console.error = (...a) => { dbg('error', a.map(x => x instanceof Error ? (x.message + ' ' + String(x.stack || '').slice(0, 400)) : String(x)).join(' ').slice(0, 1500)); _err(...a); };
  // site → test (matches the open GitHub issues)
  const TESTS = [
    { id: 'dls', issue: 15, title: 'DLS 1963 aerial photo', host: /eservices\.dls\.moi\.gov\.cy/, steps: [
      { t: 'Map found (ArcGIS JS 3.x)', auto: 'map', ok: v => v === 'ArcGIS JS 3.x' },
      { t: 'Switch the basemap to the 1963 aerial photo and press ↻ in the panel. The layer list should show the 1963 photo.', auto: 'sources', ok: s => s.some(x => /Imagery_Orthophoto_1963/i.test(x.url)) },
      { t: 'Click Select area and drag a small box (about 300 × 300 m, e.g. around the church).', auto: 'area' },
      { t: 'Pan and zoom the map a little. Does the red box stay on the place you dragged?' },
      { t: 'The panel estimate says "native 0.264 m per px".', auto: 'est', ok: s => /0\.26\d? m per px/.test(s) },
      { t: 'Type a map name and click Download area. Choose a save folder if asked.', auto: 'done:download' },
      { t: 'Open the saved PNG: is it the 1963 photo, sharp, with no seams, labels or buttons?' },
      { t: 'Open the .md info file: do the coordinates, scale and heights look right?' },
      { t: 'Double-click the viewer .html: does it open and show the image?' },
    ] },
    { id: 'gpsv', issue: 16, title: 'GPS Visualizer', host: /gpsvisualizer\.com/, steps: [
      { t: 'Open a GPS Visualizer map with a photo or map background. Map found (Leaflet).', auto: 'map', ok: v => v === 'Leaflet' },
      { t: 'The layer list shows the map background.', auto: 'sources', ok: s => s.length > 0 },
      { t: 'Select an area (about 1 × 1 km).', auto: 'area' },
      { t: 'Type a map name and click Download area.', auto: 'done:download' },
      { t: 'Open the PNG: is it the same background, with no seams or gaps between tiles?' },
      { t: 'Open the .md info file: does it look right?' },
    ] },
    { id: 'garmin', issue: 19, title: 'Garmin Connect', host: /connect\.garmin\.com/, steps: [
      { t: 'Open an activity or course map. Was a map found? (If a problem report says no image layer, that is a result too: press Try to continue or Close.)', auto: 'map', ok: v => v !== 'none found' },
      { t: 'The layer list shows a downloadable layer.', auto: 'sources', ok: s => s.length > 0 },
      { t: 'Select an area and click Download area.', auto: 'done:download' },
      { t: 'Open the PNG: is it the Garmin map?' },
    ] },
    { id: 'wayback', issue: 20, title: 'Esri photo dates (All dates)', host: null, steps: [
      { t: 'On any supported map, select an area.', auto: 'area' },
      { t: 'Click All dates…, set the year range so 2 or 3 dates are ticked, and download.', auto: 'done:alldates' },
      { t: `Open ${'https://livingatlas.arcgis.com/wayback/'} at the same place: do the photo dates in the "all dates" .md match the dates shown there?` },
    ] },
    { id: 'other', issue: null, title: 'Another map site', host: null, steps: [
      { t: 'A map was found.', auto: 'map', ok: v => v !== 'none found' },
      { t: 'The layer list shows a downloadable layer.', auto: 'sources', ok: s => s.length > 0 },
      { t: 'Select an area and click Download area.', auto: 'done:download' },
      { t: 'Open the PNG: is it right?' },
    ] },
  ];
  if (!ISSUES) for (const t of TESTS) t.issue = null;
  const testForPage = () => TESTS.find(t => t.host && t.host.test(location.hostname) && (!t.path || t.path.test(location.pathname))) || TESTS.find(t => t.id === 'other');
  const lastEvent = {};
  function emit(ev, val) {
    lastEvent[ev] = val; dbg('event', ev, typeof val === 'string' ? val : Array.isArray(val) ? val.map(x => x.url || x).slice(0, 10) : undefined);
    if (!T.test) return;
    T.test.steps.forEach((s, i) => {
      if (s.auto !== ev || T.results[i] === 'pass') return;
      let ok = true; try { if (s.ok) ok = !!s.ok(val); } catch (e) { ok = false; }
      T.results[i] = ok ? 'pass' : 'fail'; if (!ok) T.notes[i] = 'auto: found ' + (typeof val === 'string' ? val : JSON.stringify(Array.isArray(val) ? val.map(x => x.url || x.name || x) : val)).slice(0, 300);
    });
    renderTest();
  }
  async function testFolder(ask) {
    if (T.dir) return T.dir;
    if (!canPickFolder()) return null;
    let root = await idb.get('root');
    try {
      if (root && (await root.queryPermission({ mode: 'readwrite' })) !== 'granted') root = ask && (await root.requestPermission({ mode: 'readwrite' })) === 'granted' ? root : null;
      if (!root && ask) root = await getRoot(false);
    } catch (e) { return null; }
    if (!root) return null;
    const top = await root.getDirectoryHandle(TEST_DIR, { create: true });
    const name = winName(((T.test && T.test.title) || location.hostname) + ' - ' + stamp());
    T.dir = await top.getDirectoryHandle(name, { create: true }); T.dirLabel = root.name + '\\' + TEST_DIR + '\\' + name;
    return T.dir;
  }
  // saves a text file in the test folder (or Downloads); returns {label, url} for showing and opening it
  async function saveTestFile(name, text, ask) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const dir = await testFolder(ask).catch(() => null);
    if (dir) { const n = await uniqueName(dir, name); const fh = await dir.getFileHandle(n, { create: true }); const w = await fh.createWritable(); await w.write(blob); await w.close(); return { label: T.dirLabel + '\\' + n, url }; }
    download(blob, name); return { label: 'Downloads\\' + name, url };
  }
  const logText = () => `Map Area Grabber ${SCRIPT_VERSION} log\nPage: ${location.href}\nBrowser: ${navigator.userAgent}\nSaved: ${new Date().toString()}\n\n` + T.log.join('\n') + '\n';
  const fileLink = f => el('div', { style: 'margin:3px 0' }, el('code', { style: 'font-size:12px;word-break:break-all' }, f.label), ' ', el('a', { href: f.url, target: '_blank' }, 'Open'));
  function setTesting(on) {
    T.on = on; store.set('mag_testing', on); dbg('test', 'testing mode ' + (on ? 'on' : 'off'));
    if (T.ui) T.ui.box.style.display = on ? '' : 'none';
    const pn = document.getElementById('mag-panel'); if (pn) pn.classList.toggle('testing', on);
    const b = document.querySelector('#mag-panel header .mag-tbadge'); if (b) b.style.display = on ? '' : 'none';
    if (on && !T.test) startTest(testForPage());
  }
  function startTest(test) {
    T.test = test; T.results = {}; T.notes = {}; T.started = new Date(); T.dir = null; T.problems = 0; T.files = [];
    dbg('test', 'started: ' + test.title + (test.issue ? ' (issue #' + test.issue + ')' : ''));
    // replay what already happened on this page
    for (const [ev, val] of Object.entries(lastEvent)) emit(ev, val);
    renderTest();
  }
  function renderTest() {
    if (!T.ui) return; const box = T.ui.list; box.innerHTML = '';
    if (!T.test) return;
    T.ui.pick.value = T.test.id;
    T.ui.title.textContent = `Test: ${T.test.title}` + (T.test.issue ? ` (issue #${T.test.issue})` : '');
    const next = T.test.steps.findIndex((_, i) => !T.results[i]);
    T.test.steps.forEach((s, i) => {
      const r = T.results[i], mark = r === 'pass' ? '✓' : r === 'fail' ? '✗' : r === 'skip' ? '–' : i === next ? '▶' : '○';
      const row = el('div', { style: `display:grid;grid-template-columns:16px 1fr;gap:4px;padding:2px 0;${i === next ? 'font-weight:600' : ''}${r === 'fail' ? ';color:#b00' : ''}` }, el('span', {}, mark), el('span', {}, s.t + (s.auto ? ' (checked automatically)' : '')));
      box.append(row);
      if (i === next || (r && !s.auto)) {
        const note = el('input', { type: 'text', placeholder: 'note (optional)', value: T.notes[i] || '', style: 'margin-left:20px;width:calc(100% - 20px)', oninput: e => { T.notes[i] = e.target.value; } });
        const btn = (lab, v) => el('button', { style: 'padding:1px 6px', onclick: () => { T.results[i] = v; dbg('test', `step ${i + 1} ${v}`, T.notes[i] || ''); renderTest(); } }, lab);
        if (i === next) box.append(el('div', { class: 'row', style: 'margin-left:20px' }, btn(s.auto ? 'Done, mark pass' : 'Pass', 'pass'), btn('Fail', 'fail'), btn('Skip', 'skip')), note);
      }
    });
    const done = T.test.steps.every((_, i) => T.results[i]);
    T.ui.finish.textContent = done ? 'Finish test and save report' : 'Save report now';
  }
  async function finishTest() {
    const t = T.test; if (!t) return;
    const lines = t.steps.map((s, i) => `| ${i + 1} | ${s.t.replace(/\|/g, '/')} | ${({ pass: 'Pass', fail: 'FAIL', skip: 'Skipped' })[T.results[i]] || 'Not done'} | ${(T.notes[i] || '').replace(/\|/g, '/')} |`);
    const fails = t.steps.filter((_, i) => T.results[i] === 'fail').length;
    const report = `# Test report: ${t.title}\n\n- Script: Map Area Grabber ${SCRIPT_VERSION}\n- Issue: ${t.issue ? REPO + '/issues/' + t.issue : 'none'}\n- Page: ${location.href}\n- Browser: ${navigator.userAgent}\n- Started: ${T.started.toString()}\n- Finished: ${new Date().toString()}\n- Result: ${fails ? fails + ' step(s) failed' : 'no failures'}; ${T.problems} problem report(s)\n- Map found: ${(state.view || {}).kind || 'none'}\n- Layer: ${(curSource() || {}).name || ''} ${(curSource() || {}).url || ''}\n- Estimate: ${ui.est ? ui.est.textContent : ''}\n\n| # | Step | Result | Note |\n|---|---|---|---|\n${lines.join('\n')}\n\n## Files the script saved during the test\n${T.files.length ? T.files.map(f => '- ' + f).join('\n') : '- none'}\n`;
    const name = winName(`${t.title} test report - ${stamp()}`);
    const rep = await saveTestFile(name + '.md', report, true);
    const lg = await saveTestFile(winName(`${t.title} log - ${stamp()}`) + '.txt', logText(), true);
    const msg = `Here are my test results for Map Area Grabber ${SCRIPT_VERSION}: ${t.title}${t.issue ? ' (GitHub issue #' + t.issue + ', ' + REPO + '/issues/' + t.issue + ')' : ''}. ${fails ? fails + ' step(s) failed.' : 'No step failed.'} Please fix the script where needed.\n\n${report}\n\n## Log (last 200 lines)\n\`\`\`\n${T.log.slice(-200).join('\n')}\n\`\`\``;
    await showSaved('Test report saved', `Testing mode: the test report is in`, rep, lg, msg, t.issue);
  }
  async function showSaved(title, intro, rep, lg, msg, issue) {
    const copied = el('span', { class: 'muted' });
    const copy = el('button', { onclick: async () => { try { await navigator.clipboard.writeText(msg); } catch (e) { const ta = el('textarea'); ta.value = msg; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); } copied.textContent = ' Copied.'; } }, 'Copy message for Claude');
    await modal(title, [el('div', {}, intro), fileLink(rep), el('div', {}, 'and the log of every step is in'), fileLink(lg),
      el('div', { class: 'muted', style: 'margin-top:8px' }, 'Paste the copied message into the Claude chat (it holds the report and the end of the log), or attach these two files.' + (issue ? ' You can also add it as a comment on the GitHub issue.' : '')),
      el('div', { class: 'row', style: 'margin-top:6px' }, copy, issue ? el('a', { href: REPO + '/issues/' + issue, target: '_blank', style: 'margin-left:8px' }, `Open issue #${issue}`) : '', copied)], [['Close', null]]);
  }
  function buildTestBox() {
    const title = el('b', {});
    const pick = el('select', { onchange: () => startTest(TESTS.find(t => t.id === pick.value)) }, ...TESTS.map(t => el('option', { value: t.id }, t.title + (t.issue ? ` (#${t.issue})` : ''))));
    const list = el('div', { style: 'max-height:220px;overflow:auto;font-size:12px' });
    const finish = el('button', { class: 'p', onclick: () => finishTest().catch(e => alert(e.message)) }, 'Save report now');
    const saveLog = el('button', { onclick: async () => { const f = await saveTestFile(winName(`log - ${stamp()}`) + '.txt', logText(), true); await modal('Log saved', [el('div', {}, 'The log is in'), fileLink(f)], [['Close', null]]); } }, 'Save log');
    const off = el('button', { onclick: () => setTesting(false) }, 'Turn off');
    const box = el('div', { style: 'margin:0 10px 10px;border:2px solid #c77700;border-radius:6px;padding:6px;background:#fff8ec;display:grid;gap:4px' },
      el('div', { style: 'display:flex;justify-content:space-between;align-items:center' }, title, off), el('div', { style: 'color:#666;font-size:12px' }, 'Testing mode: follow the steps. Every step is logged; problem reports are saved with the log in "' + TEST_DIR + '" inside your save folder.'), pick, list, el('div', { class: 'row' }, finish, saveLog));
    T.ui = { box, title, list, finish, pick };
    box.style.display = T.on ? '' : 'none';
    return box;
  }
  async function problem(what, details = {}, canContinue = true) {
    const ctx = {
      script: 'Map Area Grabber ' + SCRIPT_VERSION, page: location.href, browser: navigator.userAgent,
      map: state.view ? state.view.kind : 'none found', layer: (curSource() || {}).name || '', layerUrl: (curSource() || {}).url || '',
      area: state.sel ? { centre: state.sel.center, corners: state.sel.corners } : null, ...details,
      recentErrors: consoleErrors.slice(-5),
    };
    const prompt = `Please fix my Map Area Grabber userscript (${REPO}, also prasteio/tools/map-area-grabber.user.js in the Prasteio website project).\n\nWhat went wrong: ${what}\n\nDetails:\n${JSON.stringify(ctx, null, 1)}` + (T.on ? `\n\nTest: ${T.test ? T.test.title + (T.test.issue ? ' (issue #' + T.test.issue + ')' : '') : 'none'}\n\nLog (last 120 lines):\n\`\`\`\n${T.log.slice(-120).join('\n')}\n\`\`\`` : '');
    const ta = el('textarea', { readonly: 'readonly', style: 'width:100%;height:170px;font:12px monospace' }); ta.value = prompt;
    const copied = el('span', { class: 'muted' });
    const copy = el('button', { onclick: async () => { try { await navigator.clipboard.writeText(prompt); copied.textContent = ' Copied.'; } catch (e) { ta.select(); document.execCommand('copy'); copied.textContent = ' Copied.'; } } }, 'Copy for Claude');
    const save = el('button', { onclick: () => download(new Blob([prompt], { type: 'text/markdown' }), `map-grabber-problem_${stamp()}.md`) }, 'Save as file');
    console.warn('[MapGrab] problem:', what, ctx);
    const saved = [];
    if (T.on) {
      T.problems++;
      try {
        const pf = await saveTestFile(winName(`problem ${T.problems} - ${stamp()}`) + '.md', prompt, false);
        const lf = await saveTestFile(winName(`log at problem ${T.problems} - ${stamp()}`) + '.txt', logText(), false);
        saved.push(el('div', { style: 'margin:6px 0;padding:6px;background:#fff8ec;border:1px solid #c77700;border-radius:6px' }, el('div', {}, 'Testing mode: the problem report is in'), fileLink(pf), el('div', {}, 'and the log of every step is in'), fileLink(lf)));
      } catch (e) { saved.push(el('div', { class: 'muted' }, 'Testing mode: could not save the report (' + e.message + '). Use Save as file.')); }
    }
    const r = await modal('Something was not as expected', [el('div', {}, what), ...saved, el('div', { class: 'muted', style: 'margin:6px 0' }, 'Paste this into the Claude chat so the script can be fixed:'), ta, el('div', { class: 'row' }, copy, save, copied)],
      canContinue ? [['Stop', false], ['Try to continue', true]] : [['Close', false]]);
    if (!r) throw new Stop('Stopped after a problem report');
    return true;
  }

  function modal(title, bodyNodes, buttons) {
    return new Promise(res => {
      const m = el('div', { id: 'mag-modal' }, el('div', { class: 'm' }, el('h3', {}, title), ...bodyNodes,
        el('div', { class: 'row', style: 'margin-top:10px;display:flex;gap:6px;justify-content:flex-end' },
          ...buttons.map(([label, val]) => el('button', { onclick: () => { dbg('ask', `${title} → ${label}`); m.remove(); res(val); } }, label)))));
      dbg('ask', 'shown: ' + title);
      m.__close = v => { m.remove(); res(v); };
      document.body.append(m);
    });
  }

  function buildPanel() {
    document.head.append(el('style', {}, css));
    const p = el('div', { id: 'mag-panel' });
    const header = el('header', {}, el('b', {}, 'Map Area Grabber', el('span', { class: 'mag-tbadge', style: 'margin-left:6px;padding:0 5px;border-radius:4px;background:#c77700;font-size:11px;' + (T.on ? '' : 'display:none') }, 'TESTING')), el('span', {}, el('button', { style: 'padding:0 6px;background:transparent;color:#fff;border:none', title: 'Minimise', onclick: () => { body.style.display = body.style.display === 'none' ? '' : 'none'; } }, '–')));
    const body = el('div', { class: 'b' });
    ui.status = el('div', { class: 'muted' }, 'Looking for the map…');
    ui.selBtn = el('button', { class: 'p', onclick: startSelect }, 'Select area');
    ui.areasBtn = el('button', { onclick: showAreas }, 'Saved areas');
    ui.logBtn = el('button', { onclick: showLog }, 'Log');
    ui.testBtn = el('button', { title: 'Testing mode: a guided live test that saves reports and logs', onclick: () => setTesting(!T.on) }, 'Test');
    ui.gpxBtn = el('button', { onclick: askGpx }, 'GPX…');
    ui.selInfo = el('div', { class: 'muted' }, 'No area selected.');
    ui.src = el('select', { onchange: updateEstimate });
    ui.refresh = el('button', { onclick: loadSources, title: 'Read the map layers again (after you switch layers)' }, '↻');
    ui.detail = el('select', { onchange: updateEstimate }, el('option', { value: '1' }, 'Full detail (native)'), el('option', { value: '2' }, '½ detail'), el('option', { value: '4' }, '¼ detail'), el('option', { value: 'custom' }, 'Custom m per pixel…'));
    ui.custom = el('input', { type: 'number', step: '0.01', min: '0.01', placeholder: 'metres per pixel', style: 'display:none', oninput: updateEstimate });
    ui.name = el('input', { type: 'text', placeholder: 'Map name, e.g. Prasteio village 1963' });
    ui.folder = el('div', { class: 'muted' }, 'Save to: (asked when you download)');
    ui.folderBtn = el('button', { onclick: async () => { try { const r = await getRoot(true); ui.folder.textContent = 'Save to: ' + r.name + '\\<map name>'; } catch (e) { } } }, 'Change save folder…');
    ui.track = el('label', {}, el('input', { type: 'checkbox', checked: 'checked' }), ' Also save a copy with the GPX track drawn');
    ui.track.style.display = 'none';
    ui.est = el('div', { class: 'muted' });
    ui.go = el('button', { class: 'p', onclick: runDownload, disabled: 'disabled' }, 'Download area');
    ui.allDates = el('button', { onclick: runAllDates, title: 'Download every dated version of this area (satellite imagery history, and dated layers of this site)' }, 'All dates…');
    ui.prog = el('progress', { max: 1, value: 0, style: 'display:none' });
    ui.msg = el('div', { class: 'muted' });
    body.append(ui.status, el('div', { class: 'row' }, ui.selBtn, ui.areasBtn, ui.logBtn, ui.gpxBtn, ui.testBtn), ui.selInfo,
      el('div', {}, el('div', { class: 'muted' }, 'Layer / source'), el('div', { style: 'display:flex;gap:4px' }, ui.src, ui.refresh)),
      el('div', {}, el('div', { class: 'muted' }, 'Detail'), ui.detail, ui.custom), el('div', { class: 'muted' }, 'Map name (also the subfolder name)'), ui.name, el('div', { class: 'row', style: 'align-items:center' }, ui.folder, ui.folderBtn), ui.track, ui.est, el('div', { class: 'row' }, ui.go, ui.allDates), ui.prog, ui.msg);
    ui.detail.addEventListener('change', () => { ui.custom.style.display = ui.detail.value === 'custom' ? '' : 'none'; });
    p.append(header, body, buildTestBox()); document.body.append(p);
    p.classList.toggle('testing', T.on);
    const watch = (node, kind) => new MutationObserver(() => { const t = node.textContent; if (!t) return; dbg(kind, t.slice(0, 400)); if (kind === 'msg' && /^Done:/.test(t)) emit('done:' + (state.lastRun || 'download'), t); }).observe(node, { childList: true, characterData: true, subtree: true });
    watch(ui.msg, 'msg'); watch(ui.status, 'status');
    // drag panel
    let d = null;
    header.addEventListener('mousedown', e => { if (e.target.tagName === 'BUTTON') return; d = [e.clientX - p.offsetLeft, e.clientY - p.offsetTop]; e.preventDefault(); });
    addEventListener('mousemove', e => { if (d) { p.style.left = (e.clientX - d[0]) + 'px'; p.style.top = (e.clientY - d[1]) + 'px'; p.style.right = 'auto'; } });
    addEventListener('mouseup', () => { d = null; });
    ui.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); ui.svg.id = 'mag-svg'; document.body.append(ui.svg);
  }

  // live outline of the selection + GPX track over the map
  function redraw() {
    const v = state.view; if (!v || !ui.svg) return;
    const cr = v.container.getBoundingClientRect();
    const toScr = ll => { const m = v.crs === 'EPSG:4326' ? ll : fromLonLat(v.crs, ll[0], ll[1]); const s = v.mapToScreen(m[0], m[1]); return [s[0] + cr.left, s[1] + cr.top]; };
    let h = '';
    try {
      if (state.gpx && state.gpx.points.length) {
        const step = Math.max(1, Math.floor(state.gpx.points.length / 3000));
        h += `<polyline fill="none" stroke="#0050ff" stroke-width="3" stroke-opacity=".8" points="${state.gpx.points.filter((_, i) => i % step === 0).map(p => toScr(p).map(n => n.toFixed(1)).join(',')).join(' ')}"/>`;
      }
      if (state.sel) h += `<polygon fill="rgba(255,0,0,.07)" stroke="#e00" stroke-width="2" stroke-dasharray="6 4" points="${state.sel.corners.map(c => toScr(c).map(n => n.toFixed(1)).join(',')).join(' ')}"/>`;
    } catch (e) { /* view not ready */ }
    ui.svg.innerHTML = h;
    ui.svg.style.clipPath = `inset(${cr.top}px ${innerWidth - cr.right}px ${innerHeight - cr.bottom}px ${cr.left}px)`;
  }

  function setSelection(sel) {
    state.sel = sel;
    if (sel) emit('area', sel.center.map(n => n.toFixed(5)).join(', '));
    if (sel) {
      const c = sel.corners;
      const w = haversine(c[0][0], c[0][1], c[1][0], c[1][1]), h = haversine(c[0][0], c[0][1], c[3][0], c[3][1]);
      ui.selInfo.textContent = `Area: ${fmt(w)} m × ${fmt(h)} m, centre ${sel.center[1].toFixed(5)}, ${sel.center[0].toFixed(5)}` + (sel.name ? ` · “${sel.name}”` : '');
      if (sel.name && !ui.name.value) ui.name.value = sel.name;
    } else ui.selInfo.textContent = 'No area selected.';
    ui.go.disabled = !(sel && state.sources.length);
    updateEstimate(); redraw();
  }
  function selFromScreen(x0, y0, x1, y1) {
    const v = state.view, cr = v.container.getBoundingClientRect();
    const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => { const m = v.screenToMap(x - cr.left, y - cr.top); return v.crs === 'EPSG:4326' ? m : toLonLat(v.crs, m[0], m[1]); });
    const ctrM = v.screenToMap((x0 + x1) / 2 - cr.left, (y0 + y1) / 2 - cr.top);
    return { corners: pts, center: v.crs === 'EPSG:4326' ? ctrM : toLonLat(v.crs, ctrM[0], ctrM[1]), drawnIn: v.crs };
  }
  function selFromLonLatBox(xmin, ymin, xmax, ymax, name) {
    return { corners: [[xmin, ymax], [xmax, ymax], [xmax, ymin], [xmin, ymin]], center: [(xmin + xmax) / 2, (ymin + ymax) / 2], name, drawnIn: 'EPSG:4326' };
  }

  function startSelect() {
    if (!state.view) return;
    const ov = el('div', { id: 'mag-overlay', title: 'Drag a box. Esc cancels.' });
    const box = el('div', { class: 'mag-box' });
    let s = null;
    const end = () => { ov.remove(); box.remove(); removeEventListener('keydown', esc, true); };
    const esc = e => { if (e.key === 'Escape') end(); };
    ov.addEventListener('mousedown', e => { s = [e.clientX, e.clientY]; document.body.append(box); e.preventDefault(); });
    ov.addEventListener('mousemove', e => { if (!s) return; Object.assign(box.style, { left: Math.min(s[0], e.clientX) + 'px', top: Math.min(s[1], e.clientY) + 'px', width: Math.abs(e.clientX - s[0]) + 'px', height: Math.abs(e.clientY - s[1]) + 'px' }); });
    ov.addEventListener('mouseup', e => {
      if (!s) return; const [x0, y0] = s; end();
      if (Math.abs(e.clientX - x0) < 5 || Math.abs(e.clientY - y0) < 5) return;
      setSelection(selFromScreen(Math.min(x0, e.clientX), Math.min(y0, e.clientY), Math.max(x0, e.clientX), Math.max(y0, e.clientY)));
      offerSaveArea();
    });
    addEventListener('keydown', esc, true);
    document.body.append(ov);
  }
  async function offerSaveArea() {
    const inp = el('input', { type: 'text', placeholder: 'e.g. Prasteio village', style: 'width:100%' });
    const r = await modal('Save this area for later?', [el('div', {}, 'A saved area can be reused on another layer or site, or downloaded again.'), inp], [['Not now', false], ['Save', true]]);
    if (r && inp.value.trim()) { state.sel.name = inp.value.trim(); saveArea({ ...state.sel, saved: today() }); setSelection(state.sel); }
  }

  async function showAreas() {
    const list = areas();
    const body = list.length ? list.map((a, i) => el('div', { class: 'it' }, el('span', {}, el('b', {}, a.name), el('br'), el('span', { class: 'muted' }, `saved ${a.saved || ''} · centre ${a.center[1].toFixed(4)}, ${a.center[0].toFixed(4)}`)),
      el('span', {}, el('button', { onclick: () => { document.getElementById('mag-modal').__close(); useArea(a); } }, 'Use'), ' ',
        el('button', { onclick: e => { store.set('mag_areas', areas().filter(x => x.name !== a.name)); e.target.closest('.it').remove(); } }, 'Delete'))))
      : [el('div', {}, 'No saved areas yet. Select an area and save it.')];
    const imp = el('button', { onclick: async () => { document.getElementById('mag-modal').__close(); const f = await pickFile('.json'); if (!f) return; try { const a = JSON.parse(await f.text()); for (const x of [].concat(a)) saveArea(x); showAreas(); } catch (e) { alert('Not a saved-areas file'); } } }, 'Import…');
    const exp = el('button', { onclick: () => download(new Blob([JSON.stringify(areas(), null, 1)], { type: 'application/json' }), 'map-areas.json') }, 'Export all');
    await modal('Saved areas', [...body, el('div', { class: 'row', style: 'margin-top:8px' }, imp, ' ', exp)], [['Close', null]]);
  }
  function useArea(a) {
    setSelection({ corners: a.corners, center: a.center, name: a.name, drawnIn: a.drawnIn });
    zoomToSelection();
  }
  function zoomToSelection() {
    const v = state.view; if (!v || !v.goTo || !state.sel) return;
    try { const bb = v.crs === 'EPSG:4326' ? quadToBBox('EPSG:4326', state.sel.corners) : quadToBBox(v.crs, state.sel.corners); const px = (bb.xmax - bb.xmin) * 0.1, py = (bb.ymax - bb.ymin) * 0.1; v.goTo({ xmin: bb.xmin - px, xmax: bb.xmax + px, ymin: bb.ymin - py, ymax: bb.ymax + py }); } catch (e) { console.warn(e); }
  }

  async function showLog(startup) {
    const list = jobs();
    if (!list.length) { if (!startup) await modal('Log', [el('div', {}, 'No downloads logged yet.')], [['Close', null]]); return; }
    const here = location.hostname;
    const items = list.slice(0, 50).map(j => el('div', { class: 'it' },
      el('span', {}, el('b', {}, j.name), el('br'), el('span', { class: 'muted' }, `${j.date} · ${j.site}${j.site === here ? ' (this site)' : ''} · ${j.layer} · ${fmt(j.W)}×${fmt(j.H)} px${j.gpx ? ' · GPX: ' + j.gpx.fileName : ''}`)),
      el('span', {}, el('button', { title: 'Same area; pick any layer, or repeat', onclick: () => { document.getElementById('mag-modal').__close(); reloadJob(j); } }, 'Reload'))));
    const exp = el('button', { onclick: () => download(new Blob([JSON.stringify(jobs(), null, 1)], { type: 'application/json' }), 'map-grabber-log.json') }, 'Export log');
    await modal(startup ? 'Reload previous work?' : 'Log of downloads', [el('div', { class: 'muted' }, 'Reload puts back the area (and its GPX track). Then choose the same layer to repeat, or another layer.'), ...items, exp], [[startup ? 'No, start fresh' : 'Close', null]]);
  }
  function reloadJob(j) {
    if (j.gpx && j.gpx.text) { try { state.gpx = parseGpx(j.gpx.text, j.gpx.fileName); ui.track.style.display = ''; } catch (e) { } }
    setSelection({ corners: j.corners, center: j.center, name: j.areaName || j.name, drawnIn: j.drawnIn });
    ui.name.value = j.name.replace(/ \(\d{4}-\d\d-\d\d.*\)$/, '');
    const opt = [...ui.src.options].find(o => o.value === j.sourceId); if (opt) ui.src.value = j.sourceId;
    if (j.detail) ui.detail.value = j.detail;
    updateEstimate(); zoomToSelection();
  }

  async function askGpx(startup) {
    const r = await modal(startup ? 'Does this map have a GPX file?' : 'GPX track',
      [el('div', {}, 'If you uploaded a GPX track to this map, pick the same file. It is drawn on the map, can set the area, is listed in the info file, and is kept in the log for reloading later.')],
      state.gpx ? [['Remove track', 'remove'], ['Pick another file…', 'pick'], ['Close', null]] : [['No', null], ['Yes, pick the file…', 'pick']]);
    if (r === 'remove') { state.gpx = null; ui.track.style.display = 'none'; redraw(); return; }
    if (r !== 'pick') return;
    const f = await pickFile('.gpx,application/gpx+xml,application/xml,text/xml'); if (!f) return;
    try {
      state.gpx = parseGpx(await f.text(), f.name); ui.track.style.display = ''; redraw();
      const fit = await modal('Use the track to set the area?', [el('div', {}, `${state.gpx.fileName}: ${fmt(state.gpx.points.length)} points. Set the area to the track plus a margin?`)], [['No', false], ['Yes, 10% margin', 0.1], ['Yes, 25% margin', 0.25]]);
      if (fit) {
        const all = state.gpx.points.concat(state.gpx.wpts.map(w => [w.lon, w.lat]));
        let xmin = Math.min(...all.map(p => p[0])), xmax = Math.max(...all.map(p => p[0])), ymin = Math.min(...all.map(p => p[1])), ymax = Math.max(...all.map(p => p[1]));
        const mx = (xmax - xmin) * fit, my = (ymax - ymin) * fit;
        setSelection(selFromLonLatBox(xmin - mx, ymin - my, xmax + mx, ymax + my, state.gpx.name || f.name.replace(/\.gpx$/i, '')));
        zoomToSelection();
      }
    } catch (e) { alert(e.message); }
  }

  async function loadSources() {
    if (!state.view) return;
    ui.src.innerHTML = ''; ui.src.append(el('option', {}, 'Reading layers…'));
    try { state.sources = (await state.view.sources()).flat().filter(Boolean); } catch (e) { state.sources = []; console.warn(e); }
    ui.src.innerHTML = '';
    if (!state.sources.length) { ui.src.append(el('option', {}, 'No downloadable image layer found')); problem('The map was found, but no downloadable image layer was found on it.', { mapKind: state.view.kind }, false).catch(() => { }); }
    else if (location.hostname === 'eservices.dls.moi.gov.cy' && !state.sources.some(x => /Imagery_Orthophoto/i.test(x.url))) problem('On DLS the aerial photo layers (BASEMAPS/Imagery_Orthophoto_…) were not among the map layers. Switch the basemap to the 1963 photo and press ↻; if it still fails, the site may have changed.', { found: state.sources.map(x => x.url) }).catch(() => { });
    state.sources = state.sources.filter(x => !/(^|\.)(google|googleapis|gstatic|ggpht)\.[a-z.]+\//i.test(String(x.url || '').replace(/^https?:\/\//, '')));
    // prefer image services / tiles over dynamic export when both exist
    const order = { 'arcgis-image': 0, 'arcgis-tiles': 1, 'xyz': 2, 'wms': 3, 'arcgis-export': 4 };
    state.sources.sort((a, b) => (order[a.type] ?? 9) - (order[b.type] ?? 9));
    for (const s of state.sources) ui.src.append(el('option', { value: s.id }, s.label));
    emit('sources', state.sources);
    ui.go.disabled = !(state.sel && state.sources.length);
    updateEstimate();
  }
  const curSource = () => state.sources.find(s => s.id === ui.src.value);
  let estTimer;
  function updateEstimate() {
    clearTimeout(estTimer);
    estTimer = setTimeout(async () => {
      const s = curSource(); if (!s || !state.sel) { ui.est.textContent = ''; return; }
      try {
        const p = await makePlan(s, state.sel, ui.detail.value === 'custom' ? 1 : +ui.detail.value, ui.detail.value === 'custom' ? +ui.custom.value || null : null);
        const parts = partGrid(p.W, p.H);
        ui.est.textContent = `Output: ${fmt(p.W)} × ${fmt(p.H)} px (${fmt(p.W * p.H / 1e6, 1)} MP), ${p.level}, ${p.reqs.length} requests` + (parts.n > 1 ? `, saved as ${parts.n} parts (too big for one browser image)` : '');
        emit('est', ui.est.textContent);
      } catch (e) { ui.est.textContent = 'Cannot plan: ' + e.message; }
    }, 250);
  }
  function partGrid(Wd, Ht) {
    let cols = 1, rows = 1;
    while (Math.ceil(Wd / cols) > MAX_PART_SIDE || Math.ceil(Ht / rows) > MAX_PART_SIDE || Math.ceil(Wd / cols) * Math.ceil(Ht / rows) > MAX_PART_PIXELS) { if (Wd / cols >= Ht / rows) cols++; else rows++; }
    return { cols, rows, n: cols * rows, pw: Math.ceil(Wd / cols), ph: Math.ceil(Ht / rows) };
  }

  // Asks for the map name and save folder; creates the subfolder (asks if it exists). Never overwrites.
  async function prepareWriter() {
      // 1. map name
      let nm = ui.name.value.trim();
      if (!nm) {
        const inp = el('input', { type: 'text', value: state.sel.name || '', placeholder: 'e.g. Prasteio village 1963', style: 'width:100%' });
        const ok = await modal('Name of the map', [el('div', {}, 'Used for the subfolder and at the start of every file name.'), inp], [['Cancel', false], ['OK', true]]);
        if (!ok || !inp.value.trim()) throw new Error('Cancelled');
        nm = inp.value.trim(); ui.name.value = nm;
      }
      const sub = winName(nm);
      // 2. where to save + subfolder named like the map
      let writer;
      const root = await getRoot(false).catch(e => { throw new Error(e.name === 'AbortError' ? 'Cancelled (no folder chosen)' : e.message); });
      if (root) {
        let folder = sub;
        if (await exists(root, sub, 'dir')) {
          const ch = await modal('This folder already exists', [el('div', {}, `“${root.name}\\${sub}” is already there. Continue in it? Nothing in it will be replaced or written over: files with the same name get (2), (3)… added.`)],
            [['Cancel', null], ['Create a new folder', 'new'], ['Continue in the same folder', 'same']]);
          if (!ch) throw new Error('Cancelled');
          if (ch === 'new') { folder = sub + ' - ' + stamp(); let i = 2; while (await exists(root, folder, 'dir')) folder = sub + ' - ' + stamp() + ' (' + i++ + ')'; }
        }
        writer = await folderWriter(root, folder);
      } else writer = downloadsWriter(sub);
      ui.folder.textContent = 'Save to: ' + writer.label;
      return { nm, sub, writer };
  }
  async function runDownload() {
    if (state.busy) return; const src = curSource(); if (!src || !state.sel) return;
    state.busy = true; ui.go.disabled = true; ui.prog.style.display = ''; ui.msg.textContent = '';
    try {
      state.lastRun = 'download';
      const { nm, sub, writer } = await prepareWriter();
      const factor = ui.detail.value === 'custom' ? 1 : +ui.detail.value;
      const r = await fetchAndSave(src, writer, nm, sub + ' - ' + stamp(), factor, ui.detail.value === 'custom' ? +ui.custom.value || null : null, '');
      try { await buildViewer(writer, nm, sub, [{ label: src.name + ' · captured ' + today(), date: today(), pieces: r.pieces, plan: r.plan }]); } catch (e) { console.warn('[MapGrab] viewer', e); }
      ui.msg.textContent = `Done: ${r.files.length} image file(s), tiles ZIP and ${r.mdName} saved in ${writer.label}.` + (r.failed ? ` ${r.failed} pieces failed (listed in the .md).` : '');
    } catch (e) { ui.msg.textContent = 'Stopped: ' + e.message; if (!(e instanceof Stop) && e.message !== 'Cancelled' && !/^Cancelled/.test(e.message)) problem('The download stopped with an error: ' + e.message, { stack: String(e.stack || '').slice(0, 800) }, false).catch(() => { }); console.error(e); }
    finally { state.busy = false; ui.go.disabled = false; }
  }
  // Downloads one source for the current area and writes PNG(s), tiles ZIP and info .md. Returns a summary.
  async function fetchAndSave(src, writer, nm, base, factor, customRes, extraMd) {
      const plan = await makePlan(src, state.sel, factor, customRes);
      if (plan.W * plan.H > 400e6 && !confirm(`This is ${fmt(plan.W * plan.H / 1e6)} megapixels and ${plan.reqs.length} requests. It can take a long time and a lot of memory. Continue?`)) throw new Error('Cancelled');
      ui.msg.textContent = 'Downloading pieces…';
      const blobs = await pool(plan.reqs, CONCURRENCY, async r => { try { return await httpImage(r.url); } catch (e) { r.error = e.message; return null; } }, (d, n) => { ui.prog.value = d / n * 0.7; ui.msg.textContent = `Downloading pieces… ${d}/${n}`; });
      const failed = plan.reqs.filter(r => r.error);
      if (failed.length === plan.reqs.length) { await problem(`Every one of the ${plan.reqs.length} requests to the layer failed.`, { firstError: failed[0].error, firstUrl: failed[0].url }, false); throw new Stop('Every request failed'); }
      if (failed.length) await problem(`${failed.length} of ${plan.reqs.length} pieces failed to download. If you continue, they will be white in the image (and listed in the .md).`, { errors: failed.slice(0, 5).map(f => ({ url: f.url, error: f.error })) });
      { const sample = blobs.filter(Boolean).slice(0, 6); let nb = 0; for (const b of sample) if (await isBlank(b)) nb++;
        if (sample.length && nb === sample.length) await problem('The layer sent back only blank (one-colour) images for this area. It may have no coverage here, or the detail asked for is finer than the layer has.', { sampleUrl: plan.reqs[0].url, level: plan.level }); }
      // stitch into parts
      const g = partGrid(plan.W, plan.H), files = [], trackFiles = []; const pieces = [];
      const drawTrack = state.gpx && ui.track.querySelector('input').checked;
      let layout = g.n > 1 ? `The full image is ${fmt(plan.W)} × ${fmt(plan.H)} px, split into ${g.rows} row(s) × ${g.cols} column(s) of parts. Part rRcC starts at pixel x = (C-1)×${g.pw}, y = (R-1)×${g.ph}.` : '';
      for (let pr = 0; pr < g.rows; pr++) for (let pc = 0; pc < g.cols; pc++) {
        const ox = pc * g.pw, oy = pr * g.ph, w = Math.min(g.pw, plan.W - ox), h = Math.min(g.ph, plan.H - oy);
        ui.msg.textContent = `Joining part ${pr * g.cols + pc + 1} of ${g.n}…`;
        const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
        const ctx = cv.getContext('2d'); ctx.imageSmoothingEnabled = false; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
        for (let i = 0; i < plan.reqs.length; i++) {
          const r = plan.reqs[i], b = blobs[i]; if (!b) continue;
          if (r.x + r.w <= ox || r.x >= ox + w || r.y + r.h <= oy || r.y >= oy + h) continue;
          const bmp = await createImageBitmap(b); ctx.drawImage(bmp, r.x - ox, r.y - oy, r.w, r.h); bmp.close && bmp.close();
        }
        const suffix = g.n > 1 ? ` part r${pr + 1}c${pc + 1}` : '';
        const png = await new Promise(res => cv.toBlob(res, 'image/png'));
        if (!png) throw new Error('The browser could not make the PNG (image too large?).');
        const fname = await writer.write(base + suffix + '.png', png); files.push(fname); pieces.push({ file: fname, blob: png, ox, oy, w, h });
        if (drawTrack) {
          drawGpxOn(ctx, plan, src, ox, oy);
          const png2 = await new Promise(res => cv.toBlob(res, 'image/png'));
          trackFiles.push(await writer.write(base + suffix + ' with track.png', png2));
        }
        cv.width = cv.height = 1; ui.prog.value = 0.7 + 0.2 * (pr * g.cols + pc + 1) / g.n;
      }
      // tiles zip
      ui.msg.textContent = 'Packing tiles…';
      const z = {}; for (let i = 0; i < plan.reqs.length; i++) if (blobs[i]) z['tiles/' + plan.reqs[i].name + '.' + ((blobs[i].type.split('/')[1] || 'png').replace('jpeg', 'jpg'))] = new Uint8Array(await blobs[i].arrayBuffer());
      z['tiles/placement.json'] = fflate.strToU8(JSON.stringify(plan.reqs.map(r => ({ file: r.name, x: r.x, y: r.y, w: r.w, h: r.h, url: r.url, error: r.error })), null, 1));
      if (state.gpx) z[state.gpx.fileName] = fflate.strToU8(state.gpx.text);
      const zipName = await writer.write(base + '.zip', new Blob([fflate.zipSync(z, { level: 0 })], { type: 'application/zip' }));
      // info
      ui.msg.textContent = 'Writing info file…';
      const job = { name: nm, areaName: state.sel.name || '', date: new Date().toISOString().slice(0, 16).replace('T', ' '), site: location.hostname, page: location.href, layer: src.name, sourceId: src.id, sourceUrl: src.url, viewKind: state.view.kind, corners: state.sel.corners, center: state.sel.center, drawnIn: state.sel.drawnIn, W: plan.W, H: plan.H, detail: ui.detail.value, files, gpx: state.gpx ? { fileName: state.gpx.fileName, text: state.gpx.text.length < 3e6 ? state.gpx.text : null } : null };
      const elev = { dem: await elevations(state.sel.corners), site: await siteElevation(state.view, state.sel.center) };
      let md = infoMarkdown(job, plan, src, elev, { files, trackFiles, zip: zipName, layout, folder: writer.label }, state.gpx);
      if (extraMd) md = md.replace('\n## Area', '\n' + extraMd + '\n## Area');
      if (failed.length) md += `\n## Missing pieces\n${failed.length} of ${plan.reqs.length} requests failed and are white in the image:\n` + failed.slice(0, 50).map(f => `- ${f.name}: ${f.error}`).join('\n') + '\n';
      const mdName = await writer.write(base + '.md', new Blob([md], { type: 'text/markdown' }));
      saveJob(job);
      ui.prog.value = 1;
      job.folder = writer.label; job.files = files; job.md = mdName; job.zip = zipName; store.set('mag_jobs', [job, ...jobs().slice(1)]);
      return { files, mdName, zipName, failed: failed.length, plan, pieces };
  }
  // ------------------------------------------------------------------ offline viewer + change detection
  // Builds "<map> viewer - <created>.html" next to the images: drag/zoom, date dropdowns, opacity compare,
  // and (for 2+ dates) changes marked between any two dates. Works offline: images are loaded from the same folder.
  async function buildViewer(writer, nm, sub, versions) {
    versions = versions.filter(v => v && v.pieces && v.pieces.length && v.plan);
    if (!versions.length) return null;
    versions.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
    const ctr = state.sel.center, vcrs = `LOCAL:${ctr[1].toFixed(5)},${ctr[0].toFixed(5)}`;
    if (!proj4.defs(vcrs)) proj4.defs(vcrs, `+proj=aeqd +lat_0=${ctr[1]} +lon_0=${ctr[0]} +x_0=0 +y_0=0 +ellps=WGS84 +units=m +no_defs`);
    const wb = quadToBBox(vcrs, state.sel.corners);
    // metres per image pixel for each version, finest = world resolution
    const mres = v => { const p = v.plan; const a = toLL(p, 0, 0), b = toLL(p, p.W, 0); return haversine(a[0], a[1], b[0], b[1]) / p.W; };
    function toLL(p, u, v) { const x = p.bbox.xmin + u * p.res, y = p.bbox.ymax - v * p.res; return p.crs === 'EPSG:4326' ? [x, y] : proj4(p.crs, 'EPSG:4326', [x, y]); }
    const wres = Math.max(0.05, Math.min(...versions.map(mres)));
    const WW = Math.round((wb.xmax - wb.xmin) / wres), WH = Math.round((wb.ymax - wb.ymin) / wres);
    const toWorld = (p, u, v) => { const ll = toLL(p, u, v); const [mx, my] = proj4('EPSG:4326', vcrs, ll); return [(mx - wb.xmin) / wres, (wb.ymax - my) / wres]; };
    const affine = (p, pc) => { const t0 = toWorld(p, pc.ox, pc.oy), t1 = toWorld(p, pc.ox + pc.w, pc.oy), t2 = toWorld(p, pc.ox, pc.oy + pc.h); return [(t1[0] - t0[0]) / pc.w, (t1[1] - t0[1]) / pc.w, (t2[0] - t0[0]) / pc.h, (t2[1] - t0[1]) / pc.h, t0[0], t0[1]]; };
    const layers = versions.map(v => ({ label: v.label || v.date, date: v.date || '', pieces: v.pieces.map(pc => ({ file: pc.file, m: affine(v.plan, pc), w: pc.w, h: pc.h })) }));
    // change detection on a common grid (max 1600 px side)
    let changes = null;
    // ask which pairs of dates to compare (on request only)
    let wanted = [];
    if (versions.length > 1) {
      const pairsAll = []; for (let i = 0; i < versions.length; i++) for (let j = i + 1; j < versions.length; j++) pairsAll.push([i, j]);
      const boxes = pairsAll.map(() => el('input', { type: 'checkbox' }));
      const neigh = el('button', { onclick: () => pairsAll.forEach(([i, j], k) => { boxes[k].checked = j === i + 1; }) }, 'Tick neighbouring dates');
      const none = el('button', { onclick: () => boxes.forEach(b => { b.checked = false; }) }, 'Clear');
      const r = await modal('Identify changes between dates?', [el('div', {}, 'The captures are saved. The script can compare dates and mark what changed on the viewer page (about 10–30 seconds per pair). Tick the pairs to compare, or choose No.'),
        el('div', { class: 'row', style: 'margin:6px 0' }, neigh, none), ...pairsAll.map(([i, j], k) => el('div', { class: 'it' }, el('label', {}, boxes[k], ` ${versions[i].label || versions[i].date}  ↔  ${versions[j].label || versions[j].date}`)))],
        [['No, viewer without changes', false], ['Compare ticked pairs', true]]);
      if (r) wanted = pairsAll.filter((_, k) => boxes[k].checked);
    }
    if (wanted.length) {
      ui.msg.textContent = 'Comparing dates to find changes…';
      const sc = Math.min(1, 1600 / Math.max(WW, WH)), GW = Math.max(16, Math.round(WW * sc)), GH = Math.max(16, Math.round(WH * sc)), B = 16;
      const grays = [];
      const need = new Set(wanted.flat());
      for (const [i, v] of versions.entries()) {
        if (!need.has(i)) { grays.push(null); continue; }
        const cv = document.createElement('canvas'); cv.width = GW; cv.height = GH; const x = cv.getContext('2d');
        for (const [pi, pc] of v.pieces.entries()) {
          // decode at reduced size to save memory
          const m = layers[i].pieces[pi].m, f = Math.min(1, Math.hypot(m[0], m[1]) * sc * 2);
          const bmp = await createImageBitmap(pc.blob, { resizeWidth: Math.max(1, Math.round(pc.w * f)), resizeHeight: Math.max(1, Math.round(pc.h * f)), resizeQuality: 'medium' });
          x.setTransform(m[0] * sc / f, m[1] * sc / f, m[2] * sc / f, m[3] * sc / f, m[4] * sc, m[5] * sc); x.drawImage(bmp, 0, 0); bmp.close && bmp.close();
        }
        x.setTransform(1, 0, 0, 1, 0, 0);
        const d = x.getImageData(0, 0, GW, GH).data, g = new Float32Array(GW * GH), valid = new Uint8Array(GW * GH);
        let sum = 0, sum2 = 0, n = 0;
        for (let k = 0; k < GW * GH; k++) { const r = d[k * 4], gg = d[k * 4 + 1], b = d[k * 4 + 2], a = d[k * 4 + 3]; const y = 0.299 * r + 0.587 * gg + 0.114 * b; g[k] = y; if (a > 200 && !(r > 250 && gg > 250 && b > 250)) { valid[k] = 1; sum += y; sum2 += y * y; n++; } }
        const mean = sum / Math.max(1, n), sd = Math.sqrt(Math.max(1, sum2 / Math.max(1, n) - mean * mean));
        for (let k = 0; k < g.length; k++) g[k] = (g[k] - mean) / sd; // evens out brightness and contrast between dates
        grays.push({ g, valid });
      }
      const bw = Math.ceil(GW / B), bh = Math.ceil(GH / B), pairs = {};
      for (const [i, j] of wanted) {
        const A = grays[i], Bq = grays[j], out = new Uint8Array(bw * bh);
        for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
          let s = 0, n = 0;
          for (let y = by * B; y < Math.min(GH, by * B + B); y += 2) for (let x = bx * B; x < Math.min(GW, bx * B + B); x += 2) { const k = y * GW + x; if (A.valid[k] && Bq.valid[k]) { s += Math.abs(A.g[k] - Bq.g[k]); n++; } }
          out[by * bw + bx] = n > 8 ? Math.min(255, Math.round(s / n * 80)) : 0;
        }
        let bin = ''; for (let k = 0; k < out.length; k++) bin += String.fromCharCode(out[k]);
        pairs[i + '-' + j] = btoa(bin);
      }
      changes = { bw, bh, block: B / sc, pairs };
    }
    const data = { title: nm, made: new Date().toLocaleString('en-GB'), script: SCRIPT_VERSION, W: WW, H: WH, res: wres, centre: ctr, layers, changes };
    const html = viewerHtml(data);
    return writer.write(`${sub} viewer - ${stamp()}.html`, new Blob([html], { type: 'text/html' }));
  }
  function viewerHtml(data) {
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(data.title)} viewer</title>
<style>
:root{--bg:#111;--panel:#1e1e1e;--fg:#eee;--mut:#aaa;--acc:#4aa3ff}
html,body{margin:0;height:100%;background:var(--bg);color:var(--fg);font:13px/1.4 system-ui,Segoe UI,sans-serif;overflow:hidden}
#map{position:absolute;inset:0;cursor:grab;overflow:hidden}#map.drag{cursor:grabbing}
#world{position:absolute;left:0;top:0;transform-origin:0 0}
#world img{position:absolute;left:0;top:0;transform-origin:0 0;image-rendering:auto;user-select:none;-webkit-user-drag:none}
#chg{position:absolute;left:0;top:0;transform-origin:0 0;pointer-events:none}
#ui{position:absolute;top:10px;left:10px;width:300px;background:var(--panel);border-radius:8px;padding:10px;box-shadow:0 4px 16px #0008;display:grid;gap:7px;max-height:calc(100% - 40px);overflow:auto}
#ui h1{font-size:15px;margin:0}#ui label{color:var(--mut);font-size:12px;display:block}#ui select,#ui input[type=range]{width:100%}
#ui button{font:inherit;background:#333;color:var(--fg);border:1px solid #555;border-radius:5px;padding:3px 8px;cursor:pointer}
#list div{padding:3px 6px;border-radius:4px;cursor:pointer}#list div:hover{background:#333}
#scale{position:absolute;bottom:12px;right:12px;background:#000a;padding:3px 8px;border-radius:4px}
.mut{color:var(--mut);font-size:12px}
</style></head><body><div id="map"><div id="world"></div><canvas id="chg"></canvas></div>
<div id="ui"><h1>${esc(data.title)}</h1><div class="mut">Made ${esc(data.made)} · Map Area Grabber ${esc(data.script)} · drag to move, wheel to zoom</div>
<div><label>Base date</label><select id="base"></select></div>
<div id="ovw"><label>Compare with (on top)</label><select id="ov"></select><label>Opacity of the top date: <span id="opv">50</span>%</label><input id="op" type="range" min="0" max="100" value="50"></div>
<div id="chw"><label><input type="checkbox" id="showc" checked> Mark changes between the two dates</label><label>Sensitivity (lower = only big changes)</label><input id="sens" type="range" min="1" max="100" value="45"><div id="cnt" class="mut"></div><div id="list"></div></div>
<button id="fit">Fit whole area</button></div><div id="scale"></div>
<script>
const D=${JSON.stringify(data)};
const map=document.getElementById('map'),world=document.getElementById('world'),chg=document.getElementById('chg');
let z=1,tx=0,ty=0;const imgs=D.layers.map((L,i)=>{const g=document.createElement('div');g.style.position='absolute';g.style.display='none';L.pieces.forEach(P=>{const im=new Image();im.src=encodeURI(P.file).replace(/#/g,'%23');im.style.transform='matrix('+P.m.join(',')+')';im.style.width=P.w+'px';im.style.height=P.h+'px';im.draggable=false;g.appendChild(im);});world.appendChild(g);return g;});
const base=document.getElementById('base'),ov=document.getElementById('ov');
D.layers.forEach((L,i)=>{base.add(new Option(L.label,i));ov.add(new Option(L.label,i));});
ov.add(new Option('(none)',-1));base.value=D.layers.length-1;ov.value=D.layers.length>1?D.layers.length-2:-1;
if(D.layers.length<2){document.getElementById('ovw').style.display='none';document.getElementById('chw').style.display='none';}
if(!D.changes)document.getElementById('chw').style.display='none';
function apply(){world.style.transform='translate('+tx+'px,'+ty+'px) scale('+z+')';chg.style.transform=world.style.transform;
 const m=1/z*100,mpp=D.res/z;let len=100*mpp,nice=[1,2,5,10,20,50,100,200,500,1000,2000,5000,10000].find(v=>v>=len*0.6)||len;document.getElementById('scale').textContent=(nice>=1000?nice/1000+' km':nice+' m')+' ≈ '+Math.round(nice/mpp)+' px · 1:'+Math.round(mpp/0.000264583).toLocaleString()+' on screen';}
function layersUpd(){const b=+base.value,o=+ov.value,op=+document.getElementById('op').value/100;document.getElementById('opv').textContent=Math.round(op*100);
 imgs.forEach((im,i)=>{im.style.display=(i===b||i===o)?'':'none';im.style.zIndex=i===o?2:1;im.style.opacity=i===o?op:1;});drawChanges();}
function pairData(){const b=+base.value,o=+ov.value;if(!D.changes||o<0||b===o)return null;const i=Math.min(b,o),j=Math.max(b,o);if(!D.changes.pairs[i+'-'+j]){document.getElementById('cnt').textContent='Changes were not compared for these two dates. Compared pairs: '+Object.keys(D.changes.pairs).map(k=>k.split('-').map(n=>D.layers[n].label).join(' ↔ ')).join('; ');return null;}const s=atob(D.changes.pairs[i+'-'+j]);const a=new Uint8Array(s.length);for(let k=0;k<s.length;k++)a[k]=s.charCodeAt(k);return a;}
function drawChanges(){const C=D.changes;const list=document.getElementById('list');list.innerHTML='';document.getElementById('cnt').textContent='';if(!D.changes)return;
 const ctx=chg.getContext('2d');if(!C){return;}chg.width=C.bw;chg.height=C.bh;chg.style.width=(C.bw*C.block)+'px';chg.style.height=(C.bh*C.block)+'px';chg.style.imageRendering='pixelated';ctx.clearRect(0,0,C.bw,C.bh);
 const a=pairData();if(!a||!document.getElementById('showc').checked)return;
 const sens=+document.getElementById('sens').value,thr=255-sens*2.3;const hit=new Uint8Array(a.length);
 const img=ctx.createImageData(C.bw,C.bh);for(let k=0;k<a.length;k++){if(a[k]>thr){hit[k]=1;img.data[k*4]=255;img.data[k*4+1]=30;img.data[k*4+2]=30;img.data[k*4+3]=Math.min(200,90+(a[k]-thr)*3);}}ctx.putImageData(img,0,0);
 // group touching blocks into change areas
 const seen=new Uint8Array(a.length),areas=[];for(let k=0;k<a.length;k++){if(!hit[k]||seen[k])continue;let q=[k],n=0,x0=1e9,y0=1e9,x1=-1,y1=-1,sc=0;seen[k]=1;while(q.length){const c=q.pop();n++;sc+=a[c];const x=c%C.bw,y=(c/C.bw)|0;x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y);for(const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1]]){const X=x+dx,Y=y+dy;if(X<0||Y<0||X>=C.bw||Y>=C.bh)continue;const c2=Y*C.bw+X;if(hit[c2]&&!seen[c2]){seen[c2]=1;q.push(c2);}}}if(n>=2)areas.push({n,sc,x0,y0,x1,y1});}
 areas.sort((p,q)=>q.sc-p.sc);document.getElementById('cnt').textContent=areas.length+' changed areas (red). Click one to zoom to it:';
 areas.slice(0,40).forEach((r,i)=>{const d=document.createElement('div');const mA=(r.n*C.block*C.block*D.res*D.res);d.textContent=(i+1)+'. about '+(mA>=10000?(mA/10000).toFixed(1)+' ha':Math.round(mA)+' m²');d.onclick=()=>zoomTo(r.x0*C.block,r.y0*C.block,(r.x1+1)*C.block,(r.y1+1)*C.block);list.appendChild(d);});}
function zoomTo(x0,y0,x1,y1){const W=map.clientWidth,H=map.clientHeight,pad=1.6;z=Math.min(W/((x1-x0)*pad),H/((y1-y0)*pad));z=Math.min(z,8);tx=W/2-(x0+x1)/2*z;ty=H/2-(y0+y1)/2*z;apply();}
function fit(){zoomTo(0,0,D.W,D.H);}
let drag=null;map.addEventListener('pointerdown',e=>{drag=[e.clientX-tx,e.clientY-ty];map.classList.add('drag');map.setPointerCapture(e.pointerId);});
map.addEventListener('pointermove',e=>{if(drag){tx=e.clientX-drag[0];ty=e.clientY-drag[1];apply();}});
map.addEventListener('pointerup',()=>{drag=null;map.classList.remove('drag');});
map.addEventListener('wheel',e=>{e.preventDefault();const f=Math.exp(-e.deltaY*0.0015),nz=Math.max(0.02,Math.min(16,z*f));const r=map.getBoundingClientRect(),mx=e.clientX-r.left,my=e.clientY-r.top;tx=mx-(mx-tx)*nz/z;ty=my-(my-ty)*nz/z;z=nz;apply();},{passive:false});
for(const id of ['base','ov','op','showc','sens'])document.getElementById(id).addEventListener('input',layersUpd);
document.getElementById('fit').onclick=fit;fit();layersUpd();
<\/script></body></html>`;
  }

  // ------------------------------------------------------------------ all dates (history of satellite imagery)
  // Source: Esri World Imagery Wayback, an archive of every World Imagery release since 2014 (free, public).
  const WAYBACK_CONFIG = 'https://s3-us-west-2.amazonaws.com/config.maptiles.arcgis.com/waybackconfig.json';
  const WAYBACK_TILEMAP = 'https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tilemap';
  async function waybackVersions(lon, lat, say) {
    const cfg = await httpJson(WAYBACK_CONFIG);
    const rels = Object.entries(cfg).map(([k, v]) => ({ num: +k, title: v.itemTitle, url: v.itemURL, meta: v.metadataLayerUrl, relDate: (/(\d{4}-\d\d-\d\d)/.exec(v.itemTitle || '') || [])[1] || '' }))
      .filter(r => r.url).sort((a, b) => b.relDate.localeCompare(a.relDate));
    const z = 17, n = 2 ** z, x = Math.floor((lon + 180) / 360 * n), y = Math.floor((1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * n);
    const found = [];
    // Walk from newest to oldest. The tilemap says which release really supplies this spot,
    // so releases that only repeat older photos are skipped.
    let i = 0;
    while (i < rels.length) {
      say(`Checking imagery history… ${found.length} different dates found`);
      let eff = rels[i];
      try {
        const t = await httpJson(`${WAYBACK_TILEMAP}/${rels[i].num}/${z}/${y}/${x}`);
        if (!t.data || !t.data[0]) break; // no older imagery here
        if (t.select && t.select[0]) eff = rels.find(r => r.num === t.select[0]) || eff;
      } catch (e) { /* tilemap unavailable: keep every release */ }
      if (!found.includes(eff)) found.push(eff);
      const k = rels.indexOf(eff); i = Math.max(i, k) + 1;
    }
    // capture date and provider for each version, from its metadata layer
    for (const r of found) {
      say(`Reading capture dates… ${found.indexOf(r) + 1}/${found.length}`);
      r.capture = null;
      if (!r.meta) continue;
      for (const layer of [23 - 17, 23 - 18, 23 - 19, 23 - 16, 23 - 15, 0, 1, 2, 3, 4, 5]) {
        try {
          const q = await httpJson(`${r.meta.replace(/\/+$/, '')}/${layer}/query?geometry=${lon},${lat}&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&returnGeometry=false&f=json`);
          const a = q.features && q.features[0] && q.features[0].attributes;
          if (a) {
            const d = a.SRC_DATE2 || a.SRC_DATE;
            r.capture = { date: typeof d === 'number' ? new Date(d).toISOString().slice(0, 10) : String(d || '').replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3'), provider: a.NICE_DESC || a.SRC_DESC || '', res: a.SAMP_RES || a.SRC_RES || null, acc: a.SRC_ACC || null };
            break;
          }
        } catch (e) { /* try next layer */ }
      }
    }
    return found.map(r => {
      const src = xyzSource(r.url.replace('{level}', '{z}').replace('{row}', '{y}').replace('{col}', '{x}'), 'Esri Wayback ' + r.relDate, { maxZoom: 21 });
      src.id = 'wayback:' + r.num; src.wayback = r;
      src.label = (r.capture && r.capture.date ? 'Photo ' + r.capture.date : 'Release ' + r.relDate) + (r.capture && r.capture.provider ? ' · ' + r.capture.provider : '') + (r.capture && r.capture.res ? ' · ' + r.capture.res + ' m' : '');
      return src;
    });
  }
  // Date picker with filters: year range, minimum months apart, maximum number. items: [{label, date}]
  async function pickVersions(items, intro) {
      items.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      const boxes = items.map(it => { const c = el('input', { type: 'checkbox' }); c.checked = true; return c; });
      // filters: date range, minimum gap, how many
      const years = items.map(it => +String(it.date).slice(0, 4)).filter(Boolean);
      const f = store.get('mag_datefilter', {});
      const fFrom = el('input', { type: 'number', value: f.from || Math.min(...years), style: 'width:80px' });
      const fTo = el('input', { type: 'number', value: f.to || Math.max(...years), style: 'width:80px' });
      const fGap = el('input', { type: 'number', value: f.gap ?? 12, min: 0, style: 'width:60px' });
      const fMax = el('input', { type: 'number', value: f.max || 10, min: 1, style: 'width:60px' });
      const count = el('div', { class: 'muted' });
      const toMonths = d => { const m = /^(\d{4})(?:-(\d\d))?/.exec(String(d)); return m ? +m[1] * 12 + (+(m[2] || 6) - 1) : null; };
      const apply = () => {
        const from = +fFrom.value * 12, to = +fTo.value * 12 + 11, gap = Math.max(0, +fGap.value || 0), max = Math.max(1, +fMax.value || 1);
        let keep = []; let last = null;
        items.forEach((it, i) => { const m = toMonths(it.date); if (m === null || m < from || m > to) return; if (last !== null && last - m < gap) return; keep.push(i); last = m; });
        if (keep.length > max) { const step = (keep.length - 1) / (max - 1 || 1); keep = max === 1 ? [keep[0]] : Array.from({ length: max }, (_, k) => keep[Math.round(k * step)]); }
        boxes.forEach((b, i) => { b.checked = keep.includes(i); });
        count.textContent = `${keep.length} of ${items.length} versions checked. You can still tick or untick any of them.`;
        store.set('mag_datefilter', { from: +fFrom.value, to: +fTo.value, gap: +fGap.value, max: +fMax.value });
      };
      for (const i of [fFrom, fTo, fGap, fMax]) i.addEventListener('input', apply);
      apply();
      const go = await modal('Versions of this area by date', [
        el('div', { class: 'muted' }, intro),
        el('div', { class: 'row', style: 'align-items:center;margin:6px 0' }, 'From year ', fFrom, ' to ', fTo, ' · at least ', fGap, ' months apart · at most ', fMax, ' versions'),
        count,
        ...items.map((it, i) => el('div', { class: 'it' }, el('label', {}, boxes[i], ' ', it.label)))], [['Cancel', false], ['Download checked', true]]);
      if (!go) return null;
      return items.filter((_, i) => boxes[i].checked);
  }
  async function runAllDates() {
    if (state.busy) return;
    if (!state.sel) { await modal('All dates', [el('div', {}, 'Select an area first (or reload a saved area).')], [['OK', null]]); return; }
    state.busy = true; ui.prog.style.display = ''; ui.prog.value = 0; state.lastRun = 'alldates';
    try {
      const say = t => { ui.msg.textContent = t; };
      let versions = [];
      try { versions = await waybackVersions(state.sel.center[0], state.sel.center[1], say); } catch (e) { await problem('The Esri Wayback photo archive could not be read. If you continue, only this site\'s dated layers are offered.', { error: e.message }); }
      if (versions.length && versions.every(v => !v.wayback.capture)) await problem('The Esri archive was found, but no capture dates could be read for this spot. Versions will be named by release date instead.', { metadataUrl: versions[0].wayback.meta });
      // dated layers on this page (e.g. DLS 1963, 1993, 2019)
      const dated = state.sources.filter(s => /(18|19|20)\d\d/.test(s.name));
      const items = [...dated.map(s => ({ src: s, label: s.name + ' (this site)', date: (/(18|19|20)\d\d/.exec(s.name) || [''])[0] })),
        ...versions.map(s => ({ src: s, label: s.label + ' (Esri Wayback, release ' + s.wayback.relDate + ')', date: (s.wayback.capture && s.wayback.capture.date) || s.wayback.relDate }))];
      say(`${items.length} dated versions found.`);
      if (!items.length) return;
      const chosen = await pickVersions(items, 'Each checked version is downloaded at the most detail it has for that date, into the map\'s subfolder. Releases that only repeat the same photo are already left out.');
      if (!chosen) return;
      const { nm, sub, writer } = await prepareWriter();
      const series = [];
      const summary = [`# ${nm}: all dates`, '', `Made ${new Date().toLocaleString('en-GB')} with Map Area Grabber ${SCRIPT_VERSION}. Area centre ${state.sel.center[1].toFixed(6)}, ${state.sel.center[0].toFixed(6)}.`, '', '| Photo date | Source | Detail | Files |', '| --- | --- | --- | --- |'];
      for (let i = 0; i < chosen.length; i++) {
        const it = chosen[i], w = it.src.wayback;
        say(`Version ${i + 1} of ${chosen.length}: ${it.label}`);
        const extra = w ? ['## Date', `- Photo taken: ${(w.capture && w.capture.date) || 'unconfirmed'}`, `- Provider / sensor: ${(w.capture && w.capture.provider) || 'unconfirmed'}`, w.capture && w.capture.res ? `- Stated resolution: ${w.capture.res} m` : '', `- Esri Wayback release: ${w.title} (number ${w.num})`, ''].filter(Boolean).join('\n') + '\n'
          : `## Date\n- Layer date (from its name): ${it.date}\n`;
        try {
          const r = await fetchAndSave(it.src, writer, nm, `${sub} as on ${it.date || 'unknown date'} - ${stamp()}`, 1, null, extra);
          series.push({ label: it.date + ' · ' + (w ? 'Esri' : it.src.name), date: it.date, pieces: r.pieces, plan: r.plan });
          summary.push(`| ${it.date} | ${it.label.replace(/\|/g, '/')} | ${r.plan.level}, ${fmt(r.plan.W)}×${fmt(r.plan.H)} px | ${r.files.concat(r.mdName).join(', ')} |`);
        } catch (e) { summary.push(`| ${it.date} | ${it.label.replace(/\|/g, '/')} | failed | ${e.message.replace(/\|/g, '/')} |`); }
        ui.prog.value = (i + 1) / chosen.length;
      }
      let viewer = null; try { viewer = await buildViewer(writer, nm, sub, series); } catch (e) { await problem('Making the offline viewer page failed: ' + e.message, {}, false).catch(() => { }); }
      if (viewer) summary.push('', `Viewer page: ${viewer}`);
      const sm = await writer.write(`${sub} all dates - ${stamp()}.md`, new Blob([summary.join('\n') + '\n'], { type: 'text/markdown' }));
      say(`Done: ${chosen.length} versions saved in ${writer.label}. Overview: ${sm}`);
    } catch (e) { ui.msg.textContent = 'Stopped: ' + e.message; if (!(e instanceof Stop) && e.message !== 'Cancelled' && !/^Cancelled/.test(e.message)) problem('The download stopped with an error: ' + e.message, { stack: String(e.stack || '').slice(0, 800) }, false).catch(() => { }); console.error(e); }
    finally { state.busy = false; }
  }

  function drawGpxOn(ctx, plan, src, ox, oy) {
    const toPx = (lon, lat) => { const [x, y] = fromLonLat(plan.crs, lon, lat); return [(x - plan.bbox.xmin) / plan.res - ox, (plan.bbox.ymax - y) / plan.res - oy]; };
    ctx.save(); ctx.strokeStyle = 'rgba(0,80,255,.85)'; ctx.lineWidth = Math.max(3, Math.round(plan.W / 2500)); ctx.lineJoin = ctx.lineCap = 'round';
    ctx.beginPath(); state.gpx.points.forEach((p, i) => { const [x, y] = toPx(p[0], p[1]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); ctx.stroke();
    ctx.fillStyle = '#d00'; for (const w of state.gpx.wpts) { const [x, y] = toPx(w.lon, w.lat); ctx.beginPath(); ctx.arc(x, y, ctx.lineWidth * 2, 0, 7); ctx.fill(); }
    ctx.restore();
  }

  // ------------------------------------------------------------------ start
  async function boot() {
    if (window.top !== window.self) return; // not inside frames
    buildPanel();
    GM_registerMenuCommand('Testing mode on / off', () => setTesting(!T.on));
    if (T.on) startTest(testForPage());
    dbg('start', `Map Area Grabber ${SCRIPT_VERSION} on ${location.href}`);
    GM_registerMenuCommand('Show / hide panel', () => { const p = document.getElementById('mag-panel'); p.style.display = p.style.display === 'none' ? '' : 'none'; });
    for (let i = 0; i < 60 && !state.view; i++) { state.view = await detectView(); if (!state.view) await sleep(1000); }
    if (!state.view) { ui.status.textContent = 'No supported map found on this page. Open the map view and reload.'; emit('map', 'none found');
      problem('No map found on this page after 60 seconds.', { canvases: [...document.querySelectorAll('canvas')].map(c => (c.id || c.className || 'canvas') + ' ' + c.width + 'x' + c.height).slice(0, 5), images: document.images.length, globals: ['L', 'ol', 'require', 'angular', 'maplibregl', 'mapboxgl', 'gmap'].filter(k => W[k]) }, false).catch(() => { }); return; }
    // site-specific expectations
    const expects = { 'eservices.dls.moi.gov.cy': 'ArcGIS JS 3.x', 'www.gpsvisualizer.com': 'Leaflet', 'gpsvisualizer.com': 'Leaflet' };
    const expect = expects[location.hostname];
    if (expect && state.view.kind !== expect) await problem(`Expected the map type "${expect}" on this site but found "${state.view.kind}". The site may have changed.`).catch(() => { });
    emit('map', state.view.kind);
    ui.status.textContent = 'Map found: ' + state.view.kind + (state.view.note ? '. ' + state.view.note : '');
    await loadSources();
    setInterval(redraw, 150);
    await showLog(true);
    if (!state.sel || !state.gpx) await askGpx(true);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 1500)); else setTimeout(boot, 1500);
})();
