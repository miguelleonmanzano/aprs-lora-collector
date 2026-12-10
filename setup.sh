#!/bin/bash
# Install aprs-web as a systemd service. Everything is overridable via env:
#   APRS_USER  user to run as   (default: the sudo caller / current user)
#   APRS_DIR   app directory    (default: /opt/aprs-web)
#   APRS_DATA  data directory   (default: /var/lib/aprs-web)
#   RX_LAT RX_LON RX_LABEL SITE_TITLE OWRX_PROFILE WEB_PORT ...
#              written into the env file on first install (never overwritten).
set -e
APP_USER="${APRS_USER:-${SUDO_USER:-$(logname 2>/dev/null || id -un)}}"
APP="${APRS_DIR:-/opt/aprs-web}"
DATA="${APRS_DATA:-/var/lib/aprs-web}"
ENVFILE="$DATA/aprs-web.env"

mkdir -p "$APP/static/vendor" "$DATA"
chown -R "$APP_USER:$APP_USER" "$APP" "$DATA"

# Bundle Leaflet locally (offline-friendly); map tiles still need internet from the browser.
if [ ! -s "$APP/static/vendor/leaflet.js" ]; then
  curl -s -o "$APP/static/vendor/leaflet.js"  https://unpkg.com/leaflet@1.9.4/dist/leaflet.js
  curl -s -o "$APP/static/vendor/leaflet.css" https://unpkg.com/leaflet@1.9.4/dist/leaflet.css
  chown "$APP_USER:$APP_USER" "$APP/static/vendor/"*
fi

python3 -m py_compile "$APP/app.py"
echo "py_compile OK"

# Config file: created once, preserved across reinstalls.
if [ ! -f "$ENVFILE" ]; then
  cat > "$ENVFILE" <<'EOF'
# aprs-web configuration — edit, then: systemctl restart aprs-web
WEB_HOST=0.0.0.0
WEB_PORT=8090
OWRX_HOST=127.0.0.1
OWRX_PORT=8073
# Receiver profile (sdr_key|profile_id). Leave unset to auto-detect the
# profile whose name contains "LoRa" and "APRS" in OpenWebRX settings.json.
# OWRX_PROFILE=rtlsdr|xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
# YOUR QTH / receiver identity: map anchor, distance filters and branding.
# The built-in defaults are the original author's site — set yours!
# RX_LAT=40.4168
# RX_LON=-3.7038
# RX_LABEL=XX0XXX · YourCity
# SITE_TITLE=SDR APRS LoRa
EOF
  for v in RX_LAT RX_LON RX_LABEL SITE_TITLE OWRX_PROFILE WEB_PORT; do
    eval "val=\${$v:-}"
    [ -n "$val" ] && echo "$v=$val" >> "$ENVFILE"
  done
  chown "$APP_USER:$APP_USER" "$ENVFILE"
  echo "created $ENVFILE — EDIT IT (your QTH / callsign) and restart the service"
fi

# Install the unit from the template with the real user/paths.
sed -e "s|@APRS_USER@|$APP_USER|g" -e "s|@APRS_DIR@|$APP|g" -e "s|@APRS_DATA@|$DATA|g" \
    "$APP/aprs-web.service" > /etc/systemd/system/aprs-web.service
systemctl daemon-reload
systemctl enable aprs-web.service
systemctl restart aprs-web.service
sleep 1
systemctl --no-pager --full status aprs-web.service | head -20 || true
echo
echo "Next: edit $ENVFILE (RX_LAT/RX_LON/RX_LABEL, OWRX_PROFILE if needed),"
echo "then: systemctl restart aprs-web   ·   web: http://<host>:8090/"