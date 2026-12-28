> **Este proyecto se ha trasladado a [APRS](https://github.com/miguelleonmanzano/APRS/tree/main/aprs-lora-collector).** Las novedades se publican allí; esta copia se conserva como archivo.

# APRS LoRa Collector

Mapa en tiempo real de estaciones **APRS sobre LoRa** (433.775 MHz) a partir de un receptor **SDR** con [OpenWebRX+](https://www.openwebrx.de/).

Un único script Python (solo biblioteca estándar, **sin dependencias pip**) que:

- Mantiene un cliente WebSocket persistente contra OpenWebRX+ y decodifica tramas LoRa APRS de forma continua.
- Guarda cada trama en una base de datos **SQLite** local.
- Sirve una **web app** con mapa Leaflet, feed de paquetes en vivo (SSE), tracks por estación, estadísticas y grafo de red.
- Gestiona el SDR de forma cooperativa: solo decodifica cuando el perfil activo es el de LoRa APRS; si otro cliente usa otro perfil, deja el demodulador en idle y **re-sintoniza automáticamente** cuando el SDR queda libre.

![Python](https://img.shields.io/badge/Python-3.9%2B-blue) ![License: CC BY-NC 4.0](https://img.shields.io/badge/License-CC%20BY--NC%204.0-lightgrey) ![Dependencies](https://img.shields.io/badge/dependencies-stdlib%20only-brightgreen)

## Características

- 📡 **Collector persistente**: sigue el perfil activo del SDR vía WebSocket; decodifica mientras el perfil sea el de LoRa APRS, incluso si otros clientes están mirando la misma pantalla.
- 🔁 **Supervisor de SDR**: consulta `/metrics.json` de OpenWebRX; si el SDR queda libre en otro preset, re-selecciona el perfil APRS con cooldown y reintentos.
- 🗺️ **Mapa en vivo** (Leaflet): estaciones, trails, repetidores (digipeaters) interpolados desde el path, panel de trackers 24 h.
- 🏷️ **Trackers por movimiento**: manda el movimiento. Cualquier estación (SSID 1-15, también -10 a -15 aunque por convención sean digis/iGates, porque un usuario puede asignarles un SSID alto por error) cuyas últimas 5 posiciones no sean todas idénticas se marca como tracker (estrella con T). Si repite 5 veces la misma posición (5 decimales) es una estación fija (digi/iGate o normal); un SSID 10-15 idéntico en todas sus posiciones se descarta como tracker de inmediato. Vuelve a ser tracker en cuanto emite una posición distinta. Un digi que emite posiciones y se mueve también es tracker.
- 🗺️ **Estaciones fijas visibles**: las estaciones fijas se dibujan como estaciones normales (no como trackers), también si tienen un SSID de tracker mal asignado.
- 📦 **Feed de paquetes SSE** (`/events`): mensajes, status, weather, posición y comentarios, más recientes primero.
- 🧹 **Corrección de indicativos con CRC fallido**: las tramas LoRa con CRC malo pueden traer indicativos corruptos (`GA5KGJ-5` por `EA5KGJ-5`). Se corrigen solo cuando la evidencia apunta a una única estación establecida (Levenshtein + SSID + comentario + destino + proximidad); si hay ambigüedad, se descartan. Las tramas con CRC válido **nunca** se modifican. Ver [`patches/README.md`](patches/README.md).
- 🛰️ **Rescue parser**: decodifica posiciones comprimidas base91 con overlay que el parser de OpenWebRX no reconoce, para no perder estaciones.
- 📏 **Filtros de cordura**: descarta posiciones imposibles (> 1000 km del receptor por defecto) y "teletransportes" en tracks (velocidad > 300 km/h).
- 📊 **Estadísticas**: tráfico por hora/día, estaciones más activas, top digipeaters, ranking de desvío de frecuencia (AFC/Hz y ppm), mejores SNR, récords de distancia.
- 🕸️ **Grafo ego-network**: nodos (estaciones, digis, receptor) y enlaces de relay/recepción, con foco en un indicativo.
- ♻️ **Poda automática**: retención configurable (365 días) + tope duro de tamaño de BD (256 MB) con `incremental_vacuum` y checkpoint WAL.

## Capturas

De la instancia en producción (red LoRa APRS de Albacete, datos reales en vivo).

**Mapa de la red (rango Día)** — estaciones, trackers (estrella con T), digipeaters (ámbar), SDR (rosa), enlaces de relay/escucha y feed de tramas recientes:

![Mapa de la red](docs/screenshots/01-mapa-red-dia.jpg)

**Estadísticas: tramas por hora** — tráfico de las últimas 24 h con resumen de la red:

![Tramas por hora](docs/screenshots/02-estadisticas-hora.jpg)

**Variación de frecuencia (AFC)** — desvío medio/máximo respecto a 433.775 MHz por estación, en Hz y ppm (menor desvío = mejor oscilador):

![Variación de frecuencia](docs/screenshots/03-variacion-frecuencia.jpg)

**Récords** — mayor salto, estación más lejana, más activa, mejor SNR, hora/día punta…:

![Récords](docs/screenshots/04-records.jpg)

**Foco en una estación** — ego-network de contactos + ficha (primera/última vez, posición, tipos de trama, contactos frecuentes):

![Foco en estación](docs/screenshots/05-estacion-ea5gxb-10.jpg)

**Ruta de una estación** — track del rango seleccionado sobre el mapa:

![Ruta de estación](docs/screenshots/06-ruta-ea5gxb-10.jpg)

**Trackers 24 h** — posiciones de las últimas 24 h de los trackers móviles:

![Trackers 24 h](docs/screenshots/07-trackers-24h.jpg)

## Arquitectura

```
        OpenWebRX+ (SDR, RTL-SDR)
        puerto 8073 · WebSocket /ws/
                  │
                  │  cliente WS persistente (stdlib)
                  ▼
        ┌───────────────────┐   store_frame()   ┌──────────────┐
        │  Collector thread │ ────────────────▶ │ SQLite (WAL) │
        │  + SDR supervisor │   prune_loop()    └──────┬───────┘
        └───────────────────┘ ◀────────────────        │
                                                       │ consultas
                  ┌────────────────────────────────────┘
                  ▼
        ┌───────────────────┐   HTTP + SSE (/events)   ┌──────────────────┐
        │ http.server       │ ───────────────────────▶ │ Navegador        │
        │ (ThreadingHTTP)   │                          │ Leaflet + app.js │
        └───────────────────┘                          └──────────────────┘
```

## Requisitos

- Python 3.9+ (solo biblioteca estándar)
- OpenWebRX+ con un dongle RTL-SDR y el modo secundario `lora-aprs` (paquete `dxlaprs-lora`)
- Navegador con acceso a internet para los tiles del mapa (Leaflet se sirve en local)

## Instalación (monta tu propia red)

```bash
git clone https://github.com/miguelleonmanzano/aprs-lora-collector.git
cd aprs-lora-collector
sudo bash setup.sh                          # instala /opt/aprs-web + servicio systemd
sudo nano /var/lib/aprs-web/aprs-web.env    # tu QTH, indicativo, título…
sudo systemctl restart aprs-web
```

Abre `http://<tu-host>:8090/`. La base de datos se crea sola en
`/var/lib/aprs-web/aprs.db`. `setup.sh` detecta el usuario que lo ejecuta (o
`APRS_USER`),.bundlea Leaflet en local y genera el servicio desde la plantilla
`aprs-web.service`. El archivo de entorno **solo se crea la primera vez**: tus
ajustes sobreviven a reinstalaciones.

Lo esencial que debes poner en `aprs-web.env`:

- `RX_LAT`, `RX_LON`, `RX_LABEL` — tu QTH e indicativo (ancla del mapa, filtros
  de distancia y branding). Los defaults del código son el sitio del autor.
- `SITE_TITLE` — título de la web (p.ej. `SDR APRS LoRa MI CIUDAD`).
- `OWRX_PROFILE` — **solo si hace falta**: el perfil se autodetecta por nombre
  (contiene "LoRa" y "APRS"). Si el tuyo se llama de otra forma, pon
  `sdr_key|profile_id`; los ids están en `/var/lib/openwebrx/settings.json`:

  ```bash
  jq -r '.sdrs[] | (.profiles | if type=="object" then .[] else .[] end) | "\(.id)  \(.name)"' \
      /var/lib/openwebrx/settings.json
  ```

O manualmente, sin systemd:

```bash
RX_LAT=40.4168 RX_LON=-3.7038 RX_LABEL='XX0XXX · MiCiudad' python3 app.py
# web en http://0.0.0.0:8090/
```

### Parche de OpenWebRX (recomendado)

Para que el collector reciba el campo `crc` (y `afc`/`snr`/`dre`) también en el
camino "decoded", aplica el parche de [`patches/owrx-lora.py`](patches/owrx-lora.py)
sobre `/usr/lib/python3/dist-packages/owrx/lora.py`. Instrucciones y política de
corrección detalladas en [`patches/README.md`](patches/README.md).

## Configuración (variables de entorno)

| Variable | Default | Descripción |
|----------|---------|-------------|
| `APRS_DB` | `/var/lib/aprs-web/aprs.db` | Ruta de la base de datos SQLite |
| `WEB_HOST` / `WEB_PORT` | `0.0.0.0` / `8090` | Bind del servidor web |
| `OWRX_HOST` / `OWRX_PORT` | `127.0.0.1` / `8073` | OpenWebRX+ |
| `OWRX_PATH` | `/ws/` | Ruta del WebSocket |
| `OWRX_PROFILE` | auto (por nombre) | Perfil LoRa APRS (`sdr\|profile_id`); se autodetecta si el nombre contiene "LoRa" y "APRS" |
| `OWRX_SETTINGS` | `/var/lib/openwebrx/settings.json` | Para autodetectar el perfil y los nombres de presets |
| `SITE_TITLE` | `SDR APRS LoRa` | Título de la web y de la pestaña del navegador |
| `OWRX_SETTINGS` | `/var/lib/openwebrx/settings.json` | Para resolver nombres de presets en la UI |
| `OWRX_OFFSET` | `0` | Offset de frecuencia del demodulador |
| `RX_ID` / `RX_LABEL` | `SDR` / `EA5KGJ · Albacete` | Identidad del receptor en el mapa/grafo |
| `RX_LAT` / `RX_LON` | `38.9865` / `-1.857` | QTH del receptor (ancla de distancias) |
| `APRS_RETENTION_DAYS` | `365` | Días de retención de tramas |
| `APRS_MAX_DB_MB` | `256` | Tope duro de tamaño de la BD |
| `APRS_MAX_POS_KM` | `1000` | Radio máximo de posiciones válidas |
| `APRS_TRACK_MAX_KMH` | `300` | Velocidad máxima plausible en tracks |
| `APRS_SDR_POLL_SEC` | `2` | Periodo de sondeo de `/metrics.json` |
| `APRS_CORRECT_*` | ver `patches/README.md` | Parámetros del corrector de CRC |

> ⚠️ Los valores por defecto de `RX_*` corresponden a la instalación original
> (Albacete, EA5KGJ). **Pon tu QTH e indicativo** en `aprs-web.env` antes de
> desplegar; el perfil LoRa APRS se autodetecta por nombre.

## API

| Endpoint | Descripción |
|----------|-------------|
| `GET /events` | Stream SSE de tramas en vivo (+ keepalive) |
| `GET /api/recent?limit=100&sources=CS1,CS2` | Tramas recientes (opcional: solo posiciones de ciertos indicativos, 24 h) |
| `GET /api/track?callsign=EA5KGJ-14&range=day` | Track de una estación (rangos: `1m 15m hour 6h 12h day week month total`) |
| `GET /api/graph?range=hour&callsign=…` | Grafo de red (ego-network si se pasa callsign) |
| `GET /api/stats` | Estadísticas, rankings y récords |
| `GET /api/station?callsign=…&range=…` | Detalle de estación |
| `GET /api/trackers` | Panel de trackers móviles |
| `GET /api/suggest?q=…` | Autocompletado de indicativos |
| `GET /api/health` | Estado: frames, estaciones, viewers, perfil SDR activo, tamaño BD |

## Licencia

**[CC BY-NC 4.0](LICENSE)** — Creative Commons Attribution-NonCommercial 4.0 International
© 2026 miguelleonmanzano

- ✅ Uso, copia, modificación y redistribución permitidos **solo sin fines comerciales**
- 📛 **Atribución obligatoria**: nombra al autor (**miguelleonmanzano**), enlaza la licencia y el [repositorio original](https://github.com/miguelleonmanzano/aprs-lora-collector), e indica si hiciste cambios
- 🚫 Uso comercial prohibido sin permiso expreso del autor (contacto vía GitHub)
- ⚠️ Sin garantía de ningún tipo

Texto legal completo en [LICENSE](LICENSE) · <https://creativecommons.org/licenses/by-nc/4.0/>