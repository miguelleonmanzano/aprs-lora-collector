// SPDX-License-Identifier: CC-BY-NC-4.0
// Copyright (c) 2026 miguelleonmanzano — APRS LoRa Collector
// CC BY-NC 4.0: non-commercial use only; attribution required. See LICENSE.
(function () {
  'use strict';

  var CFG = window.APRS_CONFIG || {};
  var map = L.map('map', { zoomControl: true, preferCanvas: false })
    .setView([CFG.rxLat != null ? CFG.rxLat : 38.99,
              CFG.rxLon != null ? CFG.rxLon : -1.85], 9);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap'
  }).addTo(map);

  var linkLayer = L.layerGroup().addTo(map);
  var rxLayer = L.layerGroup().addTo(map);
  var routeLayer = L.layerGroup().addTo(map);
  var moveLayer = L.layerGroup().addTo(map);
  var nodeLayer = L.layerGroup().addTo(map);
  var bloomLayer = L.layerGroup().addTo(map);
  var trackLayer = L.layerGroup().addTo(map);
  var pulseLayer = L.layerGroup().addTo(map);   // 3 s live-style frame in tracker view

  var nodes = new Map();        // live model: callsign -> data
  var links = new Map();        // live model: key -> edge
  var markers = new Map();      // callsign -> L.circleMarker (persistent)
  var lines = new Map();        // key -> L.polyline (persistent)
  var digiSet = new Set();
  var routeLines = [];          // {poly, ts}
  var maxAge = 60000;           // routes expire after 60 s in history modes
  var labelTimers = new Map();  // callsign -> timeout
  var clusters = new Map();     // locKey -> cluster object
  var tracks = new Map();       // callsign -> {layers, km, points}
  var searchQuery = '';         // lowercase callsign/comment filter
  var focusMode = false;        // true when the map shows one callsign's ego network
  var focusCall = null;         // focused callsign (uppercase)
  var focusDebounce = null;
  var focusFitPending = false;  // auto-fit only on entering focus / changing range, not on refresh
  var knownCalls = new Set();   // callsigns seen in graph loads, for focus matching
  var liveFrames = [];          // frame currently shown in live view
  var liveQueue = [];           // pending frames waiting to be shown
  var liveShowing = false;      // true while a frame is held on screen
  var lastLiveFrame = null;     // most recent frame received
  var liveHoldMs = 4000;        // minimum display time per frame
  var liveTimer = null;

  var totalFrames = 0;
  var lastId = 0;
  var lastFrameTs = 0;
  var fitted = false;
  var fitPts = null;            // last auto-zoom bounds, reused when layout changes
  var FIT_OPTS = { padding: [40, 40], maxZoom: 16 }; // generous margin keeps labels visible; a bit more zoom for routes
  var mode = 'live';
  var es = null;
  var RX_ID = 'SDR';
  var RX_LAT = 38.9865;
  var RX_LON = -1.857;
  var RX_LABEL = 'EA5KGJ · Albacete';

  function nodeRadius(count) {
    return 5 + Math.min(8, Math.log2(1 + count) * 2);
  }

  // trackers (SSID 0-10 + observed movement, digis included): same visual weight as stations, but an arrow
  // (movement symbol) instead of a circle
  var TRACKER_SCALE = 2.3;   // tracker star noticeably larger than a station dot
  function trackerSize(r) { return Math.round(r * 2 * TRACKER_SCALE); }
  function trackerIcon(size, color) {
    return L.divIcon({
      className: 'tracker-icon',
      html: '<svg viewBox="0 0 24 24" width="' + size + '" height="' + size + '">' +
        '<path d="M12 1.8 L14.9 8.4 L22 9.2 L16.7 14 L18.2 21.2 L12 17.4 L5.8 21.2 L7.3 14 L2 9.2 L9.1 8.4 Z" fill="' + color + '" fill-opacity="0.9" stroke="' + color + '" stroke-width="1"/>' +
        '<text x="12" y="16.2" text-anchor="middle" font-size="11.5" font-weight="800" fill="#0b1220" font-family="Arial,sans-serif">T</text></svg>',
      iconSize: [size, size], iconAnchor: [size / 2, size / 2]
    });
  }
  function makeTrackerMarker(latlng, r, color) {
    var size = trackerSize(r);
    return L.marker(latlng, { icon: trackerIcon(size, color), keyboard: false });
  }

  // ----- tracker movement trail: single distinct color + a dot per past position -----
  var trackCache = {};
  var trackGen = 0;
  var trackers24On = false;
  var trackerFocus = null;      // callsign isolated in the tracker 24h view (null = all)
  // Vivid, high-contrast palette for tracker trails, readable on the light OSM map.
  // Ordered so the first colors are maximally distinct; each active tracker gets its
  // own color by its position in the (sorted) tracker list, so no two trails match.
  var TRAIL_PALETTE = [
    '#e6194b', '#4363d8', '#00a651', '#f58231', '#911eb4', '#009999',
    '#e7298a', '#9a6324', '#000075', '#808000', '#e6ab02', '#7570b3',
    '#800000', '#469990', '#6a3d9a', '#ff69b4'
  ];
  var TRAIL_CASING = '#0b1220';   // dark outline so the colored line pops on the map
  function trailColor(call) {
    var i = trackersList ? trackersList.indexOf(call) : -1;
    if (i < 0) {
      var h = 0;
      for (var k = 0; k < call.length; k++) h = (h * 31 + call.charCodeAt(k)) >>> 0;
      i = h;
    }
    return TRAIL_PALETTE[i % TRAIL_PALETTE.length];
  }
  var TRAIL_MIN_KM = 0.03;    // ignore GPS jitter: dots closer than ~30 m are dropped
  var TRAIL_STILL_KM = 0.1;   // moved <= 100 m: show only the last position
  function distKm(a, b) {
    var dLat = (b.lat - a.lat) * Math.PI / 180;
    var dLon = (b.lon - a.lon) * Math.PI / 180;
    var x = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(x)));
  }
  // info card for a tracker point (tracker 24h view): position, time and who
  // received/repeated that frame from the device
  function trackerInfoHtml(call, p, isLast) {
    var pos = Number(p.lat).toFixed(5) + ', ' + Number(p.lon).toFixed(5);
    var when = p.ts ? new Date(p.ts * 1000).toLocaleString() : '—';
    var recv = (p.via && p.via.length)
      ? 'Repetido por ' + esc(p.via.join(', ')) + ' → SDR ' + esc(RX_LABEL)
      : 'Recibido en directo por el SDR ' + esc(RX_LABEL);
    var html = '<div class="ti-call">' + esc(call) + '<span class="ti-tag">tracker</span></div>' +
      '<div class="ti-row"><span>' + (isLast ? 'Última posición' : 'Posición') + '</span><b>' + pos + '</b></div>' +
      '<div class="ti-row"><span>Hora</span><b>' + esc(when) + '</b></div>';
    if (p.altitude != null) html += '<div class="ti-row"><span>Altitud</span><b>' + Math.round(p.altitude) + ' m</b></div>';
    html += '<div class="ti-recv">' + recv + '</div>';
    return html;
  }
  // hover info on the tracker star and on every trail dot: last position, time
  // and who received the frame. Shown on mouseover (no click needed), below the
  // point so it does not overlap the permanent callsign label above it.
  var trackerHoverTip = null;
  var trackerHoverOwner = null;
  function hideTrackerHover(owner) {
    if (owner && trackerHoverOwner !== owner) return;   // a newer point already took over
    if (trackerHoverTip) map.removeLayer(trackerHoverTip);
    trackerHoverTip = null;
    trackerHoverOwner = null;
  }
  function bindViaHover(layer, p, call, isLast) {
    if (!layer) return;
    layer.__viaPoint = p;
    layer.__viaCall = call;
    layer.__viaLast = !!isLast;
    if (layer.__viaBound) return;
    layer.__viaBound = true;
    layer.on('mouseover', function () {
      var q = layer.__viaPoint;
      if (!q || !trackers24On) return;
      hideTrackerHover();
      trackerHoverOwner = layer;
      trackerHoverTip = L.tooltip({ direction: 'bottom', className: 'tracker-info', offset: [0, 12], opacity: 1, interactive: false })
        .setContent(trackerInfoHtml(layer.__viaCall, q, layer.__viaLast))
        .setLatLng([q.lat, q.lon])
        .addTo(map);
    });
    layer.on('mouseout', function () { hideTrackerHover(layer); });
  }
  // star+T with the tracker's callsign label (or reuse the live view marker)
  function drawTrackerStar(p, layer, call) {
    var m = markers.get(call);
    if (!m) {
      m = makeTrackerMarker([p.lat, p.lon], 9, trailColor(call)).addTo(layer);
      m.on('click', function () { toggleTrackerFocus(call); });
    }
    // the same marker is reused by the live view, so keep it on the map, at
    // the newest position and with a fresh time label every time we redraw
    if (!map.hasLayer(m)) m.addTo(layer);
    m.setLatLng([p.lat, p.lon]);
    var lbl = trackerLabelText(call, p.ts);
    var tt = m.getTooltip();
    if (!tt || tt.getContent() !== lbl) {
      m.bindTooltip(lbl, { permanent: true, direction: 'top', className: 'nodelabel', offset: [0, -10], opacity: 1 });
    }
    // keep the shared live model in sync, or the next render() would put the
    // marker back at the position on the first page load
    var n = nodes.get(call);
    if (n) { n.lat = p.lat; n.lon = p.lon; if (p.ts > (n.last_ts || 0)) n.last_ts = p.ts; }
    bindViaHover(m, p, call, true);
    return m;
  }
  function drawTrail(points, layer, call) {
    if (!points || !points.length) return;
    var clean = [];
    points.forEach(function (p) {
      if (!clean.length) { clean.push(p); return; }
      if (distKm(clean[clean.length - 1], p) >= TRAIL_MIN_KM) clean.push(p);
    });
    // always keep the last position (the tracker's current spot)
    if (clean.length && clean[clean.length - 1] !== points[points.length - 1]) {
      clean.push(points[points.length - 1]);
    }
    points = clean;
    var moved = 0;
    for (var i = 1; i < points.length; i++) {
      var d = distKm(points[0], points[i]);
      if (d > moved) moved = d;
    }
    // stationary tracker: only the last position it sent, no trail
    if (points.length < 2 || moved <= TRAIL_STILL_KM) {
      drawTrackerStar(points[points.length - 1], layer, call);
      return;
    }
    var col = trailColor(call);
    var latlngs = points.map(function (p) { return [p.lat, p.lon]; });
    // dark casing under the colored line so the trail stands out on the map
    L.polyline(latlngs, { color: TRAIL_CASING, weight: 6.5, opacity: 0.85, interactive: false }).addTo(layer);
    L.polyline(latlngs, { color: col, weight: 3.5, opacity: 1, interactive: false }).addTo(layer);
    points.forEach(function (p, i) {
      if (i === points.length - 1) return;   // last position is the tracker's star+T marker
      var dot = L.circleMarker([p.lat, p.lon], {
        radius: 4.5, color: TRAIL_CASING, weight: 1.5, fillColor: col, fillOpacity: 1
      }).addTo(layer);
      bindViaHover(dot, p, call, false);
    });
    drawTrackerStar(points[points.length - 1], layer, call);
  }
  var trackersList = null;
  var trackerSet = new Set();
  var trackersListAt = 0;
  var trackersRefreshTimer = null;
  function startTrackersRefresh() {
    if (trackersRefreshTimer) return;
    // the 24h view is driven by trails, not by the live stream, so poll the
    // stored track periodically to show positions received after opening it
    trackersRefreshTimer = setInterval(function () {
      if (!trackers24On) { stopTrackersRefresh(); return; }
      if (trackerHoverTip) return;   // don't pull the tooltip from under the mouse
      updateTrackerTracks();
    }, 20000);
  }
  function stopTrackersRefresh() {
    if (trackersRefreshTimer) { clearInterval(trackersRefreshTimer); trackersRefreshTimer = null; }
  }
  function updateTrackerTracks() {
    hideTrackerHover();
    if (!trackers24On) { moveLayer.clearLayers(); stopTrackersRefresh(); return; }
    startTrackersRefresh();
    var gen = ++trackGen;
    var now = Date.now();
    function drawFor(calls) {
      if (trackerFocus) calls = [trackerFocus];
      var pending = [];
      calls.forEach(function (call) {
        var key = call + '|trk24';
        var c = trackCache[key];
        if (c && (Date.now() - c.at) < 10000) return;   // fresh enough
        pending.push(fetch('api/track?callsign=' + encodeURIComponent(call) + '&range=day')
          .then(function (r) { return r.json(); })
          .then(function (d) { trackCache[key] = { at: Date.now(), pts: d.points || [] }; })
          .catch(function () { }));
      });
      // replace the drawn trails only once every track is here, so the map
      // does not blink on each refresh
      Promise.all(pending).then(function () {
        if (gen !== trackGen || !trackers24On) return;
        hideTrackerHover();
        moveLayer.clearLayers();
        calls.forEach(function (call) {
          var c = trackCache[call + '|trk24'];
          if (c) drawTrail(c.pts, moveLayer, call);
        });
      });
    }
    if (trackersList && (now - trackersListAt) < 60000) { drawFor(trackersList); return; }
    fetch('api/trackers')
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var prevKey = (trackersList || []).join(',');
        trackersList = d.trackers || [];
        trackerSet = new Set(trackersList);
        trackersListAt = Date.now();
        // if the isolated tracker is no longer active in the last 24h, return to the full view
        if (trackerFocus && trackersList.indexOf(trackerFocus) < 0) {
          trackerFocus = null;
          hideTrackerInfo();
        }
        if (gen === trackGen) drawFor(trackersList);
        // map + frame panel only show trackers while the 24h view is active
        if (trackers24On && prevKey !== trackersList.join(',')) {
          refreshRecentPanel();
          renderLive();
          if (!trackerFocus) fitLive();
        }
      })
      .catch(function () { });
  }

  // ----- tracker 24h: isolate one tracker on click -----
  // Clicking a star keeps only that station on screen (its trail + star) and shows
  // its info card in the side panel. Clicking it again, the map background or the
  // "ver todos" button returns to the full tracker view.
  function toggleTrackerFocus(call) {
    if (!trackers24On || !call) return;
    trackerFocus = (trackerFocus === call) ? null : call;
    applyTrackerFocus();
  }
  function applyTrackerFocus() {
    if (!trackers24On) { trackerFocus = null; return; }
    clearTrackerPulse();
    renderLive();            // render() isolates the node and redraws its trail
    refreshRecentPanel();
    if (trackerFocus) {
      showTrackerInfo(trackerFocus);
      fitTrackerFocus();
      setTimeout(function () { if (trackerFocus) fitTrackerFocus(); }, 1200);
    } else {
      hideTrackerInfo();
      fitTrackers();
    }
  }
  function fitTrackerFocus() {
    if (!trackerFocus) return;
    var t = trackCache[trackerFocus + '|trk24'];
    var pts = [];
    if (t && t.pts) t.pts.forEach(function (p) { if (p.lat != null && p.lon != null) pts.push([p.lat, p.lon]); });
    if (!pts.length) return;
    fitPts = pts;
    try { map.fitBounds(pts, FIT_OPTS); } catch (e) { }
  }
  function showTrackerInfo(call) {
    var fl = $('#frames-list'), si = $('#station-info'), pt = $('#panel-title'), pc = $('#panel-count');
    if (fl) fl.hidden = true;
    if (si) { si.hidden = false; si.innerHTML = '<p class="muted">Cargando…</p>'; }
    if (pt) pt.textContent = call;
    if (pc) pc.textContent = '';
    fetch('api/station?callsign=' + encodeURIComponent(call) + '&range=day')
      .then(function (r) { return r.json(); })
      .then(function (d) { if (trackerFocus === call) renderTrackerFocusInfo(d); })
      .catch(function () { });
  }
  function hideTrackerInfo() {
    var fl = $('#frames-list'), si = $('#station-info'), pt = $('#panel-title');
    if (si) si.hidden = true;
    if (fl) fl.hidden = false;
    if (pt) pt.textContent = 'Tramas recientes';
  }
  function renderTrackerFocusInfo(d) {
    var si = $('#station-info'); if (!si) return;
    if (!d || d.error || !d.callsign) { si.innerHTML = '<p class="muted">Sin datos de esta estación.</p>'; return; }
    var html = '<div class="si-call">' + esc(d.callsign) + '<span class="si-range">tracker 24 h</span></div>';
    html += '<button class="trk-back" id="trk-focus-back">← Ver todos los trackers</button>';
    html += '<div class="si-row"><span class="k">Última vez</span><span class="v">' + esc(fmtTs(d.last_ts)) + ' (' + esc(agoTxt(d.last_ts, d.now)) + ')</span></div>';
    html += '<div class="si-row"><span class="k">Hora</span><span class="v">' + esc(fmtHMS(d.last_ts)) + '</span></div>';
    if (d.lat != null && d.lon != null) {
      html += '<div class="si-row"><span class="k">Posición</span><span class="v">' + Number(d.lat).toFixed(5) + ', ' + Number(d.lon).toFixed(5) + '</span></div>';
    }
    html += '<div class="si-row"><span class="k">Tramas (24 h)</span><span class="v">' + (d.frames || 0) + '</span></div>';
    if (d.comment) html += '<div class="si-status">' + esc(d.comment) + '</div>';
    if (d.contacts && d.contacts.length) {
      html += '<div class="si-title">Repetido por</div>';
      d.contacts.forEach(function (c) {
        html += '<div class="si-contact"><span>' + esc(c.callsign) + '</span><span class="n">' + c.count + '</span></div>';
      });
    }
    si.innerHTML = html;
    var back = $('#trk-focus-back');
    if (back) back.addEventListener('click', function () { trackerFocus = null; applyTrackerFocus(); });
  }

  // tracker = SSID 0-10 with observed position variation (flag from the backend);
  // a moving digi is a tracker too, only the RX anchor is excluded
  function isSmallStation(node, role) {
    if (role === 'rx') return false;
    return !!(node && node.tracker);
  }

  function $(s) { return document.querySelector(s); }
  function esc(s) {
    return (s == null ? '' : String(s)).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function cleanHops(path) {
    if (!path) return [];
    return path.map(function (h) { return String(h).replace(/\*+$/, '').trim(); })
      .filter(function (h) {
        return h && !/^WIDE/i.test(h) &&
          ['TCPIP', 'TCPXX', 'NOGATE', 'RFONLY'].indexOf(h.toUpperCase()) === -1;
      });
  }
  // A packet that comes from TCP-IP is put on the air by the first real
  // callsign that appears after the TCPIP marker in the APRS path.
  function tcpRfHop(path) {
    var arr = Array.isArray(path) ? path : String(path || '').split(',');
    var seenTcp = false;
    for (var i = 0; i < arr.length; i++) {
      var h = String(arr[i]).replace(/\*+$/, '').trim();
      if (!h) continue;
      var up = h.toUpperCase();
      if (up === 'TCPIP' || up === 'TCPXX') { seenTcp = true; continue; }
      if (up === 'NOGATE' || up === 'RFONLY') continue;
      if (up.indexOf('WIDE') === 0) continue;
      if (seenTcp) return h;
    }
    return null;
  }
  function linkKey(a, b) { return a < b ? a + '|' + b : b + '|' + a; }

  // ---------- model ----------
  function addFrameModel(f) {
    if (f.lat != null && f.lon != null && f.source && f.source !== 'SDR') {
      var prev = nodes.get(f.source);
      nodes.set(f.source, {
        callsign: f.source, lat: f.lat, lon: f.lon,
        comment: f.comment || (prev ? prev.comment : ''),
        last_ts: f.ts, count: (prev ? prev.count : 0) + 1,
        digi: prev ? prev.digi : false
      });
    }
    var hops = cleanHops(f.path);
    hops.forEach(function (c) {
      digiSet.add(c);
      var n = nodes.get(c);
      if (!n && f.hop_pos && f.hop_pos[c]) {
        var hp = f.hop_pos[c];
        nodes.set(c, {
          callsign: c, lat: hp.lat, lon: hp.lon,
          comment: hp.comment || '', last_ts: f.ts, count: 1, digi: true
        });
        n = nodes.get(c);
      }
      if (n) n.digi = true;
    });
    var ts = f.ts || Math.floor(Date.now() / 1000);
    var chain = [f.source].concat(hops).filter(Boolean);
    for (var i = 0; i < chain.length - 1; i++) {
      var a = chain[i], b = chain[i + 1];
      if (!a || !b || a === b) continue;
      var k = linkKey(a, b);
      var e = links.get(k) || { a: a < b ? a : b, b: a < b ? b : a, count: 0, kind: 'relay' };
      e.count++; e.last_ts = ts; links.set(k, e);
    }
    if (f.lat != null && f.lon != null && f.source && f.source !== 'SDR' && nodes.has('SDR')) {
      var rk = linkKey(f.source, 'SDR');
      var re = links.get(rk) || { a: f.source, b: 'SDR', count: 0, kind: 'rx' };
      re.count++; re.kind = 'rx'; re.last_ts = ts; links.set(rk, re);
    }
  }

  function roleOf(callsign, nodeMap) {
    if (callsign === 'SDR') return 'rx';
    var n = nodeMap.get(callsign);
    if ((n && n.digi) || digiSet.has(callsign)) return 'digi';
    return 'station';
  }
  function colorFor(role) {
    return role === 'rx' ? '#ff2d95' : (role === 'digi' ? '#f59e0b' : '#10b981');
  }

  // ---------- render (persistent layers) ----------
  function showLabel(callsign, ms) {
    var m = markers.get(callsign);
    if (!m || !m.getTooltip()) return;
    m.openTooltip();
    var prev = labelTimers.get(callsign);
    if (prev) clearTimeout(prev);
    if (ms > 0 && mode !== 'live') {
      labelTimers.set(callsign, setTimeout(function () {
        labelTimers.delete(callsign);
        var mm = markers.get(callsign);
        if (mm && !mm._labelSticky) mm.closeTooltip();
      }, ms));
    }
  }

  function bindLabelBehavior(m, callsign) {
    m.off('mouseover.label mouseout.label');
    m.on('mouseover', function () { m._labelSticky = true; showLabel(callsign, 0); });
    m.on('mouseout', function () { m._labelSticky = false; if (mode !== 'live') m.closeTooltip(); });
  }

  function locKey(n) { return n.lat.toFixed(3) + ',' + n.lon.toFixed(3); }

  function removeClusterDom(cl) {
    if (cl.marker) nodeLayer.removeLayer(cl.marker);
    (cl.spokes || []).forEach(function (s) { nodeLayer.removeLayer(s); });
    (cl.spiderMarkers || []).forEach(function (m) { nodeLayer.removeLayer(m); });
    cl.spokes = []; cl.spiderMarkers = []; cl.expanded = false;
  }

  function clearClusters() {
    clusters.forEach(function (cl) { removeClusterDom(cl); });
    clusters.clear();
  }

  function clearRouteArrows(r) {
    (r.arrows || []).forEach(function (a) { routeLayer.removeLayer(a); });
    r.arrows = [];
    if (r.rx) bloomLayer.removeLayer(r.rx);
  }

  function makeArrow(latlng, ang, color) {
    var icon = L.divIcon({ className: 'route-arrow', html: '<span style="transform:rotate(' + ang + 'deg);color:' + color + '">▲</span>', iconSize: [14, 14], iconAnchor: [7, 7] });
    return L.marker(latlng, { icon: icon, interactive: false, keyboard: false }).addTo(routeLayer);
  }

  function makeRouteArrows(pts, color) {
    var out = [];
    for (var i = 0; i < pts.length - 1; i++) {
      var a = L.latLng(pts[i]), b = L.latLng(pts[i + 1]);
      if (a.equals(b)) continue;
      var p1 = map.project(a), p2 = map.project(b);
      var dx = p2.x - p1.x, dy = p2.y - p1.y;
      var len = Math.sqrt(dx * dx + dy * dy);
      if (len < 24) { if (len < 10) continue; }
      var ang = Math.atan2(dx, -dy) * 180 / Math.PI;
      var n = Math.max(2, Math.min(4, Math.round(len / 120)));
      for (var k = 1; k <= n; k++) {
        var t = k / (n + 1);
        var ll = map.unproject(L.point(p1.x + dx * t, p1.y + dy * t));
        out.push(makeArrow(ll, ang, color));
      }
    }
    return out;
  }

  function collapseCluster(key) {
    var cl = clusters.get(key);
    if (!cl || !cl.expanded) return;
    (cl.spokes || []).forEach(function (s) { nodeLayer.removeLayer(s); });
    (cl.spiderMarkers || []).forEach(function (m) { nodeLayer.removeLayer(m); });
    cl.spokes = []; cl.spiderMarkers = []; cl.expanded = false;
  }

  function collapseAllClusters(exceptKey) {
    clusters.forEach(function (cl, key) { if (key !== exceptKey) collapseCluster(key); });
  }

  function expandCluster(key, nodeMap) {
    var cl = clusters.get(key);
    if (!cl || cl.expanded) return;
    var calls = cl.calls.slice();
    var n = calls.length;
    var radius = 28 + Math.min(22, n * 3);
    var angleStep = (Math.PI * 2) / n;
    cl.spokes = []; cl.spiderMarkers = [];
    calls.forEach(function (call, i) {
      var angle = -Math.PI / 2 + i * angleStep;
      var latlng = map.layerPointToLatLng(
        map.latLngToLayerPoint([cl.lat, cl.lon]).add(L.point(Math.cos(angle) * radius, Math.sin(angle) * radius))
      );
      var spoke = L.polyline([[cl.lat, cl.lon], [latlng.lat, latlng.lng]], {
        color: '#7dd3fc', weight: 1, opacity: 0.8, interactive: false
      }).addTo(nodeLayer);
      cl.spokes.push(spoke);

      var nd = nodeMap.get(call) || nodes.get(call) || { callsign: call };
      var role = roleOf(call, nodeMap.has(call) ? nodeMap : nodes);
      var isRx = role === 'rx';
      var small = isSmallStation(nd, role);
      var color = colorFor(role);
      var r = nodeRadius(nd.count || 1);
      var sm = small
        ? makeTrackerMarker([latlng.lat, latlng.lng], r, color).addTo(nodeLayer)
        : L.circleMarker([latlng.lat, latlng.lng], {
          radius: r, color: color, weight: 2,
          fillColor: color, fillOpacity: 0.95
        }).addTo(nodeLayer);
      sm.bindTooltip(esc(isRx ? 'SDR' : call), {
        permanent: true, direction: 'top', className: 'nodelabel',
        offset: [0, -6], opacity: 1, interactive: true
      });
      if (!isRx) sm.on('click', function () { selectStation(call); });
      cl.spiderMarkers.push(sm);
    });
    cl.expanded = true;
  }

  function spiderfy(key, nodeMap) {
    var cl = clusters.get(key);
    if (!cl) return;
    if (cl.expanded) { collapseCluster(key); return; }
    collapseAllClusters(key);
    expandCluster(key, nodeMap);
  }

  function popupForCall(call, nodeMap) {
    var n = nodeMap.get(call) || nodes.get(call);
    if (!n) return '<b>' + esc(call) + '</b>';
    var role = roleOf(call, nodeMap.has(call) ? nodeMap : nodes);
    var isRx = role === 'rx';
    var ts = n.last_ts ? new Date(n.last_ts * 1000).toLocaleString() : '';
    var title = n.name || n.callsign;
    var tag = isRx ? ' <span class="tag rx">SDR</span>' : (isSmallStation(n, role) ? ' <span class="tag tracker">tracker</span>' : (role === 'digi' ? ' <span class="tag">digi</span>' : ''));
    var btn = isRx ? '' : '<button class="track-btn" data-call="' + esc(call) + '">' +
      (tracks.has(call) ? 'Ocultar ruta' : 'Ver ruta') + '</button>';
    return '<b>' + esc(title) + '</b>' + tag + '<br>' +
      '<span class="muted">' + esc(n.comment || '') + '</span><br>' +
      'Pos: ' + Number(n.lat).toFixed(5) + ', ' + Number(n.lon).toFixed(5) + '<br>' +
      'Última: ' + esc(ts) + '<br>Tramas: ' + (n.count || 0) + (btn ? '<br>' + btn : '');
  }

  // ---------- station tracks (position history) ----------
  function trackRange() { return mode === 'live' ? 'day' : mode; }

  function trackKm(pts) {
    var R = 6371, km = 0;
    for (var i = 1; i < pts.length; i++) {
      var dLat = (pts[i].lat - pts[i - 1].lat) * Math.PI / 180;
      var dLon = (pts[i].lon - pts[i - 1].lon) * Math.PI / 180;
      var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(pts[i - 1].lat * Math.PI / 180) * Math.cos(pts[i].lat * Math.PI / 180) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
      km += 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
    }
    return km;
  }

  function refreshPopupButton(call) {
    document.querySelectorAll('.track-btn[data-call="' + call + '"]').forEach(function (b) {
      b.textContent = tracks.has(call) ? 'Ocultar ruta' : 'Ver ruta';
    });
  }

  function updateTrackChip() {
    var el = $('#stat-tracks');
    if (!el) return;
    el.hidden = tracks.size === 0;
    el.textContent = 'rutas: ' + tracks.size;
  }

  function removeTrack(call) {
    var t = tracks.get(call);
    if (!t) return;
    t.layers.forEach(function (l) { trackLayer.removeLayer(l); });
    tracks.delete(call);
    updateTrackChip();
    refreshPopupButton(call);
  }

  function clearAllTracks() {
    Array.from(tracks.keys()).forEach(removeTrack);
  }

  function toggleTrack(call, btn) {
    if (tracks.has(call)) { removeTrack(call); return; }
    if (btn) btn.textContent = 'Cargando…';
    fetch('api/track?callsign=' + encodeURIComponent(call) + '&range=' + encodeURIComponent(trackRange()))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var pts = d.points || [];
        if (pts.length < 2) {
          if (btn) {
            btn.textContent = 'Sin ruta en este rango';
            setTimeout(function () { refreshPopupButton(call); }, 2000);
          }
          return;
        }
        var latlngs = pts.map(function (p) { return [p.lat, p.lon]; });
        var km = trackKm(pts);
        var t0 = new Date(pts[0].ts * 1000), t1 = new Date(pts[pts.length - 1].ts * 1000);
        var layers = [];
        var poly = L.polyline(latlngs, { color: '#a78bfa', weight: 3, opacity: 0.9 }).addTo(trackLayer);
        poly.bindTooltip('<b>' + esc(call) + '</b> · ' + pts.length + ' puntos · ' + km.toFixed(1) + ' km<br>' +
          esc(t0.toLocaleString()) + ' → ' + esc(t1.toLocaleString()), { sticky: true });
        layers.push(poly);
        var start = L.circleMarker(latlngs[0], { radius: 5, color: '#a78bfa', weight: 2, fillColor: '#0b1220', fillOpacity: 1 }).addTo(trackLayer);
        start.bindTooltip('Inicio · ' + esc(t0.toLocaleString()));
        var end = L.circleMarker(latlngs[latlngs.length - 1], { radius: 5, color: '#f0abfc', weight: 2, fillColor: '#f0abfc', fillOpacity: 1 }).addTo(trackLayer);
        end.bindTooltip('Fin · ' + esc(t1.toLocaleString()));
        layers.push(start, end);
        tracks.set(call, { layers: layers, km: km, points: pts.length });
        updateTrackChip();
        refreshPopupButton(call);
      })
      .catch(function () { refreshPopupButton(call); });
  }

  // delegated: popup content is re-rendered on every live frame, so a listener
  // bound to the button element itself would be lost; delegate on document instead.
  document.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('.track-btn') : null;
    if (!btn) return;
    toggleTrack(btn.dataset.call, btn);
  });

  var trackChip = $('#stat-tracks');
  if (trackChip) trackChip.addEventListener('click', clearAllTracks);

  function focusCall(call) { /* no-op (spiderfy used) */ }

  function render(nodeMap, linkMap) {
    // tracker 24h view: only tracker stations (and their trails) on the map,
    // plus the SDR so the reception point is always visible
    if (trackers24On) {
      var onlyTrackers = new Map();
      if (trackerFocus) {
        // isolated view: only the focused tracker (its trail draws the star when it
        // is not in the live model); no SDR and no other stations
        var fn = nodeMap.get(trackerFocus);
        if (fn) onlyTrackers.set(trackerFocus, fn);
      } else {
        nodeMap.forEach(function (n, c) { if (trackerSet.has(c) || c === 'SDR') onlyTrackers.set(c, n); });
        if (!onlyTrackers.has('SDR')) {
          onlyTrackers.set('SDR', {
            callsign: 'SDR', name: RX_LABEL, lat: RX_LAT, lon: RX_LON,
            comment: 'Receptor / QTH', symbol: '',
            last_ts: lastFrameTs || Math.floor(Date.now() / 1000), count: 0, digi: false
          });
        }
      }
      nodeMap = onlyTrackers;
    }
    rxLayer.clearLayers();
    var maxCount = 1;
    var liveCut = (mode === 'live' && !focusMode) ? (Date.now() / 1000 - 10) : -Infinity;
    linkMap.forEach(function (e) {
      if (e.kind === 'rx') return;
      if (mode === 'live' && !focusMode && (!e.last_ts || e.last_ts < liveCut)) return;
      if (e.count > maxCount) maxCount = e.count;
    });

    var seenLinks = new Set();
    linkMap.forEach(function (e) {
      if (mode === 'live' && !focusMode && (!e.last_ts || e.last_ts < liveCut)) return;
      var na = nodeMap.get(e.a), nb = nodeMap.get(e.b);
      if (!na || !nb) return;
      var key = linkKey(e.a, e.b);
      seenLinks.add(key);
      var ln = lines.get(key);
      var pts = [[na.lat, na.lon], [nb.lat, nb.lon]];
      if (!ln) { ln = L.polyline(pts).addTo(linkLayer); lines.set(key, ln); }
      else { ln.setLatLngs(pts); }
      if (e.kind === 'rx') {
        ln.setStyle({ color: '#64748b', weight: 1, opacity: 0.4, dashArray: '4 7' });
      } else {
        var w = 1 + 4 * Math.log2(1 + e.count) / Math.log2(1 + maxCount);
        ln.setStyle({ color: '#22d3ee', weight: Math.max(1, w), opacity: 0.55, dashArray: null });
      }
    });
    lines.forEach(function (ln, key) {
      if (!seenLinks.has(key)) { linkLayer.removeLayer(ln); lines.delete(key); }
    });

    var groups = new Map();
    nodeMap.forEach(function (n) {
      if (n.lat == null || n.lon == null) return;
      var k = (n.callsign === 'SDR') ? ('SDR|' + locKey(n)) : locKey(n);
      var g = groups.get(k);
      if (!g) { g = { lat: n.lat, lon: n.lon, calls: [] }; groups.set(k, g); }
      g.calls.push(n.callsign);
    });
    groups.forEach(function (g) { g.calls.sort(); });

    var seenNodes = new Set();
    nodeMap.forEach(function (n) {
      if (n.lat == null || n.lon == null) return;
      var role = roleOf(n.callsign, nodeMap);
      var isRx = role === 'rx';
      // in the 24h view every node in the tracker list is a tracker, even if it
      // also digipeats (the graph may tag it as digi), so draw it as a star
      var trackerLook = trackers24On && trackerSet.has(n.callsign) && !isRx;
      var small = trackerLook || isSmallStation(n, role);
      var color = (trackers24On && small && !isRx) ? trailColor(n.callsign) : colorFor(role);
      var r = nodeRadius(n.count || 1);
      var m = markers.get(n.callsign);
      if (m && m.__small !== small) { nodeLayer.removeLayer(m); markers.delete(n.callsign); m = null; }
      if (!m) {
        m = small ? makeTrackerMarker([n.lat, n.lon], r, color)
          : L.circleMarker([n.lat, n.lon], {
            radius: r, color: color, weight: 2,
            fillColor: color, fillOpacity: 0.6
          });
        bindLabelBehavior(m, n.callsign);
        markers.set(n.callsign, m);
      } else {
        m.setLatLng([n.lat, n.lon]);
        if (small) m.setIcon(trackerIcon(trackerSize(r), color));
        else {
          m.setStyle({ color: color, weight: 2,
            fillColor: color, fillOpacity: 0.6 });
          m.setRadius(r);
        }
      }
      m.__small = small;
      m.__base = { r: r, color: color, small: small, isRx: isRx };
      if (m._path) {
        if (isRx) m._path.classList.add('ssid-blink'); else m._path.classList.remove('ssid-blink');
      }
      seenNodes.add(n.callsign);
      if (!m.__focusBound) {
        m.__focusBound = true;
        m.on('click', function () { if (trackers24On) toggleTrackerFocus(n.callsign); else selectStation(n.callsign); });
      }
      if (!trackers24On && m.getPopup && m.getPopup()) m.unbindPopup();
      var trackerLabel = small && (mode === 'live' || trackers24On);
      var ttText = isRx ? esc('SDR')
        : (trackerLabel ? trackerLabelText(n.callsign, n.last_ts) : esc(n.callsign));
      var ttClass = isRx ? 'nodelabel nodelabel-rx' : 'nodelabel';
      // tracker labels only in "en vivo" or "tracker 24 horas"; in other time ranges
      // trackers behave like the rest (label on hover/focus), no permanent label
      var wantPermanent = !!isRx || focusMode || trackerLabel;
      var existing = m.getTooltip();
      if (!existing || existing.getContent() !== ttText || existing.options.className !== ttClass || existing.options.permanent !== wantPermanent) {
        m.bindTooltip(ttText, {
          permanent: wantPermanent, direction: 'top',
          className: ttClass,
          offset: [0, -6],
          sticky: false, opacity: 1, interactive: true
        });
      }
      if (isRx || focusMode || trackerLabel) m.openTooltip();
      else if (mode === 'live') m.openTooltip();
    });

    markers.forEach(function (m, c) {
      if (!seenNodes.has(c)) {
        var t = labelTimers.get(c); if (t) clearTimeout(t); labelTimers.delete(c);
        nodeLayer.removeLayer(m); markers.delete(c);
      }
    });

    var prevExpanded = new Set();
    clusters.forEach(function (cl, key) { if (cl.expanded) prevExpanded.add(key); });
    clearClusters();
    groups.forEach(function (g, key) {
      if (g.calls.length === 1) {
        var call = g.calls[0];
        var m = markers.get(call);
        if (m) { m.__clusterKey = null; if (!nodeLayer.hasLayer(m)) m.addTo(nodeLayer); }
        return;
      }
      g.calls.forEach(function (call) {
        var m = markers.get(call);
        if (m) { m.__clusterKey = key; if (nodeLayer.hasLayer(m)) nodeLayer.removeLayer(m); m.closeTooltip(); }
      });
      var html = '<div class="cluster-badge">' + g.calls.length + '</div>';
      var cm = L.marker([g.lat, g.lon], { icon: L.divIcon({ className: 'cluster-icon', html: html, iconSize: [26, 26], iconAnchor: [13, 13] }) }).addTo(nodeLayer);
      cm.on('click', function () { spiderfy(key, nodeMap); });
      clusters.set(key, { marker: cm, calls: g.calls.slice(), lat: g.lat, lon: g.lon, expanded: false, spokes: [], spiderMarkers: [] });
      if (prevExpanded.has(key)) expandCluster(key, nodeMap);
    });

    if (!fitted && nodeMap.size) {
      var pts = [];
      nodeMap.forEach(function (n) { if (n.lat != null && n.lon != null) pts.push([n.lat, n.lon]); });
      fitPts = pts;
      try { map.fitBounds(pts, FIT_OPTS); fitted = true; } catch (e) { }
    }
    if (searchQuery) applySearchMap();
    updateTrackerTracks();
  }

  function renderLive() { render(nodes, links); updateStatus(); if (mode === 'live') showLiveLabels(); }

  // ---------- blink when a node transmits (source) or relays (hop) ----------
  function flash(callsign, kind) {
    if (callsign === 'SDR') return;
    var n = nodes.get(callsign);
    var m = markers.get(callsign);
    var relay = kind === 'relay';
    if (m) {
      if (m.__clusterKey) {
        expandCluster(m.__clusterKey, nodes);
      } else {
        showLabel(callsign, 5000);
      }
      var role = roleOf(callsign, nodes);
      if (m.setStyle) {
        m.setStyle({ fillOpacity: 1, weight: 4, color: '#ffffff', fillColor: '#ffffff' });
        setTimeout(function () {
          if (markers.get(callsign) === m) {
            var b = m.__base;
            var col = b ? b.color : colorFor(role);
            m.setStyle({ fillOpacity: 0.6, weight: 2, color: col, fillColor: col });
          }
        }, 300);
      } else {
        var el = m.getElement();
        if (el) el.classList.add('tracker-flash');
        setTimeout(function () {
          var e2 = m.getElement();
          if (e2) e2.classList.remove('tracker-flash');
        }, 300);
      }
    }
    if (!n) return;
    var t0 = performance.now(), dur = relay ? 700 : 900;
    var base = relay ? 8 : 10, grow = relay ? 18 : 26;
    var halo = L.circleMarker([n.lat, n.lon], {
      radius: base, color: relay ? '#f59e0b' : '#e2e8f0', weight: 2,
      opacity: 0.9, fill: false, interactive: false
    }).addTo(bloomLayer);
    function step(ts) {
      var t = Math.min(1, (ts - t0) / dur);
      halo.setRadius(base + grow * t);
      halo.setStyle({ opacity: 0.9 * (1 - t) });
      if (t < 1) requestAnimationFrame(step); else bloomLayer.removeLayer(halo);
    }
    requestAnimationFrame(step);
  }

  // ---------- last-minute routes ----------
  function styleRoutes() {
    routeLines.forEach(function (r, i) {
      var latest = (mode === 'live' && i === routeLines.length - 1);
      r.poly.setStyle(latest
        ? { color: '#ff2bd6', weight: 4.5, opacity: 1 }
        : { color: '#fbbf24', weight: 2.5, opacity: 0.75 });
      var p = r.poly._path;
      if (p) { if (latest) p.classList.add('route-latest'); else p.classList.remove('route-latest'); }
      else {
        r.poly.once('add', function () {
          var p2 = r.poly._path; if (!p2) return;
          var isLast = (mode === 'live' && routeLines.length && routeLines[routeLines.length - 1].poly === r.poly);
          if (isLast) p2.classList.add('route-latest'); else p2.classList.remove('route-latest');
        });
      }
      clearRouteArrows(r);
      // final hop -> SDR drawn ABOVE the markers so the short last segment stays visible
      if (r.rx && routeLayer.hasLayer(r.poly)) {
        r.rx.setStyle(latest
          ? { color: '#ff2bd6', weight: 5, opacity: 1 }
          : { color: '#fbbf24', weight: 3, opacity: 0.8 });
        r.rx.addTo(bloomLayer);
        var rp = r.rx._path;
        if (rp) { if (latest) rp.classList.add('route-latest'); else rp.classList.remove('route-latest'); }
      }
      var pts = r.poly.getLatLngs().map(function (ll) { return [ll.lat, ll.lng]; });
      r.arrows = makeRouteArrows(pts, latest ? '#fff176' : '#fbbf24');
    });
  }

  function trimLiveRoutes() {
    if (mode !== 'live') return;
    var changed = false;
    while (routeLines.length > 1) {
      var old = routeLines.shift();
      clearRouteArrows(old);
      routeLayer.removeLayer(old.poly);
      changed = true;
    }
    if (changed) styleRoutes();
  }

  function trimLiveFrames() {
    while (liveFrames.length > 1) liveFrames.shift();
  }

  function rebuildLiveModel() {
    nodes.clear(); links.clear(); digiSet.clear();
    nodes.set('SDR', { callsign: 'SDR', name: RX_LABEL, lat: RX_LAT, lon: RX_LON, comment: 'Receptor / QTH', symbol: '', last_ts: lastFrameTs || Math.floor(Date.now()/1000), count: 0, digi: false });
    liveFrames.forEach(function (f) { addFrameModel(f); });
  }

  function showLiveFrame(f) {
    if (trackers24On) return;   // tracker 24h view is driven by trails, not live frames
    liveFrames = [f];
    if (mode !== 'live') return;
    routeLines.forEach(function (x) { clearRouteArrows(x); routeLayer.removeLayer(x.poly); });
    routeLines = [];
    rebuildLiveModel();
    addRoute(f);
    fitted = false;
    renderLive();
    fitLive();
    flash(f.source, 'source');
    cleanHops(f.path).forEach(function (c) { if (nodes.has(c)) flash(c, 'relay'); });
  }

  function pumpLive() {
    if (liveShowing || !liveQueue.length) return;
    liveShowing = true;
    showLiveFrame(liveQueue.shift());
    liveTimer = setTimeout(function () {
      liveTimer = null;
      liveShowing = false;
      pumpLive();
    }, liveHoldMs);
  }

  // while a label blinks (latest frame) it also shows the station's role in
  // this frame below the callsign; otherwise the label stays plain
  function liveLabelHtml(call, last, latestSet) {
    var html = esc(call);
    if (!last || !latestSet.has(call)) return html;
    if (last.tcpip && call === last.source) {
      html += '<span class="lbl-role">origen TCP-IP</span>';
      if (last.rfCall && last.rfCall !== call) {
        html += '<span class="lbl-tcp">lanza por RF: ' + esc(last.rfCall) + '</span>';
      }
      return html;
    }
    if (last.tcpip && last.rfCall && call === last.rfCall) {
      html += '<span class="lbl-role">lanza por RF</span>';
      if (last.tcpSource && last.tcpSource !== call) {
        html += '<span class="lbl-tcp">TCP-IP: ' + esc(last.tcpSource) + '</span>';
      }
      return html;
    }
    var role = (last.roles || {})[call] || '';
    if (role) html += '<span class="lbl-role">' + esc(role) + '</span>';
    return html;
  }

  function applyLatestLabel(m, call, last, latestSet) {
    var tt = m.getTooltip();
    if (!tt) return;
    var html = liveLabelHtml(call, last, latestSet);
    if (tt.getContent() !== html) m.setTooltipContent(html);
    if (tt._container) {
      tt._container.style.display = '';
      if (latestSet.has(call)) tt._container.classList.add('label-latest');
      else tt._container.classList.remove('label-latest');
      tt._container.classList.toggle('nodelabel-tcp',
        !!(last && last.tcpip && last.rfCall === call));
    }
  }

  function showLiveLabels() {
    var last = routeLines.length ? routeLines[routeLines.length - 1] : null;
    var latestSet = new Set((last && last.calls) || []);
    nodes.forEach(function (n, call) {
      var m = markers.get(call);
      if (!m) return;
      if (call === 'SDR') { m.openTooltip(); return; }
      if (m.__clusterKey) {
        expandCluster(m.__clusterKey, nodes);
        var cl = clusters.get(m.__clusterKey);
        if (cl && cl.spiderMarkers) {
          cl.spiderMarkers.forEach(function (sm, i) {
            applyLatestLabel(sm, cl.calls[i], last, latestSet);
          });
        }
        return;
      }
      m.openTooltip();
      applyLatestLabel(m, call, last, latestSet);
    });
  }

  function fitLive() {
    var pts = [];
    nodes.forEach(function (n, c) {
      if (trackers24On && !trackerSet.has(c)) return;
      if (n.lat != null && n.lon != null) pts.push([n.lat, n.lon]);
    });
    if (!pts.length) return;
    fitPts = pts;
    try { map.fitBounds(pts, FIT_OPTS); } catch (e) { }
  }

  // fit the map to every tracker trail (tracker 24h view)
  function fitTrackers() {
    var pts = [];
    trackerSet.forEach(function (c) {
      var t = trackCache[c + '|trk24'];
      if (!t || !t.pts) return;
      t.pts.forEach(function (p) {
        if (p.lat != null && p.lon != null) pts.push([p.lat, p.lon]);
      });
    });
    if (!pts.length) return false;
    pts.push([RX_LAT, RX_LON]);   // keep the SDR reception point in view
    fitPts = pts;
    try { map.fitBounds(pts, FIT_OPTS); } catch (e) { }
    return true;
  }

  // ---------- tracker 24h: momentary live-style highlight ----------
  // When the SDR receives a position frame from a tracker, paint the same
  // route/labels as the "live" view (for that frame only) for 3 seconds,
  // then fall back to the 24 h trails.
  var pulseTimer = null;
  var pulseArrows = [];
  var pulseLabels = [];
  var pulseOldLabels = new Map();

  function pulseLabel(call, role) {
    var m = markers.get(call);
    if (!m || !m.getTooltip()) return;
    if (!pulseOldLabels.has(call)) pulseOldLabels.set(call, m.getTooltip().getContent());
    m.setTooltipContent(esc(call) + (role ? '<span class="lbl-role">' + esc(role) + '</span>' : ''));
    m.openTooltip();
    if (pulseLabels.indexOf(call) === -1) pulseLabels.push(call);
  }

  function clearTrackerPulse() {
    if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer = null; }
    pulseArrows.forEach(function (a) { pulseLayer.removeLayer(a); });
    pulseArrows = [];
    pulseLayer.clearLayers();
    pulseLabels.forEach(function (call) {
      var m = markers.get(call);
      if (!m) return;
      if (pulseOldLabels.has(call)) {
        m.setTooltipContent(pulseOldLabels.get(call));
        pulseOldLabels.delete(call);
      }
      var tt = m.getTooltip();
      if (tt && !tt.options.permanent && !m._labelSticky) m.closeTooltip();
    });
    pulseLabels = [];
  }

  function pulseTrackerFrame(f) {
    if (!trackers24On || !frameIsTrackerPos(f)) return;
    if (trackerFocus && f.source !== trackerFocus) return;   // isolated view: only the focused tracker
    clearTrackerPulse();
    var hops = cleanHops(f.path);
    var seq = [f.source].concat(hops).concat(['SDR']);
    var pts = [];
    seq.forEach(function (c) {
      if (c === f.source) { pts.push([f.lat, f.lon]); return; }
      var n = nodes.get(c);
      if (n && n.lat != null && n.lon != null) pts.push([n.lat, n.lon]);
    });
    if (pts.length >= 2) {
      L.polyline(pts, { color: '#fbbf24', weight: 3, opacity: 0.95, interactive: false }).addTo(pulseLayer);
      L.polyline([pts[pts.length - 2], pts[pts.length - 1]],
        { color: '#ff2bd6', weight: 5, opacity: 1, interactive: false }).addTo(pulseLayer);
      pulseArrows = makeRouteArrows(pts, '#fff176');
      pulseArrows.forEach(function (a) { routeLayer.removeLayer(a); pulseLayer.addLayer(a); });
    }
    // the tracker itself: flash + label with its role in this frame
    flash(f.source, 'source');
    pulseLabel(f.source, 'origen');
    // digipeaters on the path are not drawn in the 24h view, so show them
    // temporarily as part of this frame
    hops.forEach(function (c) {
      var n = nodes.get(c);
      if (!n || n.lat == null || n.lon == null) return;
      var hm = L.circleMarker([n.lat, n.lon], {
        radius: 5, color: '#f59e0b', weight: 2,
        fillColor: '#f59e0b', fillOpacity: 0.65
      }).addTo(pulseLayer);
      hm.bindTooltip(esc(c) + '<span class="lbl-role">repite</span>', {
        permanent: true, direction: 'top', className: 'nodelabel',
        offset: [0, -6], opacity: 1
      }).openTooltip();
    });
    pulseTimer = setTimeout(clearTrackerPulse, 3000);
  }

  function addRoute(f) {
    if (trackers24On) return;   // tracker 24h view shows trails, not live routes
    var seq = [f.source].concat(cleanHops(f.path)).concat(['SDR']);
    var pts = [];
    seq.forEach(function (c) {
      var n = nodes.get(c);
      if (n) pts.push([n.lat, n.lon]);
    });
    if (pts.length < 2) return;
    var calls = seq.filter(function (c) { return c && c !== 'SDR'; });
    var roles = {};
    roles[f.source] = 'origen';
    cleanHops(f.path).forEach(function (c) { roles[c] = 'repite'; });
    var tcpip = (f.path || []).some(function (h) {
      return /^(TCPIP|TCPXX)/i.test(String(h).replace(/\*+$/, ''));
    });
    var tcpSource = tcpip ? f.source : null;
    var rfCall = tcpip ? tcpRfHop(f.path) : null;
    var poly = L.polyline(pts, { color: '#fbbf24', weight: 3, opacity: 0.9, interactive: false });
    var rx = L.polyline([pts[pts.length - 2], pts[pts.length - 1]], { color: '#ff2bd6', weight: 5, opacity: 1, interactive: false });
    routeLines.push({ poly: poly, rx: rx, ts: Date.now(), calls: calls, roles: roles, tcpip: tcpip, tcpSource: tcpSource, rfCall: rfCall, source: f.source });
    if (mode === 'live') { poly.addTo(routeLayer); trimLiveRoutes(); }
    styleRoutes();
    while (routeLines.length > 300) {
      var old = routeLines.shift();
      clearRouteArrows(old);
      routeLayer.removeLayer(old.poly);
    }
    updateRouteStat();
  }

  function pruneRoutes() {
    var now = Date.now();
    if (mode === 'live') {
      trimLiveRoutes();
    } else {
    routeLines = routeLines.filter(function (r) {
      if (now - r.ts > maxAge) { clearRouteArrows(r); routeLayer.removeLayer(r.poly); return false; }
      return true;
    });
    }
    updateRouteStat();
  }

  function updateRouteStat() {
    var n = (mode === 'live') ? routeLines.length : 0;
    if (mode !== 'live') {
      var now = Date.now();
      routeLines.forEach(function (r) { if (now - r.ts <= 60000) n++; });
    }
    var el = $('#stat-routes'); if (el) el.textContent = n;
  }

  // ---------- callsign search ----------
  function applySearchRows() {
    var q = searchQuery;
    var list = $('#frames-list');
    Array.prototype.forEach.call(list.children, function (row) {
      row.style.display = (!q || (row.dataset.search || '').indexOf(q) !== -1) ? '' : 'none';
    });
  }

  function applySearchMap() {
    var q = searchQuery;
    markers.forEach(function (m, call) {
      var b = m.__base || {};
      if (!q) {
        if (m.setStyle) m.setStyle({ opacity: 1, fillOpacity: 0.6 });
        else m.setOpacity(1);
        return;
      }
      var hit = call.toLowerCase().indexOf(q) !== -1;
      if (m.setStyle) m.setStyle({ opacity: hit ? 1 : 0.25, fillOpacity: hit ? 0.95 : 0.12 });
      else m.setOpacity(hit ? 1 : 0.25);
      if (hit) m.openTooltip();
      else if (!b.isRx) m.closeTooltip();
    });
    clusters.forEach(function (cl) {
      if (!cl.marker) return;
      var hit = !q || cl.calls.some(function (c) { return c.toLowerCase().indexOf(q) !== -1; });
      cl.marker.setOpacity(hit ? 1 : 0.3);
    });
  }

  function applySearch() { applySearchRows(); if (!focusMode) applySearchMap(); }

  // ---------- callsign focus (ego network) ----------
  function resolveFocus(q) {
    if (!q) return null;
    var qu = q.toUpperCase();
    if (knownCalls.has(qu)) return qu;
    var pref = [];
    knownCalls.forEach(function (c) { if (c.indexOf(qu) === 0) pref.push(c); });
    if (pref.length === 1) return pref[0];
    // a callsign-like token not seen yet: try an exact lookup against the DB
    if (/^[A-Z0-9-]{3,}$/.test(qu) && /[A-Z]/.test(qu) && /[0-9]/.test(qu)) return qu;
    return null;
  }

  var RANGE_LABEL = { live: 'En vivo', '1m': '1 min', '15m': '15 min', hour: 'Hora',
                      '6h': '6 h', '12h': '12 h', day: 'Día', week: 'Semana', month: 'Mes', total: 'Total' };
  function focusRange() { return (mode === 'live') ? '1m' : mode; }
  function markRangeBlink() {
    document.querySelectorAll('.controls button[data-range]').forEach(function (b) {
      b.classList.toggle('filter-blink', focusMode && b.classList.contains('active'));
    });
  }

  function fetchFocusGraph() {
    if (!focusMode || !focusCall) return;
    var range = focusRange();
    if (focusCall === RX_ID) { fetchRxGraph(range); return; }
    fetch('api/graph?range=' + encodeURIComponent(range) + '&callsign=' + encodeURIComponent(focusCall))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!focusMode) return;
        var nm = new Map(), lm = new Map();
        (d.nodes || []).forEach(function (n) {
          nm.set(n.callsign, {
            callsign: n.callsign, name: n.name, lat: n.lat, lon: n.lon,
            comment: n.comment, last_ts: n.last_ts, count: n.count, digi: n.role === 'digi'
          });
          knownCalls.add(n.callsign);
        });
        (d.links || []).forEach(function (e) {
          lm.set(linkKey(e.a, e.b), { a: e.a, b: e.b, count: e.count, kind: e.kind || 'relay' });
        });
        if (focusFitPending) { fitted = false; focusFitPending = false; }
        render(nm, lm);
        // spread co-located stations so every callsign label stays readable
        clusters.forEach(function (cl, key) { expandCluster(key, nm); });
        // permanent tooltips must be (re)opened once their marker is on the map
        markers.forEach(function (m, call) {
          if (nm.has(call) && m.getTooltip()) m.openTooltip();
        });
        totalFrames = (d.totals && d.totals.frames) || 0;
        updateDbInfo(d.earliest, d.db_bytes);
        $('#stat-frames').textContent = totalFrames;
        $('#stat-nodes').textContent = nm.size;
        $('#stat-links').textContent = lm.size;
        updateRouteStat();
      })
      .catch(function () { });
  }

  // ----- RX coverage view (SDR treated as a station) -----
  function convexHull(pts) {
    if (pts.length < 3) return pts.slice();
    var p = pts.slice().sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
    var lower = [];
    for (var i = 0; i < p.length; i++) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p[i]) <= 0) lower.pop();
      lower.push(p[i]);
    }
    var upper = [];
    for (var j = p.length - 1; j >= 0; j--) {
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p[j]) <= 0) upper.pop();
      upper.push(p[j]);
    }
    lower.pop(); upper.pop();
    return lower.concat(upper);
  }

  function fetchRxGraph(range) {
    fetch('api/graph?range=' + encodeURIComponent(range) + '&callsign=' + encodeURIComponent(RX_ID))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!focusMode || focusCall !== RX_ID) return;
        renderRx(d);
      })
      .catch(function () { });
  }

  function renderRx(d) {
    nodeLayer.clearLayers(); linkLayer.clearLayers(); moveLayer.clearLayers();
    markers.clear(); lines.clear(); clearClusters();
    rxLayer.clearLayers();
    var heard = (d.nodes || []).filter(function (n) {
      return n.callsign !== RX_ID && n.lat != null && n.lon != null;
    });
    var pts = heard.map(function (n) { return [n.lat, n.lon]; });
    // shaded reception coverage: convex hull of the heard stations
    if (pts.length >= 3) {
      L.polygon(convexHull(pts), {
        color: '#fbbf24', weight: 2, opacity: 0.85,
        fillColor: '#fbbf24', fillOpacity: 0.22, interactive: false
      }).addTo(rxLayer);
    }
    // heard stations as dots, no permanent labels
    heard.forEach(function (n) {
      var m = L.circleMarker([n.lat, n.lon], {
        radius: 4, color: '#10b981', weight: 1, fillColor: '#10b981', fillOpacity: 0.7
      }).addTo(rxLayer);
      m.bindTooltip(esc(n.callsign), { direction: 'top', className: 'nodelabel', offset: [0, -4], opacity: 1 });
      m.on('click', function () { selectStation(n.callsign); });
    });
    var sdr = L.circleMarker([RX_LAT, RX_LON], {
      radius: 9, color: '#ff2d95', weight: 2, fillColor: '#ff2d95', fillOpacity: 0.9
    }).addTo(rxLayer);
    sdr.bindTooltip('SDR', { permanent: true, direction: 'top', className: 'nodelabel nodelabel-rx', offset: [0, -6] });
    if (focusFitPending) {
      focusFitPending = false;
      var all = pts.concat([[RX_LAT, RX_LON]]);
      if (all.length) { try { map.fitBounds(all, FIT_OPTS); fitted = true; } catch (e) { } }
    }
    renderRxInfo(d, heard);
    totalFrames = (d.totals && d.totals.frames) || 0;
    updateDbInfo(d.earliest, d.db_bytes);
    $('#stat-frames').textContent = totalFrames;
    $('#stat-nodes').textContent = heard.length + 1;
    $('#stat-links').textContent = heard.length;
    updateRouteStat();
  }

  function renderRxInfo(d, heard) {
    var si = $('#station-info'); if (!si) return;
    var rl = (mode === 'live') ? 'En vivo' : (RANGE_LABEL[d.range] || d.range || '');
    var html = '<div class="si-call">RX<span class="si-range">' + esc(rl) + '</span></div>';
    html += '<div class="si-sub">Cobertura de recepción · ' + heard.length + ' estaciones oídas</div>';
    html += '<div class="si-row"><span class="k">Receptor</span><span class="v">' + esc(RX_LABEL) + '</span></div>';
    html += '<div class="si-row"><span class="k">Estaciones oídas</span><span class="v">' + heard.length + '</span></div>';
    var sorted = heard.slice().sort(function (a, b) { return (b.count || 0) - (a.count || 0); }).slice(0, 12);
    if (sorted.length) {
      html += '<div class="si-title">Estaciones recibidas</div>';
      sorted.forEach(function (n) {
        html += '<div class="si-contact"><button data-call="' + esc(n.callsign) + '">' + esc(n.callsign) + '</button><span class="n">' + (n.count || 0) + '</span></div>';
      });
    }
    si.innerHTML = html;
  }

  function enterFocus(call) {
    focusMode = true;
    focusCall = call;
    focusFitPending = true;
    var se = $('#search'); if (se) se.classList.add('filter-active');
    markRangeBlink();
    var cf = $('#btn-clear-filter'); if (cf) cf.hidden = false;
    if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
    liveShowing = false;
    liveQueue = [];
    routeLayer.clearLayers();
    routeLines.forEach(clearRouteArrows);
    routeLines = [];
    fetchFocusGraph();
    // side panel: station card instead of the frame list
    var fl = $('#frames-list'), si = $('#station-info'), pt = $('#panel-title');
    if (fl) fl.hidden = true;
    if (si) { si.hidden = false; si.innerHTML = '<p class="muted">Cargando…</p>'; }
    if (pt) pt.textContent = (call === RX_ID) ? 'RX · Cobertura' : call;
    if (call !== RX_ID) fetchStationInfo(call);
  }

  function exitFocus() {
    focusMode = false;
    focusCall = null;
    rxLayer.clearLayers();
    var se = $('#search'); if (se) se.classList.remove('filter-active');
    markRangeBlink();
    var cf = $('#btn-clear-filter'); if (cf) cf.hidden = true;
    var fl = $('#frames-list'), si = $('#station-info'), pt = $('#panel-title');
    if (si) si.hidden = true;
    if (fl) fl.hidden = false;
    if (pt) pt.textContent = 'Tramas recientes';
    setMode(mode);   // rebuild the normal view for the current range
    applySearch();
  }

  // ----- station card (right panel) -----
  function fmtTs(ts) { return ts ? new Date(ts * 1000).toLocaleString() : '—'; }
  function agoTxt(ts, now) {
    if (!ts) return '—';
    var s = Math.max(0, (now || Math.floor(Date.now() / 1000)) - ts);
    if (s < 90) return 'hace ' + s + ' s';
    if (s < 5400) return 'hace ' + Math.round(s / 60) + ' min';
    if (s < 172800) return 'hace ' + Math.round(s / 3600) + ' h';
    return 'hace ' + Math.round(s / 86400) + ' días';
  }
  function fmtHMS(ts) {
    if (!ts) return '';
    var d = new Date(ts * 1000);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  // tracker label: callsign + last-seen time (HH:MM:SS) on a second line
  function trackerLabelText(call, ts) {
    var t = fmtHMS(ts);
    return esc(call) + (t ? '<span class="lbl-time">' + t + '</span>' : '');
  }
  function fetchStationInfo(call) {
    if (call === RX_ID) return;   // SDR uses the RX coverage card, not a station card
    fetch('api/station?callsign=' + encodeURIComponent(call) + '&range=' + encodeURIComponent(focusRange()))
      .then(function (r) { return r.json(); })
      .then(function (d) { if (focusMode && focusCall === call) renderStationInfo(d); })
      .catch(function () { });
  }
  function renderStationInfo(d) {
    var si = $('#station-info'); if (!si) return;
    if (!d || d.error || !d.callsign) { si.innerHTML = '<p class="muted">Sin datos de esta estación.</p>'; return; }
    var rl = (mode === 'live') ? 'En vivo' : (RANGE_LABEL[d.range] || d.range || '');
    var html = '<div class="si-call">' + esc(d.callsign) + '<span class="si-range">' + esc(rl) + '</span></div>';
    html += '<div class="si-sub">' + (d.n_contacts || 0) + ' estaciones contactadas</div>';
    html += '<button class="track-btn" data-call="' + esc(d.callsign) + '">' + (tracks.has(d.callsign) ? 'Ocultar ruta' : 'Ver ruta') + '</button>';
    html += '<div class="si-row"><span class="k">Primera vez</span><span class="v">' + esc(fmtTs(d.first_ts)) + '</span></div>';
    html += '<div class="si-row"><span class="k">Última vez</span><span class="v">' + esc(fmtTs(d.last_ts)) + ' (' + esc(agoTxt(d.last_ts, d.now)) + ')</span></div>';
    if (d.lat != null && d.lon != null) {
      html += '<div class="si-row"><span class="k">Posición</span><span class="v">' + Number(d.lat).toFixed(5) + ', ' + Number(d.lon).toFixed(5) + '</span></div>';
    }
    html += '<div class="si-row"><span class="k">Tramas</span><span class="v">' + (d.frames || 0) + '</span></div>';
    if (d.comment) html += '<div class="si-status">' + esc(d.comment) + '</div>';
    html += '<div class="si-title">Estadísticas</div><div class="si-chips">';
    (d.types || []).forEach(function (t) { html += '<span class="si-chip">' + esc(t.type) + ' <b>' + t.count + '</b></span>'; });
    html += '</div>';
    if (d.contacts && d.contacts.length) {
      html += '<div class="si-title">Contactos frecuentes</div>';
      d.contacts.forEach(function (c) {
        html += '<div class="si-contact"><button data-call="' + esc(c.callsign) + '">' + esc(c.callsign) + '</button><span class="n">' + c.count + '</span></div>';
      });
    }
    si.innerHTML = html;
  }

  // ----- autocomplete dropdown -----
  var suggestEl = $('#suggest');
  var suggestItems = [];
  var suggestActive = -1;
  function hideSuggest() { if (suggestEl) suggestEl.hidden = true; suggestActive = -1; }
  function fetchSuggest(q) {
    fetch('api/suggest?q=' + encodeURIComponent(q))
      .then(function (r) { return r.json(); })
      .then(function (d) { renderSuggest(d.suggestions || []); })
      .catch(function () { });
  }
  function renderSuggest(list) {
    if (!suggestEl) return;
    suggestItems = list; suggestActive = -1;
    if (!list.length) {
      suggestEl.innerHTML = '<div class="suggest-empty">Sin coincidencias</div>';
      suggestEl.hidden = false; return;
    }
    var html = '';
    list.forEach(function (s, i) {
      html += '<div class="suggest-item" data-i="' + i + '" data-call="' + esc(s.callsign) + '">' +
        '<span class="sg-call">' + esc(s.callsign) + '</span>' +
        '<span class="sg-meta">' + (s.frames || 0) + ' tramas</span></div>';
    });
    suggestEl.innerHTML = html;
    suggestEl.hidden = false;
  }
  function selectStation(call) {
    if (!call) return;
    if (searchEl) searchEl.value = call;
    searchQuery = call.toLowerCase();
    hideSuggest();
    enterFocus(call);
  }

  function clearFilter() {
    if (searchEl) searchEl.value = '';
    searchQuery = '';
    hideSuggest();
    if (trackerFocus) { trackerFocus = null; applyTrackerFocus(); return; }
    if (focusMode) exitFocus(); else applySearch();
  }
  var btnClearFilter = $('#btn-clear-filter');
  if (btnClearFilter) btnClearFilter.addEventListener('click', clearFilter);

  var btnTrackers24 = $('#btn-trackers24');
  if (btnTrackers24) btnTrackers24.addEventListener('click', function () {
    closeStats();
    trackers24On = !trackers24On;
    btnTrackers24.classList.toggle('active', trackers24On);
    trackerFocus = null;
    hideTrackerInfo();
    if (trackers24On) {
      // tracker 24h has its own range: hide the time-filter highlight
      document.querySelectorAll('.controls button[data-range]').forEach(function (b) {
        b.classList.remove('active');
      });
      // live routes belong to the normal view; keep only tracker trails here
      routeLayer.clearLayers();
      routeLines.forEach(clearRouteArrows);
      routeLines = [];
      updateRouteStat();
      // don't let queued live frames hijack the tracker view
      clearTrackerPulse();
      liveQueue = [];
      if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
      liveShowing = false;
      updateTrackerTracks();
      refreshRecentPanel();
      renderLive();
      fitTrackers();
      // tracks may still be loading: fit again once they have arrived
      setTimeout(function () { if (trackers24On) fitTrackers(); }, 1200);
    } else {
      clearTrackerPulse();
      updateTrackerTracks();   // clears the trails
      refreshRecentPanel();
      // back to the normal view and its time-filter highlight
      setMode(mode || 'live');
    }
  });

  // clicking the map background (not a station marker/label/cluster) clears the focus filter
  map.on('click', function (e) {
    var t = e.originalEvent ? e.originalEvent.target : null;
    var node = t;
    while (node && node !== map.getContainer()) {
      var cl = node.classList;
      if (cl && (cl.contains('leaflet-interactive') || cl.contains('leaflet-tooltip') ||
                 cl.contains('cluster-icon') || cl.contains('tracker-icon'))) return;
      node = node.parentNode;
    }
    if (focusMode) clearFilter();
    if (trackerFocus) { trackerFocus = null; applyTrackerFocus(); }
  });

  var searchEl = $('#search');
  if (searchEl) {
    searchEl.addEventListener('input', function () {
      var q = searchEl.value.trim();
      searchQuery = q.toLowerCase();
      if (focusDebounce) clearTimeout(focusDebounce);
      if (!q) {
        hideSuggest();
        if (focusMode) exitFocus(); else applySearch();
        return;
      }
      focusDebounce = setTimeout(function () { fetchSuggest(q); }, 200);
    });
    searchEl.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!suggestItems.length) return;
        e.preventDefault();
        suggestActive = (e.key === 'ArrowDown')
          ? (suggestActive + 1) % suggestItems.length
          : (suggestActive - 1 + suggestItems.length) % suggestItems.length;
        Array.prototype.forEach.call(suggestEl.children, function (el, i) {
          el.classList.toggle('active', i === suggestActive);
        });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        var pick = (suggestActive >= 0 && suggestItems[suggestActive]) ? suggestItems[suggestActive].callsign
          : (suggestItems.length ? suggestItems[0].callsign : resolveFocus(searchEl.value.trim()));
        if (pick) selectStation(pick);
      } else if (e.key === 'Escape') {
        hideSuggest();
      }
    });
    searchEl.addEventListener('blur', function () { setTimeout(hideSuggest, 150); });
  }
  if (suggestEl) suggestEl.addEventListener('mousedown', function (e) {
    var item = e.target.closest ? e.target.closest('.suggest-item') : null;
    if (item) { e.preventDefault(); selectStation(item.dataset.call); }
  });
  // clicking a frequent contact in the station card focuses that station
  document.addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('.si-contact button') : null;
    if (b) selectStation(b.dataset.call);
  });

  // live + focus: keep the ego network fresh from newly stored frames
  setInterval(function () { if (focusMode && mode === 'live') { fetchFocusGraph(); if (focusCall) fetchStationInfo(focusCall); } }, 8000);

  // ---------- recent frames panel ----------
  // a frame that belongs in the "tracker 24 h" panel: sent by a tracker
  // (SSID 0-10 + observed movement, digis included, filtered by the backend) and carrying a position
  function frameIsTrackerPos(f) {
    return !!(f && f.lat != null && f.lon != null && trackerSet.has(f.source));
  }
  function addRecentRow(f, prepend) {
    if (trackers24On && !frameIsTrackerPos(f)) return;
    var list = $('#frames-list');
    var row = document.createElement('div');
    row.className = 'frame-row';
    var t = new Date((f.ts || Date.now() / 1000) * 1000);
    var badge = '';
    if (f.ptype === 'message') badge = '<span class="fr-type msg" title="Mensaje APRS">✉</span>';
    else if (f.ptype === 'bulletin') badge = '<span class="fr-type bln" title="Boletín">📢</span>';
    else if (f.ptype === 'status') badge = '<span class="fr-type sts" title="Estado">ℹ</span>';
    else if (f.ptype === 'weather') badge = '<span class="fr-type wx" title="Meteorología">🌡</span>';
    var pathHtml = '';
    if (f.path && f.path.length) {
      pathHtml = '<div class="fr-path">via ' + f.path.map(function (h) {
        var c = String(h).replace(/\*+$/, '').trim();
        var isStation = c && !/^WIDE/i.test(c) &&
          ['TCPIP', 'TCPXX', 'NOGATE', 'RFONLY'].indexOf(c.toUpperCase()) === -1;
        return isStation ? '<span class="fr-call" data-call="' + esc(c) + '">' + esc(h) + '</span>' : esc(h);
      }).join(',') + '</div>';
    }
    row.innerHTML = '<div class="fr-top">' +
      '<span class="fr-src fr-call" data-call="' + esc(f.source) + '">' + esc(f.source) + '</span>' +
      '<span class="fr-arrow">›</span>' +
      '<span class="fr-dst">' + esc(f.destination) + '</span>' + badge +
      '<span class="fr-time">' + esc(t.toLocaleTimeString()) + '</span></div>' +
      pathHtml +
      (f.comment ? '<div class="fr-cmt">' + esc(f.comment) + '</div>' : '');
    row.dataset.search = [f.source, f.destination, (f.path || []).join(','),
                          f.comment, f.ptype].join(' ').toLowerCase();
    if (searchQuery && row.dataset.search.indexOf(searchQuery) === -1) row.style.display = 'none';
    if (prepend) list.insertBefore(row, list.firstChild);
    else list.appendChild(row);
    while (list.children.length > 120) list.removeChild(list.lastChild);
    $('#panel-count').textContent = '(' + list.children.length + ')';
  }

  // rebuild the frame list from stored data (used when the tracker filter toggles)
  var recentGen = 0;
  function refreshRecentPanel() {
    var list = $('#frames-list');
    if (!list) return;
    var gen = ++recentGen;
    if (trackers24On && !trackerSet.size) {
      list.innerHTML = '';
      $('#panel-count').textContent = '(0)';
      return;
    }
    var url = 'api/recent?limit=120';
    if (trackers24On) {
      var srcs = trackerFocus ? [trackerFocus] : (trackersList || []);
      url += '&sources=' + encodeURIComponent(srcs.join(','));
    }
    fetch(url)
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (gen !== recentGen) return;
        list.innerHTML = '';
        var shown = 0;
        (d.frames || []).forEach(function (f) {
          if (shown >= 120) return;
          if (trackers24On && !frameIsTrackerPos(f)) return;
          addRecentRow(f, false);
          shown++;
        });
        $('#panel-count').textContent = '(' + list.children.length + ')';
      })
      .catch(function () { });
  }

  // clicking a callsign in the frame list applies it as the station filter
  var framesListEl = $('#frames-list');
  if (framesListEl) framesListEl.addEventListener('click', function (e) {
    var el = e.target.closest ? e.target.closest('.fr-call') : null;
    if (!el || !el.dataset.call) return;
    selectStation(el.dataset.call);
  });

  // ---------- ingest live frames ----------
  function ingest(f) {
    if (f.id != null) {
      if (f.id <= lastId) return;
      lastId = f.id;
    }
    if (f.ts && f.ts > lastFrameTs) lastFrameTs = f.ts;
    addRecentRow(f, true);
    lastLiveFrame = f;
    if (focusMode) return;   // focus view refreshes from the DB; don't paint single frames
    totalFrames++;
    if (trackers24On) {
      // behave like the live view for 3 s, but only for the tracker that sent it
      pulseTrackerFrame(f);
      return;   // tracker 24h view is driven by trails, not live frames
    }
    liveQueue.push(f);
    if (liveQueue.length > 60) liveQueue.shift();
    pumpLive();
  }

  function updateStatus() {
    $('#stat-frames').textContent = totalFrames;
    var n = 0, l = 0;
    if (trackers24On) {
      n = trackerSet.size;
    } else {
      n = nodes.size;
      l = links.size;
    }
    $('#stat-nodes').textContent = n;
    $('#stat-links').textContent = l;
  }

  function updateAge() {
    var el = $('#stat-age'); if (!el) return;
    if (!lastFrameTs) { el.textContent = 'sin tramas'; return; }
    var s = Math.max(0, Math.round(Date.now() / 1000 - lastFrameTs));
    var txt = s < 90 ? s + 's' : (s < 5400 ? Math.round(s / 60) + ' min' : Math.round(s / 3600) + ' h');
    el.textContent = 'últ. trama hace ' + txt;
  }

  function updateDbInfo(ts, bytes) {
    var el = $('#dbinfo'); if (!el) return;
    var since = ts ? new Date(ts * 1000).toLocaleDateString() : '—';
    var mb = (bytes != null) ? (bytes / 1048576).toFixed(1) : '?';
    el.textContent = 'Datos desde: ' + since + ' · BD: ' + mb + ' MB';
  }

  // ---------- seeding + SSE ----------
  function seedFromGraph(range, cb) {
    fetch('api/graph?range=' + encodeURIComponent(range))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        (d.nodes || []).forEach(function (n) {
          nodes.set(n.callsign, {
            callsign: n.callsign, name: n.name, lat: n.lat, lon: n.lon,
            comment: n.comment, last_ts: n.last_ts, count: n.count, digi: n.role === 'digi'
          });
          if (n.role === 'digi') digiSet.add(n.callsign);
          knownCalls.add(n.callsign);
        });
        (d.links || []).forEach(function (e) {
          links.set(linkKey(e.a, e.b), { a: e.a, b: e.b, count: e.count, kind: e.kind || 'relay' });
        });
        totalFrames = (d.totals && d.totals.frames) || 0;
        updateDbInfo(d.earliest, d.db_bytes);
        renderLive();
        if (cb) cb();
      })
      .catch(function () { if (cb) cb(); });
  }

  function openSSE() {
    if (es) return;
    es = new EventSource('events');
    es.addEventListener('snapshot', function (ev) {
      try {
        var d = JSON.parse(ev.data), arr = d.frames || [], maxId = 0;
        arr.forEach(function (f) {
          if (f.id > maxId) maxId = f.id;
          if (f.ts && f.ts > lastFrameTs) lastFrameTs = f.ts;
        });
        if (maxId > lastId) lastId = maxId;
      } catch (e) { }
    });
    es.addEventListener('frame', function (ev) {
      try { ingest(JSON.parse(ev.data)); } catch (e) { }
    });
    es.onopen = function () { $('#live-dot').classList.add('on'); };
    es.onerror = function () { $('#live-dot').classList.remove('on'); };
    $('#live-dot').classList.add('on');
  }

  // ---------- mode switching ----------
  function setMode(r) {
    mode = r;
    // the tracker 24h toggle is independent: never let it borrow a range button
    document.querySelectorAll('.controls button[data-range]').forEach(function (b) {
      b.classList.toggle('active', !trackers24On && b.dataset.range === r);
    });
    markRangeBlink();
    if (focusMode) { focusFitPending = true; fetchFocusGraph(); if (focusCall) fetchStationInfo(focusCall); return; }
    if (r === 'live') {
      if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
      liveShowing = false;
      var newest = liveQueue.length ? liveQueue[liveQueue.length - 1] : lastLiveFrame;
      liveQueue = [];
      routeLayer.clearLayers();
      routeLines.forEach(clearRouteArrows);
      routeLines = [];
      if (newest) {
        liveQueue.push(newest);
        pumpLive();
      } else {
        rebuildLiveModel();
        fitted = false;
        renderLive();
        showLiveLabels();
        fitLive();
      }
    } else {
      routeLayer.clearLayers();
      routeLines.forEach(clearRouteArrows);
      routeLines = [];
      fetch('api/graph?range=' + encodeURIComponent(r))
        .then(function (resp) { return resp.json(); })
        .then(function (d) {
          var nm = new Map(), lm = new Map();
          (d.nodes || []).forEach(function (n) {
            nm.set(n.callsign, {
              callsign: n.callsign, name: n.name, lat: n.lat, lon: n.lon,
              comment: n.comment, last_ts: n.last_ts, count: n.count, digi: n.role === 'digi'
            });
            knownCalls.add(n.callsign);
          });
          (d.links || []).forEach(function (e) {
            lm.set(linkKey(e.a, e.b), { a: e.a, b: e.b, count: e.count, kind: e.kind || 'relay' });
          });
          fitted = false;
          render(nm, lm);
          totalFrames = (d.totals && d.totals.frames) || 0;
          updateDbInfo(d.earliest, d.db_bytes);
          $('#stat-frames').textContent = totalFrames;
          $('#stat-nodes').textContent = nm.size;
          $('#stat-links').textContent = lm.size;
        })
        .catch(function () { });
    }
  }

  document.querySelectorAll('.controls button[data-range]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      closeStats();
      // choosing a time range leaves the tracker 24h view
      if (trackers24On) {
        trackers24On = false;
        trackerFocus = null;
        hideTrackerInfo();
        if (btnTrackers24) btnTrackers24.classList.remove('active');
        clearTrackerPulse();
        updateTrackerTracks();   // clears the trails
        refreshRecentPanel();
      }
      setMode(btn.dataset.range);
    });
  });

  // initial load: open SSE first so the SDR is ordered to APRS ASAP,
  // then seed the map + last-minute routes from stored data.
  openSSE();
  fetch('api/recent?limit=120').then(function (r) { return r.json(); })
    .then(function (d) {
      var rf = d.frames || [];
      rf.forEach(function (f) {
        addRecentRow(f, false);
        if (f.ts && f.ts > lastFrameTs) lastFrameTs = f.ts;
      });
      seedFromGraph('day', function () {
        if (lastLiveFrame || liveShowing) { updateRouteStat(); return; }
        var recent1 = rf.filter(function (f) { return (f.ts || 0) > 0 && f.source; }).slice(0, 1).reverse();
        liveFrames = recent1.slice();
        if (recent1.length) lastLiveFrame = recent1[0];
        rebuildLiveModel();
        routeLines.forEach(function (x) { clearRouteArrows(x); routeLayer.removeLayer(x.poly); });
        routeLines = [];
        recent1.forEach(function (f) { addRoute(f); });
        renderLive();
        showLiveLabels();
        fitLive();
        updateRouteStat();
      });
    })
    .catch(function () { seedFromGraph('day'); });
  setInterval(pruneRoutes, 1000);
  setInterval(updateAge, 1000);
  updateAge();

  function profileLabel(h) {
    return h.owrx_profile_name || '';
  }

  function setSdrState(h) {
    var el = $('#stat-sdr'); if (!el) return;
    var note = $('#sdr-busy-note');
    if (h.sdr_busy) {
      var why = profileLabel(h);
      var msg = 'Otro cliente está usando el SDR' + (why ? ' en el preset «' + why + '»' : '') + '. Captura en pausa.';
      el.textContent = '⚠ SDR: ocupado' + (why ? ' (' + why + ')' : '');
      el.className = 'sdrstate busy';
      el.title = msg;
      if (note) { note.textContent = msg; note.hidden = false; }
    } else if (h.collecting) {
      el.textContent = 'SDR: capturando';
      el.className = 'sdrstate capturing';
      el.title = 'Capturando tramas LoRa APRS (también si otro cliente mira la misma pantalla APRS)';
      if (note) note.hidden = true;
    } else {
      el.textContent = 'SDR: libre';
      el.className = 'sdrstate';
      el.title = 'El SDR está libre; el colector se está conectando o reajustando';
      if (note) note.hidden = true;
    }
  }

  function pollHealth() {
    fetch('api/health').then(function (r) { return r.json(); }).then(function (h) {
      updateDbInfo(h.earliest, h.db_bytes);
      setSdrState(h);
    }).catch(function () { });
  }
  setInterval(pollHealth, 5000);
  pollHealth();

  var infoPanel = $('#info-panel');
  var btnInfo = $('#btn-info');
  var btnInfoClose = $('#btn-info-close');
  function openInfo() { if (infoPanel) { closeStats(); infoPanel.hidden = false; } }
  function closeInfo() { if (infoPanel) { infoPanel.hidden = true; setTimeout(function () { map.invalidateSize(); }, 0); } }
  if (btnInfo) btnInfo.addEventListener('click', function () { if (infoPanel && infoPanel.hidden) openInfo(); else closeInfo(); });
  if (btnInfoClose) btnInfoClose.addEventListener('click', closeInfo);

  // frames panel shown by default (list of frames on the right); collapsible via the button
  var panelEl = $('#panel');
  var btnPanel = $('#btn-panel');
  function refitMap() {
    setTimeout(function () {
      map.invalidateSize();
      if (fitPts && fitPts.length) { try { map.fitBounds(fitPts, FIT_OPTS); } catch (e) { } }
    }, 0);
  }
  if (panelEl) panelEl.hidden = false;
  if (btnPanel) btnPanel.classList.add('active');
  if (btnPanel) btnPanel.addEventListener('click', function () {
    if (!panelEl) return;
    panelEl.hidden = !panelEl.hidden;
    btnPanel.classList.toggle('active', !panelEl.hidden);
    refitMap();
  });

  // ---------- stats panel ----------
  var statsPanel = $('#stats-panel');
  var statsBody = $('#stats-body');
  var statsSummary = $('#stats-summary');
  var statsTabs = $('#stats-tabs');
  var statsData = null;
  var statsTab = 'hour';
  var btnStats = $('#btn-stats');

  function niceMax(m) {
    if (m <= 4) return 4;
    return Math.ceil(m / 4) * 4;   // múltiplo de 4 => ticks enteros (0, ¼, ½, ¾, 1)
  }

  function yAxisTicks(scaleMax) {
    var html = '';
    for (var i = 0; i <= 4; i++) {
      var frac = i / 4;
      html += '<span class="ytick" style="bottom:' + (frac * 100) + '%">' +
        Math.round(scaleMax * frac) + '</span>';
    }
    return html;
  }

  function barChart(bins, max, labelFn, titleFn, withAxis, kind) {
    var scaleMax = withAxis ? niceMax(max) : max;
    var cols = '', labels = '';
    bins.forEach(function (b) {
      var h = scaleMax > 0 ? Math.round(100 * b.c / scaleMax) : 0;
      cols += '<div class="col"><div class="bar" data-t="' + b.t + '" data-c="' + b.c +
        '" data-kind="' + (kind || '') + '" style="height:' + (b.c ? Math.max(h, 2) : 0) +
        '%" title="' + esc(titleFn(b)) + '"></div></div>';
      labels += '<span class="bl">' + esc(labelFn(b)) + '</span>';
    });
    var axis = withAxis ? '<div class="y-axis">' + yAxisTicks(scaleMax) + '</div>' : '';
    return '<div class="chart-wrap">' + axis +
      '<div class="chart-main"><div class="chart">' + cols + '</div>' +
      '<div class="chart-xlabels">' + labels + '</div></div></div>';
  }

  function statCallCell(cs) {
    return '<button class="stat-call" data-call="' + esc(cs) + '">' + esc(cs) + '</button>';
  }

  function renderStatsSummary(d) {
    if (!statsSummary) return;
    var t = d.totals || {};
    var since = t.earliest ? new Date(t.earliest * 1000).toLocaleDateString() : '—';
    var mb = t.db_bytes != null ? (t.db_bytes / 1048576).toFixed(1) : '?';
    statsSummary.innerHTML =
      '<span class="chip"><b>' + (t.frames || 0) + '</b> tramas</span>' +
      '<span class="chip"><b>' + (t.stations || 0) + '</b> estaciones</span>' +
      '<span class="chip">desde <b>' + esc(since) + '</b></span>' +
      '<span class="chip">BD <b>' + mb + ' MB</b></span>';
  }

  function renderStatsTab() {
    if (!statsBody || !statsData) return;
    var d = statsData;
    var html = '';
    if (statsTab === 'hour') {
      var hmax = 1;
      (d.hourly || []).forEach(function (b) { if (b.c > hmax) hmax = b.c; });
      html += '<div class="chart-title">Tramas por hora (últimas 24 h)</div>';
      html += barChart(d.hourly || [], hmax,
        function (b) { var h = new Date(b.t * 1000).getHours(); return h % 4 === 0 ? ('0' + h).slice(-2) : ''; },
        function (b) { return new Date(b.t * 1000).toLocaleString() + ' — ' + b.c + ' tramas'; }, true, 'hour');
    } else if (statsTab === 'day') {
      var dmax = 1;
      (d.daily || []).forEach(function (b) { if (b.c > dmax) dmax = b.c; });
      html += '<div class="chart-title">Tramas por día (últimos 30 días)</div>';
      html += barChart(d.daily || [], dmax,
        function (b) { var dt = new Date(b.t * 1000); return dt.getDate() % 5 === 1 ? dt.getDate() + '/' + (dt.getMonth() + 1) : ''; },
        function (b) { return new Date(b.t * 1000).toLocaleDateString() + ' — ' + b.c + ' tramas'; }, true, 'day');
    } else if (statsTab === 'stations') {
      html += '<div class="chart-title">Estaciones más activas (7 días)</div>' +
        '<table class="stat-table"><tr><th>Indicativo</th><th>Tramas</th><th>Última</th></tr>';
      (d.top || []).forEach(function (s) {
        html += '<tr><td>' + statCallCell(s.callsign) + '</td><td>' + s.count + '</td><td>' +
          esc(s.last_ts ? new Date(s.last_ts * 1000).toLocaleString() : '—') + '</td></tr>';
      });
      html += '</table>';
      if (!(d.top || []).length) html += '<p class="muted">Sin datos en los últimos 7 días.</p>';
    } else if (statsTab === 'digis') {
      html += '<div class="chart-title">Digipeaters más usados (7 días)</div>' +
        '<table class="stat-table"><tr><th>Indicativo</th><th>Retransmisiones</th></tr>';
      (d.digis || []).forEach(function (s) {
        html += '<tr><td>' + statCallCell(s.callsign) + '</td><td>' + s.count + '</td></tr>';
      });
      html += '</table>';
      if (!(d.digis || []).length) html += '<p class="muted">Sin datos en los últimos 7 días.</p>';
    } else if (statsTab === 'types') {
      html += '<div class="chart-title">Tipos de trama (7 días)</div>' +
        '<table class="stat-table"><tr><th>Tipo</th><th>Tramas</th></tr>';
      (d.types || []).forEach(function (s) {
        html += '<tr><td>' + esc(s.type) + '</td><td>' + s.count + '</td></tr>';
      });
      html += '</table>';
      if (!(d.types || []).length) html += '<p class="muted">Sin datos en los últimos 7 días.</p>';
    } else if (statsTab === 'freq') {
      html += '<div class="chart-title">Desvío de frecuencia (7 días) · peor → mejor</div>' +
        '<p class="muted fd-hint">Desvío respecto a 433,775 MHz (|AFC| medio). Menor desvío = mejor oscilador (TCXO). Hasta 50 estaciones.</p>';
      var fd = d.freqdev || [];
      if (!fd.length) {
        html += '<p class="muted">Aún no hay datos de desvío; se registran con las nuevas tramas.</p>';
      } else {
        html += '<table class="stat-table freqdev-table"><tr><th>#</th><th>Indicativo</th><th>Desvío medio</th><th>Máx</th><th>ppm</th><th>Tramas</th></tr>';
        fd.forEach(function (s, i) {
          var cls = s.avgdev > 1000 ? 'fd-bad' : (s.avgdev > 300 ? 'fd-mid' : 'fd-good');
          html += '<tr><td>' + (i + 1) + '</td><td>' + statCallCell(s.callsign) + '</td><td class="' + cls + '">' +
            s.avgdev + ' Hz</td><td>' + s.maxdev + ' Hz</td><td>' + s.ppm + '</td><td>' + s.count + '</td></tr>';
        });
        html += '</table>';
      }
    } else if (statsTab === 'records') {
      html += renderRecords(d.records || {});
    }
    statsBody.innerHTML = html;
  }

  function recCard(icon, title, value, sub, cls) {
    return '<div class="record-card ' + (cls || '') + '">' +
      '<div class="record-icon">' + icon + '</div>' +
      '<div class="record-title">' + esc(title) + '</div>' +
      '<div class="record-value">' + value + '</div>' +
      '<div class="record-sub">' + (sub || '—') + '</div>' +
      '</div>';
  }

  function recWhen(ts) {
    return ts ? esc(new Date(ts * 1000).toLocaleString()) : '—';
  }

  function recCall(cs) {
    return cs ? statCallCell(cs) : '—';
  }

  function renderRecords(r) {
    var html = '<div class="chart-title">Valores máximos y récords (7 días)</div>' +
      '<p class="muted">Los mejores y peores registros de la red en la última semana.</p>' +
      '<div class="record-grid">';

    var j = r.max_jump;
    html += recCard('🚀', 'Mayor salto detectado',
      j ? '<b>' + j.km + '</b> km' : '—',
      j ? recCall(j.callsign) + ' · en ' + j.dt + ' s · ' + recWhen(j.ts) : 'Sin datos de posición',
      'rec-jump');

    var f = r.farthest;
    html += recCard('📡', 'Estación más lejana del receptor',
      f ? '<b>' + f.km + '</b> km' : '—',
      f ? recCall(f.callsign) + ' · ' + recWhen(f.ts) : 'Sin datos de posición',
      'rec-far');

    var a = r.most_active;
    html += recCard('🏆', 'Estación más activa',
      a ? '<b>' + a.count + '</b> tramas' : '—',
      a ? recCall(a.callsign) + ' · última ' + recWhen(a.last_ts) : 'Sin datos',
      'rec-active');

    var dg = r.top_digi;
    html += recCard('🔁', 'Digipeater más usado',
      dg ? '<b>' + dg.count + '</b> retransmisiones' : '—',
      dg ? recCall(dg.callsign) : 'Sin datos',
      'rec-digi');

    var sn = r.best_snr;
    html += recCard('📶', 'Mejor SNR',
      sn ? '<b>' + sn.snr + '</b> dB' : '—',
      sn ? recCall(sn.callsign) + ' · ' + recWhen(sn.ts) : 'Sin datos',
      'rec-snr');

    var mn = r.min_freqdev;
    html += recCard('🎯', 'Menor desvío de frecuencia',
      mn ? '<b>' + mn.avgdev + '</b> Hz' : '—',
      mn ? recCall(mn.callsign) + ' · ' + mn.ppm + ' ppm · ' + mn.count + ' tramas' : 'Sin datos',
      'rec-fd-good');

    var mx = r.max_freqdev;
    html += recCard('⚠️', 'Mayor desvío de frecuencia',
      mx ? '<b>' + mx.avgdev + '</b> Hz' : '—',
      mx ? recCall(mx.callsign) + ' · ' + mx.ppm + ' ppm · ' + mx.count + ' tramas' : 'Sin datos',
      'rec-fd-bad');

    var ph = r.peak_hour;
    html += recCard('⏰', 'Hora punta (24 h)',
      ph ? '<b>' + ph.c + '</b> tramas' : '—',
      ph ? (('0' + new Date(ph.t * 1000).getHours()).slice(-2) + ':00–' +
        ('0' + (new Date((ph.t + 3600) * 1000).getHours())).slice(-2) + ':00') : 'Sin datos',
      'rec-hour');

    var pd = r.peak_day;
    html += recCard('📅', 'Día punta (30 días)',
      pd ? '<b>' + pd.c + '</b> tramas' : '—',
      pd ? esc(new Date(pd.t * 1000).toLocaleDateString()) : 'Sin datos',
      'rec-day');

    html += '</div>';
    return html;
  }

  function renderStats(d) {
    statsData = d;
    renderStatsSummary(d);
    renderStatsTab();
  }

  function loadStats(quiet) {
    if (!statsBody) return;
    if (!quiet) statsBody.innerHTML = '<p class="muted">Cargando…</p>';
    fetch('api/stats').then(function (r) { return r.json(); }).then(renderStats)
      .catch(function () { if (!quiet) statsBody.innerHTML = '<p class="muted">Error al cargar las estadísticas.</p>'; });
  }

  if (statsTabs) statsTabs.addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('[data-stats-tab]') : null;
    if (!b) return;
    statsTab = b.dataset.statsTab;
    Array.prototype.forEach.call(statsTabs.querySelectorAll('.stats-tab'), function (x) {
      var on = x === b;
      x.classList.toggle('active', on);
      x.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (statsPanel) statsPanel.scrollTop = 0;
    hideBarPopup();
    if (statsData) renderStatsTab(); else loadStats();
  });
  function openStats() { if (statsPanel) { closeInfo(); statsPanel.hidden = false; loadStats(); startStatsAuto(); } }
  function closeStats() { if (statsPanel) { stopStatsAuto(); statsPanel.hidden = true; setTimeout(function () { map.invalidateSize(); }, 0); } }
  if (btnStats) btnStats.addEventListener('click', function () { if (statsPanel && statsPanel.hidden) openStats(); else closeStats(); });
  var btnStatsClose = $('#btn-stats-close');
  var btnStatsRefresh = $('#btn-stats-refresh');
  if (btnStatsClose) btnStatsClose.addEventListener('click', closeStats);
  // auto-refresh every 30 s while the stats panel is open, with a live countdown
  // shown on the refresh button (click it to refresh immediately)
  var statsTimer = null, statsCountdown = 30;
  function statsRefreshLabel() {
    if (!btnStatsRefresh) return;
    btnStatsRefresh.textContent = '↻ ' + statsCountdown + ' s';
    btnStatsRefresh.title = 'Actualización automática cada 30 s · clic para actualizar ahora';
  }
  function startStatsAuto() {
    stopStatsAuto();
    statsCountdown = 30; statsRefreshLabel();
    statsTimer = setInterval(function () {
      statsCountdown--;
      if (statsCountdown <= 0) { loadStats(true); statsCountdown = 30; }
      statsRefreshLabel();
    }, 1000);
  }
  function stopStatsAuto() {
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    if (btnStatsRefresh) { btnStatsRefresh.textContent = 'Actualizar'; btnStatsRefresh.title = ''; }
  }
  if (btnStatsRefresh) btnStatsRefresh.addEventListener('click', function () {
    loadStats(true); statsCountdown = 30; statsRefreshLabel();
  });
  // popup con los valores de una barra al hacer clic
  var barPopup = document.createElement('div');
  barPopup.id = 'bar-popup';
  document.body.appendChild(barPopup);
  function hideBarPopup() { barPopup.style.display = 'none'; }
  function showBarPopup(bar) {
    var t = +bar.dataset.t, c = +bar.dataset.c, kind = bar.dataset.kind;
    var chart = bar.closest('.chart');
    var total = 0;
    if (chart) chart.querySelectorAll('.bar').forEach(function (x) { total += +x.dataset.c; });
    var pct = total > 0 ? Math.round(100 * c / total) : 0;
    var dt = new Date(t * 1000);
    var head, sub = dt.toLocaleDateString();
    if (kind === 'hour') {
      var h = dt.getHours();
      head = ('0' + h).slice(-2) + ':00–' + ('0' + ((h + 1) % 24)).slice(-2) + ':00';
    } else {
      head = dt.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
      sub = 'Día completo';
    }
    barPopup.innerHTML = '<div class="bp-head">' + esc(head) + '</div>' +
      '<div class="bp-sub">' + esc(sub) + '</div>' +
      '<div class="bp-val"><b>' + c + '</b> tramas</div>' +
      '<div class="bp-pct">' + pct + '% de ' + (kind === 'hour' ? 'las últimas 24 h' : 'los últimos 30 días') + '</div>';
    barPopup.style.display = 'block';
    var r = bar.getBoundingClientRect();
    var pw = barPopup.offsetWidth, ph = barPopup.offsetHeight;
    var left = Math.min(Math.max(8, r.left + r.width / 2 - pw / 2), window.innerWidth - pw - 8);
    var top = r.top - ph - 8;
    if (top < 8) top = r.bottom + 8;
    barPopup.style.left = left + 'px';
    barPopup.style.top = top + 'px';
  }
  document.addEventListener('click', function (e) {
    if (!(e.target.closest && (e.target.closest('.bar') || e.target.closest('#bar-popup')))) hideBarPopup();
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') hideBarPopup(); });
  window.addEventListener('scroll', hideBarPopup, true);

  if (statsBody) statsBody.addEventListener('click', function (e) {
    var bar = e.target.closest ? e.target.closest('.bar') : null;
    if (bar) { showBarPopup(bar); return; }
    var b = e.target.closest ? e.target.closest('.stat-call') : null;
    if (!b) return;
    selectStation(b.dataset.call);
    closeStats();
  });

  // deep link: #focus=CALLSIGN opens that station's focus view on load
  var fm = (location.hash || '').match(/focus=([A-Za-z0-9-]+)/);
  if (fm) setTimeout(function () { selectStation(fm[1].toUpperCase()); }, 1200);
})();
