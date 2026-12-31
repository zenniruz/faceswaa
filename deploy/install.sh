#!/usr/bin/env bash
# faceswaa one-command deploy for a fresh Ubuntu/Debian EC2 instance.
#
#   curl -fsSL https://raw.githubusercontent.com/zenniruz/faceswaa/main/deploy/install.sh | sudo DOMAIN=studio.example.com bash
#
# Private repo: add GH_TOKEN=<read-only token> to the sudo line and send it to curl as
#   curl -fsSL -H "Authorization: token $GH_TOKEN" <url> | sudo GH_TOKEN="$GH_TOKEN" DOMAIN=... bash
#
# Safe to re-run: it updates the code, keeps your domain, and rebuilds the containers.
# Without DOMAIN it serves over plain HTTP on port 80 (camera will NOT work on phones).
set -euo pipefail

# Stop bash from reading the rest of the script from the curl pipe via child processes.
exec </dev/null

REPO_URL="${REPO_URL:-https://github.com/zenniruz/faceswaa.git}"
BRANCH="${BRANCH:-main}"
INSTALL_DIR="${INSTALL_DIR:-/opt/faceswaa}"
DOMAIN="${DOMAIN:-}"
# Only needed while the repo is private: a GitHub token with read-only "Contents" access.
GH_TOKEN="${GH_TOKEN:-}"
GIT_AUTH=()
if [ -n "$GH_TOKEN" ]; then
  GIT_BASIC="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
  GIT_AUTH=(-c "http.https://github.com/.extraheader=AUTHORIZATION: basic $GIT_BASIC")
fi

log()  { printf '\n\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\n\033[1;33mWarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\n\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

main() {
  [ "$(id -u)" -eq 0 ] || die "Run with sudo: curl ... | sudo DOMAIN=your.domain bash"
  command -v apt-get >/dev/null 2>&1 || die "This installer supports Ubuntu/Debian (apt) only."

  # Keep the domain across re-runs if it is not passed again.
  if [ -z "$DOMAIN" ] && [ -f "$INSTALL_DIR/deploy/.env" ]; then
    DOMAIN="$(grep -E '^DOMAIN=' "$INSTALL_DIR/deploy/.env" | cut -d= -f2- || true)"
  fi
  DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN%/}"

  log "Installing base packages"
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git curl ca-certificates >/dev/null

  if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
    log "Installing Docker and the Compose plugin"
    curl -fsSL https://get.docker.com | sh
  fi
  systemctl enable --now docker >/dev/null 2>&1 || true

  if [ "$(swapon --show | wc -l)" -eq 0 ] && [ ! -f /swapfile ]; then
    log "Adding 2 GB swap (safety margin for builds and video conversion)"
    fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
    echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi

  log "Fetching faceswaa ($BRANCH) into $INSTALL_DIR"
  if [ -d "$INSTALL_DIR/.git" ]; then
    git -C "$INSTALL_DIR" "${GIT_AUTH[@]}" fetch --quiet origin "$BRANCH"
    git -C "$INSTALL_DIR" checkout --quiet "$BRANCH"
    git -C "$INSTALL_DIR" reset --quiet --hard "origin/$BRANCH"
  else
    rm -rf "$INSTALL_DIR"
    git "${GIT_AUTH[@]}" clone --quiet --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
  fi

  cd "$INSTALL_DIR/deploy"
  printf 'DOMAIN=%s\n' "$DOMAIN" > .env

  if [ -n "$DOMAIN" ]; then
    log "Checking DNS for $DOMAIN"
    local_ip="$(curl -fsS -m 5 -X PUT 'http://169.254.169.254/latest/api/token' \
      -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' 2>/dev/null || true)"
    if [ -n "$local_ip" ]; then
      public_ip="$(curl -fsS -m 5 -H "X-aws-ec2-metadata-token: $local_ip" \
        http://169.254.169.254/latest/meta-data/public-ipv4 2>/dev/null || true)"
    else
      public_ip="$(curl -fsS -m 5 https://checkip.amazonaws.com 2>/dev/null | tr -d '[:space:]' || true)"
    fi
    dns_ip="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk 'NR==1{print $1}' || true)"
    if [ -z "$dns_ip" ]; then
      warn "$DOMAIN does not resolve yet. Add an A record pointing to ${public_ip:-the public IP of this server}. HTTPS will start working once DNS propagates."
    elif [ -n "$public_ip" ] && [ "$dns_ip" != "$public_ip" ]; then
      warn "$DOMAIN points to $dns_ip but this server is $public_ip. Fix the A record, then re-run this command."
    else
      echo "DNS OK: $DOMAIN -> $dns_ip"
    fi
  fi

  log "Building and starting containers (first build takes a few minutes)"
  docker compose up -d --build --remove-orphans

  log "Waiting for the app to become healthy"
  for _ in $(seq 1 60); do
    status="$(docker inspect --format '{{.State.Health.Status}}' faceswaa 2>/dev/null || echo starting)"
    [ "$status" = "healthy" ] && break
    sleep 3
  done
  [ "$status" = "healthy" ] || die "App did not become healthy. Check logs: docker compose -f $INSTALL_DIR/deploy/docker-compose.yml logs faceswaa"

  echo
  echo "faceswaa is running."
  if [ -n "$DOMAIN" ]; then
    echo "  Open: https://$DOMAIN"
  else
    echo "  Open: http://${public_ip:-<your-server-ip>}  (no domain set: HTTPS and phone camera are unavailable)"
  fi
  echo "  Update later: re-run the same command.  Logs: cd $INSTALL_DIR/deploy && docker compose logs -f"
}

main "$@"
