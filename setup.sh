#!/bin/bash
set -e
APP=/opt/aprs-web
DATA=/var/lib/aprs-web

mkdir -p "$APP/static/vendor" "$DATA"
chown -R MAIK76:MAIK76 "$APP" "$DATA"

# Bundle Leaflet locally (offline-friendly); map tiles still need internet from the browser.
if [ ! -s "$APP/static/vendor/leaflet.js" ]; then
  curl -s -o "$APP/static/vendor/leaflet.js"  https://unpkg.com/leaflet@1.9.4/dist/leaflet.js
  curl -s -o "$APP/static/vendor/leaflet.css" https://unpkg.com/leaflet@1.9.4/dist/leaflet.css
  chown MAIK76:MAIK76 "$APP/static/vendor/"*
fi

python3 -m py_compile "$APP/app.py"
echo "py_compile OK"

cp "$APP/aprs-web.service" /etc/systemd/system/aprs-web.service
systemctl daemon-reload
systemctl enable aprs-web.service
systemctl restart aprs-web.service
sleep 1
systemctl --no-pager --full status aprs-web.service | head -20 || true
