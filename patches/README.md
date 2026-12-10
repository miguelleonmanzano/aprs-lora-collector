# Corrección de indicativos con CRC fallido (OpenWebRX+ / dxlaprs-lora / lorarx)

## Problema
`lorarx` entrega por JSON (`-j`) TODAS las tramas decodificadas, incluidas las
que fallan el CRC (campo `"crc": 0`). Con señales débiles eso produce tramas
con errores de bits: indicativos falsos (p.ej. `GA5KGJ-5` por `EA5KGJ-5`,
`FB5KGJ-15` por `EA5KGJ-15`, `FA5RCA-13` por `EB5RCA-13`), destinos y
posiciones corruptas. El flag `-Q` de lorarx solo filtra la salida UDP (`-u`),
NO el JSON.

Semántica del campo `crc` en el JSON de lorarx:
- `1`  = CRC correcto
- `0`  = CRC fallido (trama corrupta)
- `-1` = la trama no lleva CRC

## Arquitectura del fix (dos capas)

### 1. OpenWebRX — propagar el CRC (`owrx-lora.py`)
Copia parcheada de `/usr/lib/python3/dist-packages/owrx/lora.py`
(OpenWebRX+ 1.2.133, paquete `dxlaprs-lora`). En `LoraParser.parseAprs()`
inyecta el campo `crc` del JSON original en el diccionario APRS ya parseado,
para que el colector lo vea también en el camino "decoded" (no solo rescue):

```python
            result = self.aprsParser.process({ ... })
            if isinstance(result, dict) and isinstance(out, dict):
                for k in ("crc", "afc", "snr", "dre"):
                    if k in out:
                        result[k] = out[k]
            return result
```

Propaga el CRC (para corregir/descartar) y las métricas RF `afc` (desvío de
frecuencia en Hz), `snr` y `dre` (ppm), que el colector guarda por trama para
el ranking de desvío de frecuencia en estadísticas.

NO descarta tramas aquí: la política (corregir/descartar) vive en `app.py`.
No hay reporting APRS-IS configurado, así que propagar no contamina redes
externas.

### 2. app.py — algoritmo de corrección
En `store_frame()`:
- **CRC válido (`crc == 1`) o ausente (`None`)**: la trama se acepta TAL CUAL.
  Esto garantiza que una estación real cercana (p.ej. `EA5KGJ-14`, Chirptenna
  en el QTH del receptor) NUNCA se fusione con `EA5KGJ-11/-15/-17`.
- **CRC fallido (`crc` 0 o -1)**: `_resolve_bad_crc()` intenta corregir:
  1. Si el indicativo ya es una estación establecida → se confía en él.
  2. Si no, se buscan candidatas entre estaciones establecidas
     (`frames_count >= 5`, activas en 30 días) con distancia de Levenshtein ≤ 2.
  3. Puntuación por evidencia: cercanía del indicativo, mismo SSID,
     similitud del comentario (difflib), destino habitual coincidente y
     proximidad de la posición a la known de la estación.
  4. Se exige un ganador ÚNICO con score ≥ 6 y margen ≥ 2 sobre la segunda.
     Si hay empate/ambigüedad (p.ej. `ED4ZAD-13` entre `ED4YAZ` y `ED4YAF`
     sin posición que desempate) → se DESCARTA, no se adivina.
  5. Corregido el indicativo, `_sanitize_corrected_position()` elimina las
     coordenadas si están a > 100 km del sitio conocido de la estación
     (los bytes de posición también pueden venir corruptos).
  6. La trama se guarda con `corrected_from = <indicativo original>` y se
     registra `CORRECT orig -> nuevo` en el log. Si no se puede corregir:
     `DROP uncorrectable bad-CRC`.

Parámetros ajustables por entorno:
`APRS_CORRECT_MIN_ESTABLISHED` (5), `APRS_CORRECT_RECENT_DAYS` (30),
`APRS_CORRECT_MAX_DIST` (2), `APRS_CORRECT_MIN_SCORE` (6),
`APRS_CORRECT_MARGIN` (2), `APRS_CORRECT_POS_MAX_KM` (100).

La columna `frames.corrected_from` (migración automática en `init_db`)
guarda el indicativo original para trazabilidad / futura visualización.

## Reaplicar el parche de owrx tras una actualización de OpenWebRX
```bash
TS=$(date +%Y%m%d-%H%M%S)
sudo cp /usr/lib/python3/dist-packages/owrx/lora.py /usr/lib/python3/dist-packages/owrx/lora.py.bak-$TS
sudo cp owrx-lora.py /usr/lib/python3/dist-packages/owrx/lora.py
sudo rm -f /usr/lib/python3/dist-packages/owrx/__pycache__/lora.cpython-*.pyc
sudo systemctl restart openwebrx
```
Si el archivo upstream cambió, aplicar a mano solo el bloque de `parseAprs`.

## Limpieza de BD (2026-12-08)
Se borraron las estaciones fantasma confirmadas (errores de bits de
estaciones reales): FA5RCA-13, FB5KGJ-15, VB5RCA-13, VA5KGJ-17, VA5KGJ-14,
CG5KGJ-17, ECUKGJ-11, GA5KGJ-5, ED4ZAD-13, EB5TC-11.
Se conservaron las estaciones reales de 1-2 tramas (ED5YBE-10, EA5WA-10,
EA5LN-10, EC5Z-10, EA5JZL-11, EA5RKS-10, FA6XJR-8) y EA5KGJ-14 (Chirptenna
local, QTH del receptor).