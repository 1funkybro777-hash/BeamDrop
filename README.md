# BeamDrop — Offline High-Speed Hotspot File & Video Sharing

Share unlimited-size videos, photos, folders, APKs, ZIPs, and text notes between your **phone and laptop** at full Wi-Fi hotspot speed — **100% offline**, zero mobile data, zero cloud servers, and **no app install required on your phone**.

## Android APK (Install on Phone)

Download **`BeamDrop.apk`** directly ([Download APK](https://github.com/1funkybro777-hash/BeamDrop/raw/main/BeamDrop.apk)) and install it on your Android 7.0+ phone:

1. Turn on your phone's **Wi-Fi Hotspot** (no mobile data needed) and connect your laptop to it.
2. Open **BeamDrop** on your phone — it starts a fast local hotspot server automatically (`ON` badge).
3. Open the URL shown in the blue bar (e.g. `http://192.168.43.1:8080`) or scan the QR code from your laptop browser to send and receive files/videos in both directions.
4. You can also share directly from **Gallery / Files / any app → Share → BeamDrop**, or tap **Laptop URL** to connect to a laptop running `node server.js`.

Rebuild the APK locally with:

```bash
./android-app/build-apk.sh
```

## Laptop Server Quick Start

1. **Start BeamDrop on your laptop** (requires Node.js 18+, zero `npm install` needed):
   - **Linux / macOS**: `./start.sh` (or `node server.js`)
   - **Windows**: Double-click `start.bat` (or `node server.js`)
2. **Connect over Wi-Fi Hotspot (no internet needed)**:
   - **Option A (Phone Hotspot):** Turn on your phone's Wi-Fi Hotspot (you can keep mobile data **off**). Connect your laptop to that hotspot.
   - **Option B (Laptop Hotspot):** Turn on your laptop's Mobile Hotspot and connect your phone to it.
3. **Open BeamDrop**:
   - On your laptop: open `http://localhost:8080`
   - On your phone: **scan the QR code** shown on the laptop screen (or type the printed hotspot URL, e.g. `http://192.168.43.15:8080`).

## Features

- **Unlimited file size & direct disk streaming:** Videos and large archives stream directly to disk in `8–32 MB` binary chunks with constant low RAM usage.
- **Resumable transfers:** If Wi-Fi drops mid-transfer, BeamDrop resumes from the exact last saved byte instead of restarting. Pause, resume, or cancel anytime.
- **Instant video streaming:** Play HD/4K videos directly in the browser with HTTP Range (`206 Partial Content`) instant seeking.
- **Two-way sharing:** Send files, videos, photos, or entire folders from Phone → Laptop and Laptop → Phone.
- **Multi-file streaming ZIP download:** Bundle selected files or everything in a zero-compression `STORE` ZIP/ZIP64 stream at full disk speed.
- **Instant clipboard notes & links:** Beam Wi-Fi passwords, links, or text snippets between devices in real time.
- **100% offline QR code & UI:** No external CDNs, fonts, or libraries required at runtime.
- **Optional PIN lock:** Toggle a 4–12 character PIN from Settings when sharing on a shared Wi-Fi network.

## Options

```bash
node server.js --port 8080 --dir "/path/to/save/folder" --pin 4829
```

Received files are saved to `~/BeamDrop Received` by default.

## Tests

```bash
npm test
```
