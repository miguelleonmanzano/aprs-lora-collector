#!/usr/bin/env python3
# SPDX-License-Identifier: CC-BY-NC-4.0
# Copyright (c) 2026 miguelleonmanzano — APRS LoRa Collector
# Licencia CC BY-NC 4.0: uso NO comercial; atribución obligatoria al autor.
# https://github.com/miguelleonmanzano/aprs-lora-collector · ver LICENSE
#
# APRS LoRa realtime map + collector.
# - Keeps a persistent OpenWebRX+ WebSocket client. While the SDR is on our LoRa APRS
#   profile it decodes continuously (even if other clients watch the same APRS screen);
#   it idles the LoRa demod when another profile is selected, and retunes to ours when
#   the SDR becomes free again.
# - Stores every decoded frame in a local SQLite database.
# - Serves a small web app (stdlib http.server) with a live SSE stream and range queries.
import os
import re
import json
import time
import math
import base64
import struct
import socket
import sqlite3
import difflib
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs
from collections import deque

# ---------------- config ----------------
DB_PATH       = os.environ.get('APRS_DB', '/var/lib/aprs-web/aprs.db')
WEB_HOST      = os.environ.get('WEB_HOST', '0.0.0.0')
WEB_PORT      = int(os.environ.get('WEB_PORT', '8090'))
OWRX_HOST     = os.environ.get('OWRX_HOST', '127.0.0.1')
OWRX_PORT     = int(os.environ.get('OWRX_PORT', '8073'))
OWRX_PATH     = os.environ.get('OWRX_PATH', '/ws/')
PROFILE       = os.environ.get('OWRX_PROFILE', '')   # empty -> auto-detect by name
SITE_TITLE    = os.environ.get('SITE_TITLE', 'SDR APRS LoRa')
OWRX_SETTINGS = os.environ.get('OWRX_SETTINGS', '/var/lib/openwebrx/settings.json')
OFFSET_FREQ   = int(os.environ.get('OWRX_OFFSET', '0'))
PRIMARY_MOD   = os.environ.get('OWRX_PRIMARY', 'empty')
SECONDARY_MOD = os.environ.get('OWRX_SECONDARY', 'lora-aprs')

# SDR priority: OpenWebRX publishes its client count at /metrics.json (no SDR needed).
# The collector keeps a persistent WebSocket so it can follow the SDR's active profile.
# It decodes LoRa only while that profile is ours (433.775 MHz), even if other clients
# are watching the same APRS waterfall. If a client switches to another profile, the
# LoRa demod is idled; as soon as the SDR is free again it is retuned to our profile.
OWRX_METRICS  = os.environ.get('OWRX_METRICS', 'http://%s:%d/metrics.json' % (OWRX_HOST, OWRX_PORT))
SDR_POLL_SEC  = float(os.environ.get('APRS_SDR_POLL_SEC', '2'))
SDR_SELECT_COOLDOWN = float(os.environ.get('APRS_SDR_SELECT_COOLDOWN', '5'))
RECLAIM_WARN_SEC  = float(os.environ.get('APRS_RECLAIM_WARN_SEC', '12'))
def detect_profile():
    """(sdr_key, profile_id) of the first profile named *LoRa*APRS* in settings.json."""
    try:
        with open(OWRX_SETTINGS, encoding='utf-8') as f:
            s = json.load(f)
    except Exception:
        return None, ''
    found = []

    def walk(key, profiles):
        if isinstance(profiles, dict):
            it = profiles.items()
        elif isinstance(profiles, list):
            it = [(p.get('id'), p) for p in profiles if isinstance(p, dict)]
        else:
            return
        for pid, p in it:
            if isinstance(p, dict) and pid:
                name = (p.get('name') or '').lower()
                if 'lora' in name and 'aprs' in name:
                    found.append((key, pid))

    sdrs = s.get('sdrs', {})
    if isinstance(sdrs, dict):
        for key, v in sdrs.items():
            if isinstance(v, dict):
                walk(key, v.get('profiles'))
    elif isinstance(sdrs, list):
        for v in sdrs:
            if isinstance(v, dict):
                walk(v.get('key') or 'rtlsdr', v.get('profiles'))
    return found[0] if found else (None, '')


if not PROFILE:
    _sdr_key, _pid = detect_profile()
    if _pid:
        PROFILE = '%s|%s' % (_sdr_key, _pid)
PROFILE_ID    = PROFILE.split('|', 1)[1] if '|' in PROFILE else PROFILE
LORA_DSP_PARAMS = {'offset_freq': OFFSET_FREQ, 'mod': PRIMARY_MOD, 'squelch_level': -150,
                   'secondary_mod': SECONDARY_MOD, 'secondary_offset_freq': OFFSET_FREQ}
IDLE_DSP_PARAMS = {'secondary_mod': 'empty'}

# storage policy: keep frames for a while, but never let the DB grow beyond a cap
RETENTION_DAYS = int(os.environ.get('APRS_RETENTION_DAYS', '365'))
MAX_DB_MB      = int(os.environ.get('APRS_MAX_DB_MB', '256'))
PRUNE_SEC      = int(os.environ.get('APRS_PRUNE_SEC', '900'))

# Receiver / QTH anchor (from OpenWebRX receiver_gps / receiver_name)
RX_ID    = os.environ.get('RX_ID', 'SDR')
RX_LAT   = float(os.environ.get('RX_LAT', '38.9865'))
RX_LON   = float(os.environ.get('RX_LON', '-1.857'))
RX_LABEL = os.environ.get('RX_LABEL', 'EA5KGJ \u00b7 Albacete')

BASE_DIR   = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, 'static')

# LoRa APRS is local/regional: reject positions impossibly far from the receiver
# (corrupt decodes can yield coordinates on another continent).
MAX_POS_KM = float(os.environ.get('APRS_MAX_POS_KM', '1000'))

# corrupt decodes can place one point hundreds of km away: drop any point that
# would require an impossible speed from the previous one (keeps trails clean)
TRACK_MAX_KMH = float(os.environ.get('APRS_TRACK_MAX_KMH', '300'))

RANGES = {'1m': 60, '15m': 900, 'hour': 3600, '6h': 6 * 3600, '12h': 43200, 'day': 86400, 'week': 7 * 86400,
          'month': 30 * 86400, 'total': 50 * 365 * 86400}


def log(*a):
    print(time.strftime('%Y-%m-%d %H:%M:%S'), *a, flush=True)


# Receiver preset names (OpenWebRX "receiver" profiles), resolved from settings.json
# so the UI can show which preset occupies the SDR instead of the APRS frequency.
_profile_names = {'at': 0.0, 'map': {}}


def profile_names():
    now = time.time()
    if _profile_names['map'] and now - _profile_names['at'] < 300:
        return _profile_names['map']
    m = {}

    def walk(profiles):
        if isinstance(profiles, dict):
            it = profiles.items()
        elif isinstance(profiles, list):
            it = [(p.get('id'), p) for p in profiles if isinstance(p, dict)]
        else:
            return
        for pid, p in it:
            if isinstance(p, dict) and pid:
                m[pid] = p.get('name') or ''

    try:
        with open(OWRX_SETTINGS, encoding='utf-8') as f:
            s = json.load(f)
        sdrs = s.get('sdrs', {})
        if isinstance(sdrs, dict):
            for v in sdrs.values():
                if isinstance(v, dict):
                    walk(v.get('profiles'))
                elif isinstance(v, list):
                    for d in v:
                        if isinstance(d, dict):
                            walk(d.get('profiles'))
    except Exception as e:
        log('profile names load failed:', repr(e))
    _profile_names['at'] = now
    _profile_names['map'] = m
    return m


# ---------------- database ----------------
db_lock = threading.Lock()
db = None
recent = deque(maxlen=1500)
cond = threading.Condition()
_last_dedupe = {}
_trackers_cache = {'at': 0, 'data': []}

# viewers of the web app (only for stats); the collector follows SDR availability
viewers = 0
viewers_lock = threading.Lock()
collector_thread = None
collector_lock = threading.Lock()
stop_evt = threading.Event()
current_sock = None
collector_connecting = False
session_ready = False
sock_lock = threading.Lock()
send_lock = threading.Lock()
dsp_lock = threading.Lock()
owrx_users = 0
sdr_busy = False
sdr_profile_id = None
sdr_profile_mod = None
sdr_profile_center = None
dsp_state = None  # None = demod never started; 'idle' = secondary stopped; 'lora' = decoding
last_select = 0.0
reclaim_since = 0.0  # when the SDR became free but is still on a non-APRS preset


