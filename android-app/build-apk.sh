#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

SDK="${ANDROID_HOME:-/opt/android-sdk}"
BT="$SDK/build-tools/34.0.0"
PLATFORM="$SDK/platforms/android-34/android.jar"
OUT_DIR="build"
APK_OUT="../BeamDrop.apk"
KEYSTORE="${BEAMDROP_KEYSTORE:-/tmp/beamdrop-release.keystore}"
KEY_PASS="${BEAMDROP_KEY_PASS:-beamdrop123}"

# Keep web assets in sync with ../public
mkdir -p assets/public
cp -f ../public/* assets/public/

# Generate fallback PNG launcher icons for API 24-25 compatibility
python3 - <<'PY'
import os, struct, zlib, math

def write_png(path, size):
    rows = []
    cx = cy = size / 2.0
    r_pad = size * 0.10
    radius = size * 0.22
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            # Rounded square mask
            dx = max(abs(x - cx) - (cx - r_pad - radius), 0.0)
            dy = max(abs(y - cy) - (cy - r_pad - radius), 0.0)
            inside = math.hypot(dx, dy) <= radius
            if not inside:
                row.extend((0, 0, 0, 0))
                continue
            # Cobalt background #0F62FE
            rr, gg, bb = 15, 98, 254
            # Draw clean white upward arrow + base bar
            nx = (x - cx) / (size * 0.32)
            ny = (y - cy) / (size * 0.32)
            is_stem = abs(nx) <= 0.14 and -0.45 <= ny <= 0.45
            is_head = ny <= -0.05 and ny >= -0.62 and abs(abs(nx) - (ny + 0.62)) <= 0.16 and abs(nx) <= 0.56
            is_base = abs(nx) <= 0.55 and 0.52 <= ny <= 0.70
            if is_stem or is_head or is_base:
                rr, gg, bb = 255, 255, 255
            row.extend((rr, gg, bb, 255))
        rows.append(bytes(row))
    raw = b''.join(rows)
    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b'')
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(png)

for density, sz in [('mdpi', 48), ('hdpi', 72), ('xhdpi', 96), ('xxhdpi', 144), ('xxxhdpi', 192)]:
    write_png(f'res/mipmap-{density}/ic_launcher.png', sz)
PY

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/gen" "$OUT_DIR/classes" "$OUT_DIR/dex"

echo "1/6 Compiling Android resources..."
"$BT/aapt2" compile --dir res -o "$OUT_DIR/resources.zip"

echo "2/6 Linking resources & assets..."
"$BT/aapt2" link \
  -o "$OUT_DIR/unsigned.apk" \
  -I "$PLATFORM" \
  --manifest AndroidManifest.xml \
  -A assets \
  --java "$OUT_DIR/gen" \
  "$OUT_DIR/resources.zip" \
  --auto-add-overlay

echo "3/6 Compiling Java sources..."
mapfile -t JAVA_FILES < <(find src "$OUT_DIR/gen" -name '*.java')
javac --release 11 -classpath "$PLATFORM" -d "$OUT_DIR/classes" "${JAVA_FILES[@]}"

echo "4/6 Converting bytecode to DEX..."
mapfile -t CLASS_FILES < <(find "$OUT_DIR/classes" -name '*.class')
"$SDK/cmdline-tools/latest/bin/d8" --lib "$PLATFORM" --min-api 24 --output "$OUT_DIR/dex" "${CLASS_FILES[@]}"

echo "5/6 Packaging classes.dex & zipaligning..."
python3 - <<'PY'
import zipfile
with zipfile.ZipFile('build/unsigned.apk', 'a', compression=zipfile.ZIP_DEFLATED) as zf:
    zf.write('build/dex/classes.dex', 'classes.dex')
PY
"$BT/zipalign" -f -p 4 "$OUT_DIR/unsigned.apk" "$OUT_DIR/aligned.apk"

echo "6/6 Signing & verifying APK..."
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v \
    -keystore "$KEYSTORE" \
    -alias beamdrop \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$KEY_PASS" -keypass "$KEY_PASS" \
    -dname "CN=BeamDrop, O=BeamDrop, C=IN" >/dev/null 2>&1
fi

"$BT/apksigner" sign \
  --ks "$KEYSTORE" \
  --ks-key-alias beamdrop \
  --ks-pass "pass:$KEY_PASS" \
  --key-pass "pass:$KEY_PASS" \
  --out "$APK_OUT" \
  "$OUT_DIR/aligned.apk"

"$BT/apksigner" verify --print-certs "$APK_OUT"
ls -lh "$APK_OUT"
echo "SUCCESS: Built signed APK at $APK_OUT"
