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

## Deploy on EC2

### Before you run it

1. **Launch an EC2 instance:** Ubuntu 22.04 or 24.04, `t3.large` (8 GB) or similar, at least 20 GB disk.
2. **Security group:** allow inbound **22** (SSH), **80** and **443** (HTTP/HTTPS, from anywhere).
   Do not open 3000; the app is reachable only through Caddy.
3. **Elastic IP:** attach one so the address does not change on reboot.
4. **Domain:** create an **A record** for your domain (e.g. `studio.yourdomain.com`) pointing to
   the Elastic IP. HTTPS needs this, and phones need HTTPS for the camera.

### Deploy

SSH into the instance, then:

```bash
git clone -b arena/19815678-faceswaa https://github.com/zenniruz/faceswaa.git
cd faceswaa
sudo DOMAIN=studio.yourdomain.com ./deploy/install.sh
```

The repo is private, so `git clone` asks for credentials: enter your GitHub username, and use a
GitHub personal access token (with read access to the repo) as the password. Or run `gh auth login` first.

Once this branch is merged into `main`, clone `main` and drop `-b ...`.

The installer:

- installs Docker and the Compose plugin (if missing) and a 2 GB swap file
- builds and starts the app, plus Caddy for HTTPS (certificate issued automatically)
- restarts everything on reboot

When it finishes, it prints `https://studio.yourdomain.com`. The first build takes a few minutes.

### Change the domain

```bash
cd faceswaa
sudo DOMAIN=new.yourdomain.com ./deploy/install.sh
```

### Update to the latest code

```bash
cd faceswaa
git pull
sudo ./deploy/install.sh
```

The saved domain is kept when `DOMAIN` is not passed.

### No domain

Run `sudo ./deploy/install.sh` without `DOMAIN`. The installer uses
`https://<your-ip-with-dashes>.sslip.io` (for example `https://3-91-20-7.sslip.io`), with a free
certificate, so the camera works. Ports 80 and 443 must be open. If the server's IP changes,
run the installer again.

### Useful commands

```bash
cd faceswaa/deploy
sudo docker compose ps                 # status
sudo docker compose logs -f faceswaa   # app logs
sudo docker compose logs -f caddy      # HTTPS / certificate logs
sudo docker compose restart            # restart both
```

### Troubleshooting

- **Certificate not issued:** DNS must point to the Elastic IP, and ports 80 and 443 must be open in the
  security group. Check `sudo docker compose logs caddy`.
- **Installer says the app did not become healthy:** run `sudo docker compose logs faceswaa`.
- **`git clone` asks for a password and fails:** GitHub no longer accepts account passwords over HTTPS.
  Use a personal access token as the password, or `gh auth login`.
- **Out of memory on a small instance:** the app is capped at 5 GB and the installer adds 2 GB swap.

### Configuration

Set in `deploy/docker-compose.yml`, or with `deploy/.env` (written by the installer):

| Variable | Default | Purpose |
| --- | --- | --- |
| `DOMAIN` (`.env`) | empty (HTTP on :80) | Public domain for automatic HTTPS |
| `MAX_UPLOAD_MB` | `80` | Largest accepted upload |
| `FFMPEG_THREADS` | `2` | Threads per MP4 conversion |
| `TRANSCODE_TIMEOUT_MS` | `180000` | MP4 conversion time limit |

Without Docker, run `npm ci --omit=dev && npm run vendor`, install ffmpeg, and use `npm start`
under systemd. This setup does not include HTTPS, so you will need your own reverse proxy.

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
deploy/            install.sh (one-command deploy), Dockerfile, docker-compose.yml, Caddyfile
tests/             Server tests (node --test)
```