def init_db():
    global db
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    db = sqlite3.connect(DB_PATH, check_same_thread=False)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA journal_mode=WAL')
    db.execute('PRAGMA synchronous=NORMAL')
    try:
        if db.execute('PRAGMA auto_vacuum').fetchone()[0] != 2:
            db.execute('PRAGMA auto_vacuum=INCREMENTAL')
            db.execute('VACUUM')
            log('enabled incremental auto-vacuum')
    except Exception as e:
        log('auto_vacuum setup skipped:', repr(e))
    db.executescript('''
    CREATE TABLE IF NOT EXISTS frames(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        source TEXT, destination TEXT, path TEXT, ptype TEXT,
        lat REAL, lon REAL, symbol TEXT, comment TEXT,
        altitude REAL, speed REAL, course REAL,
        freq INTEGER, mode TEXT, raw TEXT, rawjson TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_frames_ts ON frames(ts);
    CREATE INDEX IF NOT EXISTS idx_frames_source ON frames(source);
    CREATE TABLE IF NOT EXISTS stations(
        callsign TEXT PRIMARY KEY,
        last_ts INTEGER, lat REAL, lon REAL,
        symbol TEXT, comment TEXT,
        last_frame_id INTEGER, frames_count INTEGER DEFAULT 0
    );
    ''')
    for col, decl in (('corrected_from', 'TEXT'), ('afc', 'REAL'), ('snr', 'REAL'), ('dre', 'REAL')):
        try:
            db.execute('ALTER TABLE frames ADD COLUMN %s %s' % (col, decl))
        except sqlite3.OperationalError:
            pass  # column already exists
    db.commit()
    log('db ready:', DB_PATH)


def _haversine_km(lat1, lon1, lat2, lon2):
    R = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(min(1.0, math.sqrt(a)))


def _drop_teleports(pts):
    """Drop points implying an impossible speed from the previous kept point."""
    out = []
    for p in pts:
        if out:
            q = out[-1]
            dt = max(1.0, float(p['ts'] - q['ts']))
            d = _haversine_km(q['lat'], q['lon'], p['lat'], p['lon'])
            if d * 3600.0 / dt > TRACK_MAX_KMH:
                continue
        out.append(p)
    return out


def position_sane(lat, lon):
    if lat is None or lon is None:
        return True
    try:
        lat = float(lat)
        lon = float(lon)
    except (TypeError, ValueError):
        return False
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        return False
    if abs(lat) < 0.001 and abs(lon) < 0.001:
        return False
    return _haversine_km(lat, lon, RX_LAT, RX_LON) <= MAX_POS_KM


# ---------------- callsign correction for bad-CRC decodes ----------------
# A failed LoRa CRC means bit errors: the callsign may be a corrupted variant of a
# real station (GA5KGJ-5 -> EA5KGJ-5, FB5KGJ-15 -> EA5KGJ-15). When the evidence
# points unambiguously to one established station we correct it; otherwise we drop
# the frame. Frames with a valid CRC are always trusted as-is, so a real nearby
# station (e.g. EA5KGJ-14) is never merged into EA5KGJ-11/-15/-17.
CORRECT_MIN_ESTABLISHED = int(os.environ.get('APRS_CORRECT_MIN_ESTABLISHED', '5'))
CORRECT_RECENT_DAYS     = float(os.environ.get('APRS_CORRECT_RECENT_DAYS', '30'))
CORRECT_MAX_DIST        = int(os.environ.get('APRS_CORRECT_MAX_DIST', '2'))
CORRECT_MIN_SCORE       = int(os.environ.get('APRS_CORRECT_MIN_SCORE', '6'))
CORRECT_MARGIN          = int(os.environ.get('APRS_CORRECT_MARGIN', '2'))
CORRECT_POS_MAX_KM      = float(os.environ.get('APRS_CORRECT_POS_MAX_KM', '100'))

_est_cache = {'at': 0.0, 'map': {}}


def _lev(a, b, cap=2):
    """Levenshtein distance, early-exit once it is known to exceed cap."""
    if a == b:
        return 0
    if abs(len(a) - len(b)) > cap:
        return cap + 1
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        rowmin = i
        for j, cb in enumerate(b, 1):
            v = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb))
            cur.append(v)
            if v < rowmin:
                rowmin = v
        if rowmin > cap:
            return cap + 1
        prev = cur
    return prev[-1]


def _ssid(cs):
    return cs.rsplit('-', 1)[1] if '-' in cs else ''


def ssid_num(cs):
    m = re.search(r'-(\d+)$', cs or '')
    return int(m.group(1)) if m else None


_moved_cache = {'at': 0.0, 'set': set()}


def moved_calls():
    """Callsigns with observed position variation: more than one distinct
    position (~1 m precision) anywhere in the retained history."""
    now = time.time()
    if _moved_cache['at'] and now - _moved_cache['at'] < 60:
        return _moved_cache['set']
    with db_lock:
        rows = db.execute(
            "SELECT source FROM frames "
            "WHERE lat IS NOT NULL AND lon IS NOT NULL AND source IS NOT NULL "
            "GROUP BY source "
            "HAVING COUNT(DISTINCT ROUND(lat,5) || ',' || ROUND(lon,5)) > 1").fetchall()
    s = {r['source'] for r in rows}
    _moved_cache['at'] = now
    _moved_cache['set'] = s
    return s


def is_tracker(cs, role=None):
    """Tracker = SSID 0-9 AND observed position variation (even a tiny one).
    A fixed beacon with a tracker-style SSID is just a station; digis/rx never."""
    if role in ('digi', 'rx'):
        return False
    n = ssid_num(cs)
    return n is not None and 0 <= n <= 9 and cs in moved_calls()


def _norm_comment(c):
    return re.sub(r'[^a-z0-9 ]', '', str(c or '').lower()).strip()


def _comment_sim(a, b):
    if not a and not b:
        return 0.5            # both silent: weak evidence
    if not a or not b:
        return 0.0
    return difflib.SequenceMatcher(None, a, b).ratio()


def get_established():
    """Cache of well-known stations used as correction targets (refreshed each 60 s)."""
    now = time.time()
    if _est_cache['map'] and now - _est_cache['at'] < 60:
        return _est_cache['map']
    cutoff = now - CORRECT_RECENT_DAYS * 86400
    m = {}
    with db_lock:
        for r in db.execute(
                'SELECT callsign, lat, lon, comment FROM stations '
                'WHERE frames_count >= ? AND last_ts > ?',
                (CORRECT_MIN_ESTABLISHED, cutoff)):
            m[r['callsign']] = {'lat': r['lat'], 'lon': r['lon'],
                                'comment': _norm_comment(r['comment']), 'dest': '', '_dn': 0}
        if m:
            marks = ','.join('?' for _ in m)
            for r in db.execute(
                    'SELECT source, destination, COUNT(*) n FROM frames '
                    'WHERE ts > ? AND source IN (%s) GROUP BY source, destination' % marks,
                    (now - 7 * 86400,) + tuple(m)):
                info = m.get(r['source'])
                if info and r['destination'] and r['n'] > info['_dn']:
                    info['_dn'] = r['n']
                    info['dest'] = str(r['destination']).upper()
    for info in m.values():
        info.pop('_dn', None)
    _est_cache['at'] = now
    _est_cache['map'] = m
    return m


def _resolve_bad_crc(src, v):
    """Return (final_source, corrected_from) for a bad-CRC frame, or None to drop it."""
    est = get_established()
    if src in est:
        return (src, None)                 # already a known station: trust the callsign
    fcomment = _norm_comment(v.get('comment'))
    flat, flon = v.get('lat'), v.get('lon')
    fdest = str(v.get('destination') or '').upper()
    fssid = _ssid(src)
    scored = []
    for cs, info in est.items():
        d = _lev(src, cs, CORRECT_MAX_DIST)
        if d > CORRECT_MAX_DIST:
            continue
        s = 3 - d                          # closer callsign = stronger
        if fssid == _ssid(cs):
            s += 2
        s += round(_comment_sim(fcomment, info['comment']) * 4)
        if info['dest'] and fdest == info['dest']:
            s += 1
        if flat is not None and flon is not None and info['lat'] is not None and info['lon'] is not None:
            try:
                km = _haversine_km(float(flat), float(flon), info['lat'], info['lon'])
                if km <= 25:
                    s += 2
                elif km > 150:
                    s -= 3
            except (TypeError, ValueError):
                pass
        scored.append((s, cs))
    if not scored:
        return None
    scored.sort(key=lambda x: (-x[0], x[1]))
    best_s, best_cs = scored[0]
    if best_s < CORRECT_MIN_SCORE:
        return None
    if len(scored) > 1 and best_s - scored[1][0] < CORRECT_MARGIN:
        return None                        # ambiguous: do not guess
    return (best_cs, src)


