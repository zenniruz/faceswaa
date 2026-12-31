# faceswaa

A personal studio for creators who want to appear on camera without showing their face.
Upload a picture or video of the face and hair you want to use. Then record yourself on
webcam or phone: the uploaded face follows every head and facial movement of your live
face in real time.

- **Private and self-hosted.** Single user, no accounts, no database, no uploads kept after use.
- **Runs in the browser.** Face tracking (MediaPipe FaceMesh, vendored locally, no CDN),
  warp and blending all happen on the device. The server only serves files, and can
  optionally convert a recording to MP4.
- **Responsive.** Tabbed layout on Android phones, three-column studio on desktop.
- **Light on the server.** Designed for a small 8 GB EC2 instance.

## Quick start (local)

Requirements: Node.js 20 or newer (22 recommended). ffmpeg is optional, needed only for MP4 export.

```bash
npm install
npm run vendor     # copies MediaPipe runtime into public/vendor (run once, and after upgrades)
npm start          # http://localhost:3000
```

`npm run dev` restarts on file changes. `npm test` runs the server tests.

Camera access requires HTTPS or `localhost`. Browsers block the webcam on plain
HTTP from other devices, so for phone testing use the HTTPS setup below.

## Using the studio

1. **Avatar tab:** drop in a photo or short video of the face and hair you want to wear,
   or tap *Use demo portrait*. Look for "Face & hair detected".
2. **Stage tab:** tap *Enable camera* for live motion (front camera on phones, webcam on
   desktop), or switch to *Upload video* to drive the avatar with a clip you already have.
3. **Tune tab:** adjust blend strength, edge feather, colour matching, blink/mouth
   tracking and mirror. Settings are saved in this browser.
4. Press **Record video**. When you stop, choose:
   - **Download WebM**: instant, saved in the browser.
   - **Convert to MP4**: sent to the server for H.264/AAC conversion (needs ffmpeg).

Tips for the cleanest blend: good even light on the avatar photo, face the camera straight
on, keep the avatar photo's head size similar to your camera framing, and keep your head
inside the guide oval.

## Deploy on EC2 (8 GB)

Recommended: Ubuntu 22.04/24.04 on a `t3.large` or `t4g.large`, with a security group
that opens only ports 22, 80 and 443 (from your IP where possible).

### 1. Install Docker

```bash
sudo apt-get update && sudo apt-get install -y docker.io docker-compose-v2 git
sudo usermod -aG docker $USER && newgrp docker
```

### 2. Get the code and run it

```bash
git clone https://github.com/zenniruz/faceswaa.git && cd faceswaa/deploy
docker compose up -d --build
curl -s localhost:3000/api/health
```

The container has a 6 GB memory cap, 2 CPUs and a read-only filesystem. Only `/tmp` is writable.
Each recording is removed as soon as it is converted.

### 3. Put it behind HTTPS (required for the camera on phones)

A reverse proxy handles TLS. Caddy is the simplest option:

```bash
sudo apt-get install -y caddy
```

`/etc/caddy/Caddyfile`:

```
your-domain.example.com {
    request_body {
        max_size 100MB
    }
    reverse_proxy 127.0.0.1:3000
}
```

Point a DNS A record for your domain at the instance's Elastic IP, then
`sudo systemctl reload caddy`. Caddy obtains the certificate automatically.

If you prefer nginx, `deploy/nginx.conf` is an HTTP-only starting point. Add a certificate
(for example with certbot) before using it from a phone.

### Configuration

Environment variables (set in `deploy/docker-compose.yml` or your shell):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `MAX_UPLOAD_MB` | `80` | Largest accepted upload |
| `FFMPEG_THREADS` | `2` | Threads per conversion |
| `TRANSCODE_TIMEOUT_MS` | `180000` | Conversion time limit |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg binary location |

Without Docker: install `ffmpeg` with your package manager, run `npm ci --omit=dev && npm run vendor`,
then `npm start` under a process manager such as systemd.

## Limits and honest notes

- Blend quality and frame rate depend on the device. The studio shows its live FPS. Devices
  without WebGL2 fall back to a simpler Canvas2D renderer, which can look less smooth.
  Real-device performance has not been benchmarked yet; test on your own phone and laptop.
- Live video is recorded in the browser. WebM is the universal format, so MP4 requires the
  server conversion step, and that step needs ffmpeg installed.
- Recordings are capped at 3 minutes in the UI to keep memory use in check.
- Extreme head turns, hands over the face, heavy occlusion and very low light reduce
  tracking. Expect a brief glitch or freeze in that case.
- Use this only with your own likeness or with people who have agreed to it, and disclose
  the use of the avatar to your audience where required.

## Project layout

```
server/            Express host, upload + ffmpeg transcode endpoint
public/index.html  Studio UI (responsive)
public/app.js      UI wiring: sources, camera, recording, settings
public/engine/     Face pipeline: tracker, mesh builder, WebGL2/Canvas2D renderer, geometry
public/vendor/     MediaPipe FaceMesh runtime (generated by `npm run vendor`)
scripts/           vendor-mediapipe.js (copies runtime, generates mesh topology)
deploy/            Dockerfile, docker-compose.yml, nginx.conf
tests/             Server tests (node --test)
```
