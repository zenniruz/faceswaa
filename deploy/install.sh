#!/usr/bin/env bash
# faceswaa deploy for a fresh Ubuntu/Debian EC2 instance. Run it from a git checkout:
#
#   git clone -b arena/19815678-faceswaa https://github.com/zenniruz/faceswaa.git
#   cd faceswaa
#   sudo DOMAIN=studio.example.com ./deploy/install.sh
#
# Safe to re-run: it rebuilds from the current checkout and keeps the saved domain.
# Update the code with `git pull` first, then run the same command.
# Without DOMAIN it serves plain HTTP on port 80 (phone camera will NOT work).
set -euo pipefail

DOMAIN="${DOMAIN:-}"

log()  { printf '\n\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\n\033[1;33mWarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\n\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

main() {
  [ "$(id -u)" -eq 0 ] || die "Run with sudo: sudo DOMAIN=your.domain ./deploy/install.sh"
  command -v apt-get >/dev/null 2>&1 || die "This installer supports Ubuntu/Debian (apt) only."

  # The checkout this script lives in (deploy/ is one level below the repo root).
  local repo
  repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  [ -f "$repo/deploy/docker-compose.yml" ] || die "Run this from the faceswaa checkout: ./deploy/install.sh"
  cd "$repo/deploy"

  # Keep the domain across re-runs if it is not passed again.
  if [ -z "$DOMAIN" ] && [ -f .env ]; then
    DOMAIN="$(grep -E '^DOMAIN=' .env | cut -d= -f2- || true)"
  fi
  DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN%/}"

  log "Installing base packages"
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates >/dev/null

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

  printf 'DOMAIN=%s\n' "$DOMAIN" > .env

  local public_ip="" dns_ip token
  if [ -n "$DOMAIN" ]; then
    log "Checking DNS for $DOMAIN"
    token="$(curl -fsS -m 5 -X PUT 'http://169.254.169.254/latest/api/token' \
      -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' 2>/dev/null || true)"
    if [ -n "$token" ]; then
      public_ip="$(curl -fsS -m 5 -H "X-aws-ec2-metadata-token: $token" \
        http://169.254.169.254/latest/meta-data/public-ipv4 2>/dev/null || true)"
    else
      public_ip="$(curl -fsS -m 5 https://checkip.amazonaws.com 2>/dev/null | tr -d '[:space:]' || true)"
    fi
    dns_ip="$(getent ahostsv4 "$DOMAIN" | awk '{print $1; exit}' || true)"
    if [ -z "$dns_ip" ]; then
      warn "$DOMAIN does not resolve yet. Add an A record pointing to ${public_ip:-the public IP of this server}. HTTPS will start working once DNS propagates."
    elif [ -z "$public_ip" ]; then
      echo "$DOMAIN resolves to $dns_ip (could not read this server's public IP to compare)"
    elif [ "$dns_ip" != "$public_ip" ]; then
      warn "$DOMAIN points to $dns_ip but this server is $public_ip. Fix the A record, then re-run this command."
    else
      echo "DNS OK: $DOMAIN -> $dns_ip"
    fi
  fi

  log "Building and starting containers from $repo (first build takes a few minutes)"
  docker compose up -d --build --remove-orphans

  log "Waiting for the app to become healthy"
  local status="starting"
  for _ in $(seq 1 60); do
    status="$(docker inspect --format '{{.State.Health.Status}}' faceswaa 2>/dev/null || echo starting)"
    [ "$status" = "healthy" ] && break
    sleep 3
  done
  [ "$status" = "healthy" ] || die "App did not become healthy. Check logs: cd $repo/deploy && sudo docker compose logs faceswaa"

  echo
  echo "faceswaa is running."
  if [ -n "$DOMAIN" ]; then
    echo "  Open: https://$DOMAIN"
  else
    echo "  Open: http://${public_ip:-<your-server-ip>}  (no domain set: HTTPS and phone camera are unavailable)"
  fi
  echo "  Update later: git pull && sudo ./deploy/install.sh   |   Logs: cd $repo/deploy && sudo docker compose logs -f"
}

main "$@"