def _sanitize_corrected_position(src, v):
    """A bad-CRC frame may also carry corrupt coordinates: drop them if implausible."""
    info = get_established().get(src)
    if not info or info['lat'] is None or info['lon'] is None:
        return
    lat, lon = v.get('lat'), v.get('lon')
    if lat is None or lon is None:
        return
    try:
        km = _haversine_km(float(lat), float(lon), info['lat'], info['lon'])
    except (TypeError, ValueError):
        return
    if km > CORRECT_POS_MAX_KM:
        log('STRIP implausible position', src, round(km), 'km from known site')
        v['lat'] = None
        v['lon'] = None


def store_frame(v):
    src = v.get('source')
    if not src:
        return
    src = str(src).upper()
    v['source'] = src
    crc = v.get('crc')
    corrected_from = None
    if crc is not None and crc != 1:
        res = _resolve_bad_crc(src, v)
        if res is None:
            log('DROP uncorrectable bad-CRC', src, 'crc=', crc, 'snr=', v.get('snr'))
            return
        src, corrected_from = res
        v['source'] = src
        if corrected_from:
            log('CORRECT', corrected_from, '->', src, 'crc=', crc)
        _sanitize_corrected_position(src, v)
    raw = v.get('raw') or ''
    key = src + '|' + raw
    now = time.time()
    prev = _last_dedupe.get(key)
    if prev is not None and now - prev < 2.0:
        return
    _last_dedupe[key] = now
    if len(_last_dedupe) > 5000:
        _last_dedupe.clear()

    ts = int(now)
    path = v.get('path')
    if isinstance(path, list):
        path_s = ','.join(str(p) for p in path)
    else:
        path_s = str(path) if path else ''
    lat = v.get('lat')
    lon = v.get('lon')
    if lat is not None and lon is not None and not position_sane(lat, lon):
        log('DROP implausible position', src, lat, lon)
        return
    sym = v.get('symbol')
    if isinstance(sym, dict):
        sym = sym.get('symbol', '')

    ptype = v.get('type')
    comment = v.get('comment')
    # OpenWebRX delivers messages/status in their own fields; normalize for display.
    if not comment:
        if v.get('addressee') is not None and v.get('message') is not None:
            text = str(v.get('message'))
            if '{' in text:
                text = text.rsplit('{', 1)[0]
            comment = '\u2192 %s: %s' % (str(v.get('addressee')).strip(), text.strip())
            ptype = ptype or 'message'
        elif v.get('status'):
            comment = str(v.get('status'))
            ptype = ptype or 'status'
    if not ptype and str(v.get('destination') or '').upper().startswith('BLN'):
        ptype = 'bulletin'
    rawjson = None
    if ptype in ('message', 'bulletin', 'status', 'weather', 'telemetry'):
        try:
            rawjson = json.dumps(v, ensure_ascii=False)
        except Exception:
            rawjson = None

    # attach coordinates of any intermediary (path) nodes whose position is already known,
    # so the live map can place them the moment a frame relays through them.
    hop_pos = {}
    if path_s:
        hop_calls = parse_hops(path_s)
        if hop_calls:
            marks = ','.join('?' for _ in hop_calls)
            with db_lock:
                for hr in db.execute(
                        'SELECT callsign,lat,lon,comment,symbol FROM stations '
                        'WHERE callsign IN (%s) AND lat IS NOT NULL' % marks, hop_calls):
                    hop_pos[hr['callsign']] = {'lat': hr['lat'], 'lon': hr['lon'],
                                               'comment': hr['comment'] or '',
                                               'symbol': hr['symbol']}

    with db_lock:
        cur = db.execute(
            '''INSERT INTO frames(ts,source,destination,path,ptype,lat,lon,symbol,comment,
                                  altitude,speed,course,freq,mode,raw,rawjson,corrected_from,afc,snr,dre)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
            (ts, src, v.get('destination'), path_s, ptype, lat, lon, sym,
             comment, v.get('altitude'), v.get('speed'), v.get('course'),
             v.get('freq'), v.get('mode'), raw, rawjson, corrected_from,
             v.get('afc'), v.get('snr'), v.get('dre')))
        fid = cur.lastrowid
        if lat is not None and lon is not None:
            db.execute(
                '''INSERT INTO stations(callsign,last_ts,lat,lon,symbol,comment,last_frame_id,frames_count)
                   VALUES(?,?,?,?,?,?,?,1)
                   ON CONFLICT(callsign) DO UPDATE SET
                     last_ts=excluded.last_ts, lat=excluded.lat, lon=excluded.lon,
                     symbol=excluded.symbol, comment=excluded.comment,
                     last_frame_id=excluded.last_frame_id,
                     frames_count=stations.frames_count+1''',
                (src, ts, lat, lon, sym, comment, fid))
        else:
            db.execute(
                '''INSERT INTO stations(callsign,last_ts,frames_count) VALUES(?,?,1)
                   ON CONFLICT(callsign) DO UPDATE SET last_ts=excluded.last_ts,
                     frames_count=stations.frames_count+1''',
                (src, ts))
        db.commit()

    frame = {'id': fid, 'ts': ts, 'source': src, 'destination': v.get('destination'),
             'path': v.get('path') if isinstance(v.get('path'), list) else ([path_s] if path_s else []),
             'ptype': ptype, 'lat': lat, 'lon': lon, 'symbol': sym,
             'comment': comment, 'altitude': v.get('altitude'),
             'speed': v.get('speed'), 'course': v.get('course'),
             'freq': v.get('freq'), 'mode': v.get('mode'), 'raw': raw,
             'corrected_from': corrected_from}
    if hop_pos:
        frame['hop_pos'] = hop_pos
    with cond:
        recent.append(frame)
        cond.notify_all()
    log('FRAME', src, '>', v.get('destination'), 'lat=', lat, 'lon=', lon)


# ---------------- storage recycling ----------------
def db_file_bytes():
    total = 0
    for suffix in ('', '-wal', '-shm'):
        try:
            total += os.path.getsize(DB_PATH + suffix)
        except OSError:
            pass
    return total


def _reclaim():
    # give freed pages back to the filesystem and shrink the WAL
    try:
        db.execute('PRAGMA incremental_vacuum')
        db.commit()
    except Exception:
        pass
    try:
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    except Exception:
        pass


def prune_db():
    removed = 0
    cutoff = int(time.time()) - RETENTION_DAYS * 86400
    with db_lock:
        # drop frames older than the retention window, in chunks to avoid long locks
        while True:
            cur = db.execute('DELETE FROM frames WHERE id IN '
                             '(SELECT id FROM frames WHERE ts < ? LIMIT 5000)', (cutoff,))
            n = cur.rowcount
            db.commit()
            if n > 0:
                removed += n
            if n < 5000:
                break
        _reclaim()
        # hard cap: if the files still exceed the limit, drop the oldest frames
        max_bytes = MAX_DB_MB * 1024 * 1024
        while db_file_bytes() > max_bytes:
            cur = db.execute('DELETE FROM frames WHERE id IN '
                             '(SELECT id FROM frames ORDER BY id LIMIT 2000)')
            n = cur.rowcount
            db.commit()
            if n <= 0:
                break
            removed += n
            _reclaim()
    if removed:
        log('retention: removed', removed, 'frames; db_bytes=', db_file_bytes())


def prune_loop():
    while True:
        time.sleep(PRUNE_SEC)
        try:
            prune_db()
        except Exception as e:
            log('prune error:', repr(e))


# ---------------- minimal websocket client ----------------
def _recvn(sock, n):
    buf = b''
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError('socket closed')
        buf += chunk
    return buf


def ws_open(host, port, path):
    s = socket.create_connection((host, port), timeout=20)
    s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    key = base64.b64encode(os.urandom(16)).decode()
    req = ('GET %s HTTP/1.1\r\nHost: %s:%d\r\nUpgrade: websocket\r\n'
           'Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\n'
           'Sec-WebSocket-Version: 13\r\n\r\n') % (path, host, port, key)
    s.sendall(req.encode())
    head = b''
    while not head.endswith(b'\r\n\r\n'):
        c = s.recv(1)
        if not c:
            raise ConnectionError('handshake closed')
        head += c
        if len(head) > 65536:
            raise ConnectionError('handshake too large')
    status = head.split(b'\r\n', 1)[0].decode('latin1')
    if '101' not in status:
        raise ConnectionError('ws handshake failed: ' + status)
    return s


def ws_send(sock, opcode, payload):
    if isinstance(payload, str):
        payload = payload.encode('utf-8')
    header = bytearray([0x80 | opcode])
    n = len(payload)
    mask = os.urandom(4)
    if n < 126:
        header.append(0x80 | n)
    elif n < 65536:
        header.append(0x80 | 126)
        header += struct.pack('!H', n)
    else:
        header.append(0x80 | 127)
        header += struct.pack('!Q', n)
    header += mask
    masked = bytes(payload[i] ^ mask[i & 3] for i in range(n))
    sock.sendall(bytes(header) + masked)


def ws_recv(sock):
    b = _recvn(sock, 2)
    b1, b2 = b[0], b[1]
    opcode = b1 & 0x0f
    masked = b2 & 0x80
    ln = b2 & 0x7f
    if ln == 126:
        ln = struct.unpack('!H', _recvn(sock, 2))[0]
    elif ln == 127:
        ln = struct.unpack('!Q', _recvn(sock, 8))[0]
    mask = _recvn(sock, 4) if masked else b''
    data = _recvn(sock, ln) if ln else b''
    if masked:
        data = bytes(data[i] ^ mask[i & 3] for i in range(ln))
    return opcode, data


# ---------------- rescue parser ----------------
# OpenWebRX only recognizes compressed positions when the first char is '/' or '\'.
# Overlay-compressed packets (e.g. "!L:D.2...") raise inside its parser and the
# decoded-frame call fails, but the raw JSON (with base64 payload) is still sent to us.
# We decode those few bytes here so those stations are not silently dropped.
_B91_LAT = 380926.0
_B91_LON = 190463.0
_APRS_RE = re.compile(r'^([A-Za-z0-9-]+)>((?:[A-Za-z0-9-]+\*?,)*[A-Za-z0-9-]+\*?):(.*)$', re.S)
_UNCOMPRESSED_RE = re.compile(r'^(\d{2})(\d{2}\.\d{2})([NS])(.)(\d{3})(\d{2}\.\d{2})([EW])')
_MSG_RE = re.compile(r'^:([^:]+):(.*)$', re.S)


def _base91(s):
    v = 0
    for ch in s:
        v = v * 91 + (ord(ch) - 33)
    return v


def _decode_compressed(body):
    if len(body) < 10:
        return None
    lat = 90.0 - _base91(body[1:5]) / _B91_LAT
    lon = _base91(body[5:9]) / _B91_LON - 180.0
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        return None
    return round(lat, 6), round(lon, 6), body[9], body[13:].strip()


def _decode_uncompressed(body):
    m = _UNCOMPRESSED_RE.match(body)
    if not m:
        return None
    lat = int(m.group(1)) + float(m.group(2)) / 60.0
    if m.group(3) == 'S':
        lat = -lat
    lon = int(m.group(5)) + float(m.group(6)) / 60.0
    if m.group(7) == 'W':
        lon = -lon
    sym = body[18] if len(body) > 18 else ''
    return round(lat, 6), round(lon, 6), sym, body[19:].strip()


def parse_rescue(txt):
    m = _APRS_RE.match(txt.strip())
    if not m:
        return None
    src = m.group(1).upper()
    path = [p for p in m.group(2).split(',') if p]
    info = m.group(3).replace('\x00', '')
    dest = path[0] if path else ''
    hops = path[1:] if len(path) > 1 else []
    res = {'source': src, 'destination': dest, 'path': hops, 'type': 'regular',
           'lat': None, 'lon': None, 'symbol': '', 'comment': '', 'mode': 'LORA'}
    if info[:1] in ('!', '='):
        body = info[1:]
        dec = None
        if len(body) >= 10 and not body[0].isdigit():
            dec = _decode_compressed(body)
        if dec is None and len(body) >= 19:
            dec = _decode_uncompressed(body)
        if dec is None and len(body) >= 13:
            dec = _decode_compressed(body)
        if dec:
            res['lat'], res['lon'], res['symbol'], res['comment'] = dec
            res['type'] = 'regular' if body[0].isdigit() else 'compressed'
            if res['symbol'] == '_':
                res['type'] = 'weather'
    elif info[:1] == ':':
        mm = _MSG_RE.match(info)
        if mm:
            text = mm.group(2)
            msgid = ''
            if '{' in text:
                text, msgid = text.rsplit('{', 1)
            res['type'] = 'message'
            res['addressee'] = mm.group(1).strip()
            res['msgid'] = msgid
            res['comment'] = '\u2192 %s: %s' % (res['addressee'], text.strip())
        else:
            res['type'] = 'other'
            res['comment'] = info[:200]
    elif info[:1] == '>':
        res['type'] = 'status'
        res['comment'] = info[1:201]
    elif dest.upper().startswith('BLN'):
        res['type'] = 'bulletin'
        res['comment'] = info[:200]
    else:
        res['type'] = 'other'
        res['comment'] = info[:200]
    return res


def decode_payload_frame(val):
    payload = val.get('payload')
    if not payload:
        return None
    try:
        raw = base64.b64decode(payload)
    except Exception:
        return None
    if len(raw) < 4 or raw[0] != 0x3C or raw[1] != 0xFF or raw[2] != 0x01:
        return None
    txt = raw[3:].split(b'\x00', 1)[0].decode('latin-1', 'replace')
    frame = parse_rescue(txt)
    if not frame:
        return None
    frame['raw'] = raw.hex()
    frame['freq'] = val.get('freq')
    frame['mode'] = 'LORA'
    frame['crc'] = val.get('crc')
    frame['afc'] = val.get('afc')
    frame['snr'] = val.get('snr')
    frame['dre'] = val.get('dre')
    return frame


# ---------------- collector (persistent; follows the SDR profile) ----------------
def run_session(stop):
    global current_sock, collector_connecting, session_ready, sdr_profile_id, sdr_profile_mod, sdr_profile_center, dsp_state
    collector_connecting = True
    try:
        s = ws_open(OWRX_HOST, OWRX_PORT, OWRX_PATH)
        with sock_lock:
            current_sock = s
    finally:
        collector_connecting = False
    try:
        log('ws connected to %s:%d' % (OWRX_HOST, OWRX_PORT))
        ws_send(s, 0x1, 'SERVER DE CLIENT client=openwebrx.js type=receiver')

        deadline = time.time() + 8
        while time.time() < deadline and not stop.is_set():
            try:
                op, data = ws_recv(s)
            except socket.timeout:
                break
            if op == 0x1 and b'CLIENT DE SERVER' in data:
                log('server hello:', data.decode('latin1', 'replace')[:90])
                break
            if op == 0x8:
                raise ConnectionError('closed during hello')

        if stop.is_set():
            return
        with sock_lock:
            session_ready = True
        log('ws ready; following the active SDR profile')
        s.settimeout(None)

        while not stop.is_set():
            op, data = ws_recv(s)
            if op == 0x1:
                try:
                    msg = json.loads(data.decode('utf-8', 'replace'))
                except Exception:
                    continue
                t = msg.get('type')
                if t == 'config':
                    val = msg.get('value')
                    if not isinstance(val, dict):
                        continue
                    pid = val.get('profile_id')
                    if not pid:
                        continue
                    if 'start_mod' in val and val.get('start_mod') is not None:
                        sdr_profile_mod = val.get('start_mod')
                    if 'center_freq' in val and val.get('center_freq') is not None:
                        sdr_profile_center = val.get('center_freq')
                    if pid != sdr_profile_id:
                        sdr_profile_id = pid
                        log('SDR profile:', pid, 'center=', sdr_profile_center,
                            'mod=', sdr_profile_mod)
                    if pid == PROFILE_ID:
                        ensure_dsp_lora()
                    else:
                        ensure_dsp_idle()
                elif t == 'secondary_demod':
                    if dsp_state != 'lora':
                        continue
                    val = msg.get('value')
                    if isinstance(val, dict):
                        if val.get('source'):
                            store_frame(val)
                        elif val.get('payload'):
                            rf = decode_payload_frame(val)
                            if rf:
                                log('RESCUE', rf['source'], 'lat=', rf.get('lat'), 'lon=', rf.get('lon'))
                                store_frame(rf)
                elif t in ('sdr_error', 'demodulator_error'):
                    log('server error:', msg)
            elif op == 0x8:
                raise ConnectionError('server closed')
            elif op == 0x9:
                ws_send(s, 0xA, data)
            # binary (spectrum/audio) ignored
    finally:
        with sock_lock:
            if current_sock is s:
                current_sock = None
                session_ready = False
                sdr_profile_id = None
                sdr_profile_mod = None
                sdr_profile_center = None
        with dsp_lock:
            dsp_state = None
        try:
            s.close()
        except Exception:
            pass


def collector_loop(stop):
    while not stop.is_set():
        try:
            run_session(stop)
        except Exception as e:
            if stop.is_set():
                break
            log('collector session ended:', repr(e))
            if stop.wait(5):
                break


def collector_connected():
    with sock_lock:
        return current_sock is not None


def collector_running():
    with collector_lock:
        return (collector_thread is not None and collector_thread.is_alive()
                and not stop_evt.is_set())


def collector_owned_slots():
    # how many of the OpenWebRX clients reported by /metrics.json are ours
    return 1 if collector_connected() else 0


def fetch_owrx_users():
    with urllib.request.urlopen(OWRX_METRICS, timeout=5) as r:
        data = json.loads(r.read().decode('utf-8', 'replace'))
    return int(data.get('openwebrx', {}).get('users', 0))


def send_ws(obj):
    with sock_lock:
        s = current_sock
    if s is None:
        return False
    try:
        data = json.dumps(obj)
        with send_lock:
            ws_send(s, 0x1, data)
        return True
    except Exception as e:
        log('ws send failed:', repr(e))
        return False


def ensure_dsp_lora():
    global dsp_state
    with dsp_lock:
        if dsp_state == 'lora':
            return
        if dsp_state is None:
            if not send_ws({'type': 'dspcontrol', 'action': 'start'}):
                return
        if send_ws({'type': 'dspcontrol', 'params': LORA_DSP_PARAMS}):
            dsp_state = 'lora'
            log('APRS DSP active (SDR on LoRa APRS profile)')


def ensure_dsp_idle():
    global dsp_state
    with dsp_lock:
        if dsp_state != 'lora':
            return
        if send_ws({'type': 'dspcontrol', 'params': IDLE_DSP_PARAMS}):
            dsp_state = 'idle'
            log('APRS DSP idle (SDR on another profile)')


def start_collector():
    global collector_thread, stop_evt
    with collector_lock:
        if collector_thread is not None and collector_thread.is_alive():
            return
        stop_evt = threading.Event()
        collector_thread = threading.Thread(target=collector_loop, args=(stop_evt,), daemon=True)
        collector_thread.start()
        log('starting persistent APRS collector')


def stop_collector():
    with collector_lock:
        stop_evt.set()
        with sock_lock:
            s = current_sock
        if s is not None:
            try:
                s.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass
            try:
                s.close()
            except Exception:
                pass
        log('stopping APRS collector')


def supervisor_tick(users):
    global owrx_users, sdr_busy, last_select, reclaim_since
    real = max(0, users - collector_owned_slots())
    owrx_users = users
    mine = (sdr_profile_id == PROFILE_ID)
    sdr_busy = real > 0 and not mine
    if not session_ready:
        return
    if real > 0:
        # another client is connected: only decode if they are on our APRS profile
        reclaim_since = 0.0
        if mine:
            ensure_dsp_lora()
        else:
            ensure_dsp_idle()
        return
    # No other clients: the SDR must be on LoRa APRS so the app can capture.
    if mine:
        reclaim_since = 0.0
        ensure_dsp_lora()
        return
    # On a different preset (or unknown): retune to LoRa APRS and keep retrying
    # until the profile actually switches back (a single selectprofile may not stick).
    if not PROFILE_ID:
        return          # no profile configured: nothing to retune to
    ensure_dsp_idle()
    now = time.time()
    if reclaim_since == 0.0:
        reclaim_since = now
    if now - last_select >= SDR_SELECT_COOLDOWN:
        if send_ws({'type': 'selectprofile', 'params': {'profile': PROFILE}}):
            last_select = now
            log('SDR free -> selecting LoRa APRS profile (was', sdr_profile_id,
                ', users=', users, ')')
    elif now - reclaim_since > RECLAIM_WARN_SEC:
        log('WARN: SDR free but still on', sdr_profile_id, 'after',
            round(now - reclaim_since), 's; retrying APRS select')
        reclaim_since = now
        last_select = 0.0   # force an immediate retry next tick


def sdr_supervisor():
    while True:
        time.sleep(SDR_POLL_SEC)
        try:
            users = fetch_owrx_users()
        except Exception as e:
            log('metrics poll failed:', repr(e))
            continue
        supervisor_tick(users)


def viewer_add():
    global viewers
    with viewers_lock:
        viewers += 1
        return viewers


def viewer_remove():
    global viewers
    with viewers_lock:
        viewers = max(0, viewers - 1)
        return viewers


# ---------------- helpers for API ----------------
def parse_hops(path):
    if not path:
        return []
    hops = []
    for h in str(path).split(','):
        h = h.strip().rstrip('*').strip()
        if not h:
            continue
        up = h.upper()
        if up.startswith('WIDE') or up in ('TCPIP', 'TCPXX', 'NOGATE', 'RFONLY'):
            continue
        hops.append(h)
    return hops


def parse_via(path):
    """Repeaters that actually handled a frame, for the trail tooltips.

    In APRS a hop marked with '*' is a digipeater that already repeated the
    frame; a plain WIDE3-3 is just the requested path of a direct reception.
    Specific callsigns in the path are also digis that inserted themselves,
    even when the '*' ends up on a WIDE alias after them.
    """
    if not path:
        return []
    specific, generic = [], []
    for raw in str(path).split(','):
        h = raw.strip()
        if not h:
            continue
        used = h.endswith('*')
        h = h.rstrip('*').strip()
        if not h:
            continue
        up = h.upper()
        if up in ('TCPIP', 'TCPXX', 'NOGATE', 'RFONLY'):
            continue
        if up.startswith('WIDE'):
            if used and h not in generic:
                generic.append(h)
            continue
        if h not in specific:
            specific.append(h)
    return specific or generic


def _merge_via(a, b):
    """Union two via lists, preferring named digis over generic WIDE aliases."""
    seen = []
    for h in (a or []) + (b or []):
        if h and h not in seen:
            seen.append(h)
    named = [h for h in seen if not h.upper().startswith('WIDE')]
    return named or seen


def _relays_traffic(comment, relayed_frames):
    """True for the network graph: the node repeats packets often enough."""
    c = (comment or '').lower()
    return 'digi' in c or 'igate' in c or relayed_frames >= 10


def _looks_like_digi(callsign, comment, own_frames, relayed_frames):
    """True when a node behaves mainly as a digipeater.

    A mobile tracker can also repeat the occasional packet (EA5KGJ-7 relays
    ~6% of its own traffic while parked in a hilltop), so merely appearing as a
    path hop must not turn it into a digi. Only treat it as one when it repeats
    at least as much as it transmits, or when it says so in its comment.
    """
    c = (comment or '').lower()
    if 'digi' in c or 'igate' in c:
        return True
    return relayed_frames >= 20 and relayed_frames >= own_frames


def api_graph(rng, callsign=None):
    now = int(time.time())
    since = now - RANGES.get(rng, 3 * 3600)
    with db_lock:
        rows = db.execute(
            '''SELECT f.source, f.lat, f.lon, f.comment, f.symbol, f.ts, c.cnt
               FROM frames f JOIN (
                   SELECT source, MAX(id) AS maxid, COUNT(*) AS cnt
                   FROM frames WHERE ts>=? AND lat IS NOT NULL AND source IS NOT NULL
                   GROUP BY source) c ON f.id=c.maxid''', (since,)).fetchall()
        nodes = {}
        for r in rows:
            nodes[r['source']] = {
                'callsign': r['source'], 'lat': r['lat'], 'lon': r['lon'],
                'comment': r['comment'] or '', 'symbol': r['symbol'],
                'last_ts': r['ts'], 'count': r['cnt']}

        frows = db.execute('SELECT source, path FROM frames WHERE ts>=? AND source IS NOT NULL',
                           (since,)).fetchall()
        hopset = set()
        relayed = {}
        edges = {}
        for fr in frows:
            hops = parse_hops(fr['path'])
            for h in hops:
                hopset.add(h)
                if h != fr['source']:
                    relayed[h] = relayed.get(h, 0) + 1
            chain = [fr['source']] + hops
            for i in range(len(chain) - 1):
                a, b = chain[i], chain[i + 1]
                if not a or not b or a == b:
                    continue
                k = a + '|' + b if a < b else b + '|' + a
                if k not in edges:
                    edges[k] = {'a': a if a < b else b, 'b': b if a < b else a,
                                'count': 0, 'kind': 'relay'}
                edges[k]['count'] += 1

        for c in [c for c in hopset if c not in nodes]:
            st = db.execute('SELECT lat,lon,comment,symbol,last_ts,frames_count FROM stations WHERE callsign=?',
                            (c,)).fetchone()
            if st and st['lat'] is not None:
                nodes[c] = {'callsign': c, 'lat': st['lat'], 'lon': st['lon'],
                            'comment': st['comment'] or '', 'symbol': st['symbol'],
                            'last_ts': st['last_ts'], 'count': st['frames_count'] or 0}

        total_frames = db.execute('SELECT COUNT(*) FROM frames WHERE ts>=?', (since,)).fetchone()[0]
        earliest = db.execute('SELECT MIN(ts) FROM frames').fetchone()[0]

        # receiver anchor + "heard by receiver" links (what this station receives)
        nodes[RX_ID] = {'callsign': RX_ID, 'name': RX_LABEL, 'lat': RX_LAT, 'lon': RX_LON,
                        'comment': 'Receptor / QTH', 'symbol': '', 'last_ts': now,
                        'count': total_frames, 'role': 'rx'}
        for c, n in list(nodes.items()):
            if c == RX_ID or n.get('lat') is None:
                continue
            k = c + '|' + RX_ID if c < RX_ID else RX_ID + '|' + c
            a, b = (c, RX_ID) if c < RX_ID else (RX_ID, c)
            edges[k] = {'a': a, 'b': b, 'count': n['count'], 'kind': 'rx'}

    # focus on one callsign: keep only its ego network (the station, the stations
    # it directly connected with in this range, and the receiver anchor)
    if callsign:
        cs = callsign.strip().upper()
        if cs in nodes:
            ego = {cs, RX_ID}
            kept = {}
            for k, e in edges.items():
                if e['a'] == cs or e['b'] == cs:
                    kept[k] = e
                    ego.add(e['a'])
                    ego.add(e['b'])
            nodes = {c: n for c, n in nodes.items() if c in ego}
            edges = kept
        else:
            nodes = {}
            edges = {}

    for c, n in nodes.items():
        if c == RX_ID:
            n['role'] = 'rx'
        elif _relays_traffic(n.get('comment'), relayed.get(c, 0)):
            n['role'] = 'digi'
        else:
            n['role'] = 'station'
        n['tracker'] = is_tracker(c, n['role'])
    links = [e for e in edges.values() if e['a'] in nodes and e['b'] in nodes]
    return {'range': rng, 'since': since, 'now': now, 'earliest': earliest,
            'db_bytes': db_file_bytes(), 'nodes': list(nodes.values()),
            'links': links,
            'totals': {'frames': total_frames, 'nodes': len(nodes), 'links': len(links)}}


def api_recent(limit, sources=None):
    limit = max(1, min(int(limit), 500))
    srcs = [s.strip().upper() for s in (sources or []) if s and s.strip()]
    with db_lock:
        if srcs:
            # only position frames from the given callsigns (tracker 24h panel)
            marks = ','.join('?' for _ in srcs)
            since = int(time.time()) - 86400
            rows = db.execute(
                'SELECT * FROM frames WHERE ts>=? AND source IN (%s) AND lat IS NOT NULL '
                'ORDER BY id DESC LIMIT ?' % marks,
                (since,) + tuple(srcs) + (limit,)).fetchall()
        else:
            rows = db.execute('SELECT * FROM frames ORDER BY id DESC LIMIT ?', (limit,)).fetchall()
        # known positions of intermediary nodes, so the initial live view can
        # place digis exactly like the SSE stream does
        hop_calls = set()
        for r in rows:
            hop_calls.update(parse_hops(r['path']))
        hop_pos = {}
        if hop_calls:
            marks = ','.join('?' for _ in hop_calls)
            for hr in db.execute(
                    'SELECT callsign,lat,lon,comment,symbol FROM stations '
                    'WHERE callsign IN (%s) AND lat IS NOT NULL' % marks, tuple(hop_calls)):
                hop_pos[hr['callsign']] = {'lat': hr['lat'], 'lon': hr['lon'],
                                           'comment': hr['comment'] or '',
                                           'symbol': hr['symbol']}
    out = []
    for r in rows:
        d = {'id': r['id'], 'ts': r['ts'], 'source': r['source'],
             'destination': r['destination'],
             'path': [x for x in (r['path'] or '').split(',') if x],
             'ptype': r['ptype'], 'lat': r['lat'], 'lon': r['lon'],
             'symbol': r['symbol'], 'comment': r['comment'],
             'altitude': r['altitude'], 'speed': r['speed'], 'course': r['course'],
             'freq': r['freq'], 'mode': r['mode'], 'raw': r['raw']}
        hp = {c: hop_pos[c] for c in parse_hops(r['path']) if c in hop_pos}
        if hp:
            d['hop_pos'] = hp
        out.append(d)
    return {'frames': out}


def api_track(callsign, rng):
    """Position history of one station, for drawing its track on the map."""
    now = int(time.time())
    since = now - RANGES.get(rng, 86400)
    cs = (callsign or '').strip().upper()
    with db_lock:
        rows = db.execute(
            'SELECT ts,lat,lon,altitude,speed,course,path FROM frames '
            'WHERE source=? COLLATE NOCASE AND ts>=? AND lat IS NOT NULL AND lon IS NOT NULL '
            'ORDER BY ts', (cs, since)).fetchall()
    # collapse consecutive identical positions (stationary beacons), but keep
    # every repeater seen for that position: the first copy is often the direct
    # one and the digipeated copies arrive milliseconds later
    pts = []
    last = None
    for r in rows:
        key = (round(r['lat'], 5), round(r['lon'], 5))
        via = parse_via(r['path'])
        direct = not via
        if key == last:
            pts[-1]['via'] = _merge_via(pts[-1]['via'], via)
            pts[-1]['direct'] = pts[-1]['direct'] or direct
            continue
        last = key
        pts.append({'ts': r['ts'], 'lat': r['lat'], 'lon': r['lon'],
                    'altitude': r['altitude'], 'speed': r['speed'], 'course': r['course'],
                    'via': via, 'direct': direct})
    pts = _drop_teleports(pts)
    # cap the payload, keeping first and last point
    if len(pts) > 2000:
        n = len(pts)
        pts = [pts[round(i * (n - 1) / 1999.0)] for i in range(2000)]
    return {'callsign': cs, 'range': rng, 'since': since, 'now': now, 'points': pts}


def api_stats():
    now = int(time.time())
    with db_lock:
        total = db.execute('SELECT COUNT(*) FROM frames').fetchone()[0]
        nstations = db.execute('SELECT COUNT(*) FROM stations').fetchone()[0]
        earliest = db.execute('SELECT MIN(ts) FROM frames').fetchone()[0]
        hour_rows = db.execute('SELECT ts/3600 AS b, COUNT(*) AS c FROM frames '
                               'WHERE ts>=? GROUP BY b', (now - 86400,)).fetchall()
        day_rows = db.execute('SELECT ts/86400 AS b, COUNT(*) AS c FROM frames '
                              'WHERE ts>=? GROUP BY b', (now - 30 * 86400,)).fetchall()
        top = db.execute('SELECT source, COUNT(*) AS c, MAX(ts) AS last FROM frames '
                         'WHERE ts>=? AND source IS NOT NULL GROUP BY source '
                         'ORDER BY c DESC LIMIT 20', (now - 7 * 86400,)).fetchall()
        types = db.execute('SELECT ptype, COUNT(*) AS c FROM frames WHERE ts>=? '
                           'GROUP BY ptype ORDER BY c DESC', (now - 7 * 86400,)).fetchall()
        prows = db.execute("SELECT path FROM frames WHERE ts>=? AND path IS NOT NULL AND path!=''",
                           (now - 7 * 86400,)).fetchall()
        # frequency deviation ranking: |afc| (Hz off the nominal 433.775 MHz).
        # Radios without TCXO arrive far off; worst (largest deviation) first.
        freqdev = db.execute(
            'SELECT source, AVG(ABS(afc)) AS avgdev, MAX(ABS(afc)) AS maxdev, COUNT(*) AS n '
            'FROM frames WHERE ts>=? AND afc IS NOT NULL AND source IS NOT NULL '
            'GROUP BY source HAVING n>=3 ORDER BY avgdev DESC LIMIT 50',
            (now - 7 * 86400,)).fetchall()
        min_freqdev = db.execute(
            'SELECT source, AVG(ABS(afc)) AS avgdev, MAX(ABS(afc)) AS maxdev, COUNT(*) AS n '
            'FROM frames WHERE ts>=? AND afc IS NOT NULL AND source IS NOT NULL '
            'GROUP BY source HAVING n>=3 ORDER BY avgdev ASC LIMIT 1',
            (now - 7 * 86400,)).fetchone()
        best_snr = db.execute(
            'SELECT source, snr, ts FROM frames WHERE snr IS NOT NULL AND source IS NOT NULL '
            'ORDER BY snr DESC, ts DESC LIMIT 1').fetchone()
        pos_rows = db.execute(
            'SELECT source, ts, lat, lon FROM frames '
            'WHERE ts>=? AND lat IS NOT NULL AND lon IS NOT NULL AND source IS NOT NULL '
            'ORDER BY source, ts', (now - 7 * 86400,)).fetchall()
    hours = {int(r['b']): r['c'] for r in hour_rows}
    hb = now // 3600
    hourly = [{'t': (hb - 23 + i) * 3600, 'c': hours.get(hb - 23 + i, 0)} for i in range(24)]
    days = {int(r['b']): r['c'] for r in day_rows}
    dbin = now // 86400
    daily = [{'t': (dbin - 29 + i) * 86400, 'c': days.get(dbin - 29 + i, 0)} for i in range(30)]
    digis = {}
    for r in prows:
        for h in parse_hops(r['path']):
            digis[h] = digis.get(h, 0) + 1
    top_digis = sorted(digis.items(), key=lambda kv: -kv[1])[:20]

    # records / "valores máximos" (last 7 days)
    max_jump = None
    farthest = None
    prev = None
    for r in pos_rows:
        lat, lon, ts, src = r['lat'], r['lon'], r['ts'], r['source']
        if prev and prev['source'] == src:
            dt = ts - prev['ts']
            if 0 < dt <= 21600:      # ignore gaps > 6 h
                km = _haversine_km(prev['lat'], prev['lon'], lat, lon)
                # ignore teleports / decode glitches (implies > 1200 km/h)
                if km / dt * 3600 <= 1200 and (max_jump is None or km > max_jump['km']):
                    max_jump = {'callsign': src, 'km': round(km, 2), 'ts': ts, 'dt': dt,
                                'from_ts': prev['ts'],
                                'from_lat': round(prev['lat'], 5), 'from_lon': round(prev['lon'], 5),
                                'to_lat': round(lat, 5), 'to_lon': round(lon, 5)}
        dist_rx = _haversine_km(RX_LAT, RX_LON, lat, lon)
        if farthest is None or dist_rx > farthest['km']:
            farthest = {'callsign': src, 'km': round(dist_rx, 2), 'ts': ts,
                        'lat': round(lat, 5), 'lon': round(lon, 5)}
        prev = {'source': src, 'lat': lat, 'lon': lon, 'ts': ts}

    def dev_record(r):
        if not r:
            return None
        return {'callsign': r['source'], 'avgdev': round(r['avgdev'], 1),
                'maxdev': round(r['maxdev'], 1), 'ppm': round(r['avgdev'] / 433.775, 2),
                'count': r['n']}

    peak_hour = max(hourly, key=lambda b: b['c']) if hourly else None
    peak_day = max(daily, key=lambda b: b['c']) if daily else None
    records = {
        'max_jump': max_jump,
        'min_freqdev': dev_record(min_freqdev),
        'max_freqdev': dev_record(freqdev[0]) if freqdev else None,
        'most_active': ({'callsign': top[0]['source'], 'count': top[0]['c'],
                         'last_ts': top[0]['last']} if top else None),
        'top_digi': ({'callsign': top_digis[0][0], 'count': top_digis[0][1]}
                     if top_digis else None),
        'farthest': farthest,
        'best_snr': ({'callsign': best_snr['source'], 'snr': round(best_snr['snr'], 1),
                      'ts': best_snr['ts']} if best_snr else None),
        'peak_hour': peak_hour,
        'peak_day': peak_day,
    }

    return {'now': now,
            'totals': {'frames': total, 'stations': nstations, 'earliest': earliest,
                       'db_bytes': db_file_bytes()},
            'hourly': hourly, 'daily': daily,
            'top': [{'callsign': r['source'], 'count': r['c'], 'last_ts': r['last']} for r in top],
            'digis': [{'callsign': c, 'count': n} for c, n in top_digis],
            'types': [{'type': r['ptype'] or '?', 'count': r['c']} for r in types],
            'freqdev': [{'callsign': r['source'], 'avgdev': round(r['avgdev'], 1),
                         'maxdev': round(r['maxdev'], 1), 'ppm': round(r['avgdev'] / 433.775, 2),
                         'count': r['n']} for r in freqdev],
            'records': records}


def api_trackers():
    """Tracker callsigns (SSID 0-9) with observed movement, active in last 24 h.

    A tracker needs BOTH a tracker-style SSID (0-9) and observed position
    variation (even a tiny one) in the retained history: a fixed beacon using
    such an SSID is just a station. The APRS symbol is NOT a discriminator,
    because the LoRa firmware here defaults to the digi symbol '#' (overlay
    'L') for trackers too (e.g. EA5RCI-4). Digis/iGates also use SSIDs in that
    range, so skip nodes that behave as such (see _looks_like_digi). A tracker
    that merely repeats the odd packet stays.
    """
    now = int(time.time())
    if now - _trackers_cache['at'] < 60:
        return {'trackers': list(_trackers_cache['data'])}
    since = now - 86400
    with db_lock:
        rows = db.execute('SELECT source,lat,lon,ts,path,comment FROM frames '
                          'WHERE ts>=? AND source IS NOT NULL ORDER BY source,ts',
                          (since,)).fetchall()
    relayed = {}
    by_src = {}
    for r in rows:
        hops = parse_hops(r['path'])
        for h in hops:
            if h != r['source']:
                relayed[h] = relayed.get(h, 0) + 1
        cs = r['source']
        n = ssid_num(cs)
        if n is None or not (0 <= n <= 9):
            continue
        by_src.setdefault(cs, []).append(r)
    out = []
    for cs, pts in by_src.items():
        comment = pts[-1]['comment'] or ''
        # A tracker may occasionally relay a packet; only skip real digis.
        if _looks_like_digi(cs, comment, len(pts), relayed.get(cs, 0)):
            continue
        # collapse consecutive identical positions (stationary beacons)
        uniq = []
        for p in pts:
            if p['lat'] is None or p['lon'] is None:
                continue
            key = (round(p['lat'], 5), round(p['lon'], 5))
            if uniq and key == (round(uniq[-1]['lat'], 5), round(uniq[-1]['lon'], 5)):
                continue
            uniq.append(p)
        uniq = _drop_teleports(uniq)
        if not uniq or cs not in moved_calls():
            continue   # no observed position variation: not a tracker
        out.append(cs)
    out.sort()
    _trackers_cache.update(at=now, data=out)
    return {'trackers': out}


def api_suggest(q):
    """Callsign autocomplete suggestions, most recently heard first."""
    qu = (q or '').strip().upper()
    with db_lock:
        if qu:
            rows = db.execute(
                'SELECT callsign,last_ts,frames_count FROM stations '
                'WHERE callsign LIKE ? ORDER BY last_ts DESC LIMIT 12',
                ('%' + qu + '%',)).fetchall()
        else:
            rows = db.execute(
                'SELECT callsign,last_ts,frames_count FROM stations '
                'ORDER BY last_ts DESC LIMIT 12').fetchall()
        total = db.execute('SELECT COUNT(*) FROM frames').fetchone()[0]
    sugg = [{'callsign': r['callsign'], 'last_ts': r['last_ts'],
             'frames': r['frames_count']} for r in rows]
    # the receiver itself is a filterable "station" (RX coverage view)
    if not qu or qu in RX_ID.upper():
        sugg.insert(0, {'callsign': RX_ID, 'last_ts': int(time.time()), 'frames': total})
    return {'suggestions': sugg[:12]}


def api_station(callsign, rng=None):
    """Main info + small stats for one station, for the focus side panel."""
    cs = (callsign or '').strip().upper()
    if not cs:
        return {'error': 'no callsign'}
    now = int(time.time())
    since = now - RANGES[rng] if rng in RANGES else 0
    with db_lock:
        agg = db.execute('SELECT MIN(ts) AS first_ts, MAX(ts) AS last_ts '
                         'FROM frames WHERE source=? COLLATE NOCASE', (cs,)).fetchone()
        nframes = db.execute('SELECT COUNT(*) AS n FROM frames '
                             'WHERE source=? COLLATE NOCASE AND ts>=?', (cs, since)).fetchone()['n']
        st = db.execute('SELECT lat,lon,symbol,comment FROM stations WHERE callsign=?',
                        (cs,)).fetchone()
        last = db.execute('SELECT ts,lat,lon,symbol,comment,ptype FROM frames '
                          'WHERE source=? COLLATE NOCASE ORDER BY id DESC LIMIT 1',
                          (cs,)).fetchone()
        prows = db.execute('SELECT path FROM frames WHERE source=? COLLATE NOCASE '
                           "AND path IS NOT NULL AND path!='' AND ts>=?", (cs, since)).fetchall()
        contacts = {}
        for r in prows:
            for h in parse_hops(r['path']):
                if h and h != cs:
                    contacts[h] = contacts.get(h, 0) + 1
        types = db.execute('SELECT ptype, COUNT(*) AS c FROM frames WHERE source=? COLLATE NOCASE '
                           'AND ts>=? GROUP BY ptype ORDER BY c DESC', (cs, since)).fetchall()
        hour_rows = db.execute('SELECT ts/3600 AS b, COUNT(*) AS c FROM frames '
                               'WHERE source=? COLLATE NOCASE AND ts>=? GROUP BY b',
                               (cs, now - 86400)).fetchall()
    lat = st['lat'] if st and st['lat'] is not None else (last['lat'] if last else None)
    lon = st['lon'] if st and st['lon'] is not None else (last['lon'] if last else None)
    symbol = st['symbol'] if st else (last['symbol'] if last else '')
    comment = st['comment'] if st else (last['comment'] if last else '')
    top_contacts = sorted(contacts.items(), key=lambda kv: -kv[1])[:8]
    hours = {int(r['b']): r['c'] for r in hour_rows}
    hb = now // 3600
    hourly = [{'t': (hb - 23 + i) * 3600, 'c': hours.get(hb - 23 + i, 0)} for i in range(24)]
    return {'callsign': cs, 'now': now, 'range': rng, 'since': since,
            'first_ts': agg['first_ts'], 'last_ts': agg['last_ts'], 'frames': nframes,
            'lat': lat, 'lon': lon, 'symbol': symbol, 'comment': comment,
            'tracker': is_tracker(cs),
            'n_contacts': len(contacts),
            'contacts': [{'callsign': c, 'count': n} for c, n in top_contacts],
            'types': [{'type': r['ptype'] or '?', 'count': r['c']} for r in types],
            'hourly': hourly}


# ---------------- http server ----------------
class Handler(BaseHTTPRequestHandler):
    server_version = 'APRSWeb/1.0'

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype='application/json; charset=utf-8'):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False)
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _serve_index(self):
        # inject site branding + receiver anchor so any deployment gets its own
        # title, info text and initial map centre without editing static files
        try:
            with open(os.path.join(STATIC_DIR, 'index.html'), encoding='utf-8') as f:
                html = f.read()
        except Exception:
            return self._send(500, {'error': 'read error'})
        html = (html.replace('__SITE_TITLE__', SITE_TITLE)
                    .replace('__RX_LABEL__', RX_LABEL)
                    .replace('__RX_LAT__', repr(RX_LAT))
                    .replace('__RX_LON__', repr(RX_LON)))
        return self._send(200, html, 'text/html; charset=utf-8')

    def _serve_file(self, fp, ctype=None):
        if not os.path.isfile(fp):
            return self._send(404, {'error': 'not found'})
        if ctype is None:
            ext = os.path.splitext(fp)[1].lower()
            ctype = {'.html': 'text/html; charset=utf-8',
                     '.js': 'application/javascript; charset=utf-8',
                     '.css': 'text/css; charset=utf-8',
                     '.png': 'image/png', '.svg': 'image/svg+xml',
                     '.json': 'application/json', '.ico': 'image/x-icon'}.get(
                         ext, 'application/octet-stream')
        try:
            with open(fp, 'rb') as f:
                body = f.read()
        except Exception:
            return self._send(500, {'error': 'read error'})
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _sse(self, event, obj):
        payload = ('event: %s\ndata: %s\n\n' % (event, json.dumps(obj, ensure_ascii=False))).encode('utf-8')
        self.wfile.write(payload)
        self.wfile.flush()

    def handle_events(self):
        viewer_add()
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Cache-Control', 'no-cache')
            self.send_header('Connection', 'keep-alive')
            self.send_header('X-Accel-Buffering', 'no')
            self.end_headers()
            with cond:
                snapshot = list(recent)[-300:]
                last_id = snapshot[-1]['id'] if snapshot else 0
            self._sse('snapshot', {'frames': snapshot})
            while True:
                with cond:
                    cond.wait(timeout=5)
                    new = [f for f in list(recent) if f['id'] > last_id]
                if new:
                    last_id = new[-1]['id']
                    for f in new:
                        self._sse('frame', f)
                else:
                    self.wfile.write(b': keepalive\n\n')
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ValueError, OSError):
            pass
        finally:
            viewer_remove()

    def do_GET(self):
        u = urlparse(self.path)
        p = u.path
        if p in ('/', '/index.html'):
            return self._serve_index()
        if p.startswith('/static/'):
            fp = os.path.normpath(os.path.join(STATIC_DIR, p[len('/static/'):]))
            if not fp.startswith(STATIC_DIR):
                return self._send(403, {'error': 'forbidden'})
            return self._serve_file(fp)
        if p == '/api/graph':
            q = parse_qs(u.query)
            return self._send(200, api_graph(q.get('range', ['live'])[0],
                                              q.get('callsign', [None])[0]))
        if p == '/api/recent':
            q = parse_qs(u.query)
            srcs = q.get('sources', [''])[0].split(',')
            return self._send(200, api_recent(q.get('limit', ['100'])[0], srcs))
        if p == '/api/track':
            q = parse_qs(u.query)
            return self._send(200, api_track(q.get('callsign', [''])[0],
                                              q.get('range', ['day'])[0]))
        if p == '/api/stats':
            return self._send(200, api_stats())
        if p == '/api/suggest':
            q = parse_qs(u.query)
            return self._send(200, api_suggest(q.get('q', [''])[0]))
        if p == '/api/trackers':
            return self._send(200, api_trackers())
        if p == '/api/station':
            q = parse_qs(u.query)
            return self._send(200, api_station(q.get('callsign', [''])[0],
                                               q.get('range', [None])[0]))
        if p == '/api/health':
            with db_lock:
                nf = db.execute('SELECT COUNT(*) FROM frames').fetchone()[0]
                ns = db.execute('SELECT COUNT(*) FROM stations').fetchone()[0]
                earliest = db.execute('SELECT MIN(ts) FROM frames').fetchone()[0]
            with viewers_lock:
                nv = viewers
            collecting = collector_running() and dsp_state == 'lora'
            return self._send(200, {'frames': nf, 'stations': ns, 'viewers': nv,
                                    'collecting': collecting, 'owrx_users': owrx_users,
                                    'sdr_busy': sdr_busy, 'owrx_profile': sdr_profile_id,
                                    'owrx_profile_mod': sdr_profile_mod,
                                    'owrx_profile_center': sdr_profile_center,
                                    'owrx_profile_name': profile_names().get(sdr_profile_id, ''),
                                    'db': DB_PATH, 'earliest': earliest,
                                    'db_bytes': db_file_bytes(),
                                    'retention_days': RETENTION_DAYS, 'max_db_mb': MAX_DB_MB})
        if p == '/events':
            return self.handle_events()
        if p == '/favicon.ico':
            return self._send(204, b'', 'image/x-icon')
        return self._send(404, {'error': 'not found'})


def clean_implausible():
    """Remove stored frames whose position is geographically impossible, and
    refresh the affected stations' cached position from their remaining frames."""
    removed = 0
    bad_src = set()
    with db_lock:
        rows = db.execute('SELECT id, source, lat, lon FROM frames '
                          'WHERE lat IS NOT NULL AND lon IS NOT NULL').fetchall()
        bad_ids = []
        for r in rows:
            if not position_sane(r['lat'], r['lon']):
                bad_ids.append(r['id'])
                bad_src.add(r['source'])
        for fid in bad_ids:
            db.execute('DELETE FROM frames WHERE id=?', (fid,))
            removed += 1
        for src in bad_src:
            last = db.execute('SELECT lat,lon,symbol,comment,ts FROM frames '
                              'WHERE source=? COLLATE NOCASE AND lat IS NOT NULL '
                              'ORDER BY id DESC LIMIT 1', (src,)).fetchone()
            if last:
                db.execute('UPDATE stations SET lat=?,lon=?,symbol=?,comment=?,last_ts=? '
                           'WHERE callsign=?',
                           (last['lat'], last['lon'], last['symbol'], last['comment'],
                            last['ts'], src))
            else:
                db.execute('UPDATE stations SET lat=NULL,lon=NULL WHERE callsign=?', (src,))
        db.commit()
    if removed:
        log('cleaned implausible positions:', removed, 'frames;', len(bad_src), 'stations')


def main():
    init_db()
    log('APRS profile:', PROFILE or 'NOT SET — set OWRX_PROFILE (sdr_key|profile_id)')
    try:
        prune_db()
    except Exception as e:
        log('initial prune error:', repr(e))
    try:
        clean_implausible()
    except Exception as e:
        log('implausible-position cleanup error:', repr(e))
    threading.Thread(target=prune_loop, daemon=True, name='prune').start()
    start_collector()
    threading.Thread(target=sdr_supervisor, daemon=True, name='sdr-supervisor').start()
    srv = ThreadingHTTPServer((WEB_HOST, WEB_PORT), Handler)
    srv.daemon_threads = True
    log('web on http://%s:%d/ (collector follows the SDR profile)' % (WEB_HOST, WEB_PORT))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
