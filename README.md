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

## Deploy on EC2 (one command)

### Before you run it

1. **Launch an EC2 instance:** Ubuntu 22.04 or 24.04, `t3.large` (8 GB) or similar, at least 20 GB disk.
2. **Security group:** allow inbound **22** (SSH), **80** and **443** (HTTP/HTTPS, from anywhere).
   Do not open 3000; the app is reachable only through Caddy.
3. **Elastic IP:** attach one so the address does not change on reboot.
4. **Domain:** create an **A record** for your domain (e.g. `studio.yourdomain.com`) pointing to
   the Elastic IP. This is required for HTTPS, and phones need HTTPS for the camera.
   The installer warns you if DNS is not pointing at the server yet.

### Deploy

The repo is private, so the installer needs a **read-only GitHub token**. Create one once:

1. GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Resource owner: `zenniruz`. Repository access: **Only select repositories** → `faceswaa`.
3. Permissions → Repository permissions → **Contents: Read-only**. Nothing else.
4. Generate and copy it (it starts with `github_pat_`).

On the EC2 instance, store it in a variable without it appearing in your shell history:

```bash
read -rs -p "GitHub token: " GH_TOKEN; echo; export GH_TOKEN
```

Then run the single command, replacing the domain:

```bash
curl -fsSL -H "Authorization: token $GH_TOKEN" https://raw.githubusercontent.com/zenniruz/faceswaa/arena/19815678-faceswaa/deploy/install.sh | sudo GH_TOKEN="$GH_TOKEN" DOMAIN=studio.yourdomain.com BRANCH=arena/19815678-faceswaa bash
```

Once this branch is merged into `main`, use `.../faceswaa/main/deploy/install.sh` and `BRANCH` can be dropped.
The token is used only to download the code. It is not stored on disk; git gets it per command and it is discarded.

The installer:

- installs Docker and the Compose plugin (if missing) and a 2 GB swap file
- clones this repo to `/opt/faceswaa`
- builds and starts the app, plus Caddy for HTTPS (certificate issued automatically)
- restarts everything on reboot

When it finishes, it prints `https://studio.yourdomain.com`. The first build takes a few minutes.

### Change or add a domain

Run the same command with the new domain. The installer updates `deploy/.env` and reloads Caddy:

```bash
curl -fsSL -H "Authorization: token $GH_TOKEN" https://raw.githubusercontent.com/zenniruz/faceswaa/arena/19815678-faceswaa/deploy/install.sh | sudo GH_TOKEN="$GH_TOKEN" DOMAIN=new.yourdomain.com BRANCH=arena/19815678-faceswaa bash
```

### Update to the latest code

Run the same command again without `DOMAIN`. Your saved domain is kept:

```bash
curl -fsSL -H "Authorization: token $GH_TOKEN" https://raw.githubusercontent.com/zenniruz/faceswaa/arena/19815678-faceswaa/deploy/install.sh | sudo GH_TOKEN="$GH_TOKEN" BRANCH=arena/19815678-faceswaa bash
```

### No domain yet (testing only)

Leave out `DOMAIN` to serve over plain HTTP at `http://<server-ip>`. Desktop browsers work,
but phone cameras will be blocked because they require HTTPS.

### Useful commands

```bash
cd /opt/faceswaa/deploy
sudo docker compose ps                 # status
sudo docker compose logs -f faceswaa   # app logs
sudo docker compose logs -f caddy      # HTTPS / certificate logs
sudo docker compose restart            # restart both
```

### Troubleshooting

- **Certificate not issued:** DNS must point to the Elastic IP, and ports 80 and 443 must be open in the
  security group. Check `sudo docker compose logs caddy`.
- **Installer says the app did not become healthy:** run `sudo docker compose logs faceswaa`.
- **404 when downloading install.sh:** the repo is private, so the `Authorization` header and `GH_TOKEN` are required. Check the token has Contents read access to `faceswaa`, and that it has not expired.
- **Out of memory on a small instance:** the app is capped at 5 GB and the installer adds 2 GB swap.

### Configuration

Set in `deploy/docker-compose.yml`, or with `deploy/.env`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `DOMAIN` (`.env`) | empty (HTTP on :80) | Public domain for automatic HTTPS |
| `MAX_UPLOAD_MB` | `80` | Largest accepted upload |
| `FFMPEG_THREADS` | `2` | Threads per MP4 conversion |
| `TRANSCODE_TIMEOUT_MS` | `180000` | MP4 conversion time limit |

Installer options: `DOMAIN`, `GH_TOKEN` (private repo), `BRANCH` (default `main`), `REPO_URL`, `INSTALL_DIR` (default `/opt/faceswaa`).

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
