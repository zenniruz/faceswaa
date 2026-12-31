#!/usr/bin/env bash
# faceswaa deploy for a fresh Ubuntu/Debian EC2 instance. Run it from a git checkout:
#
#   git clone -b arena/19815678-faceswaa https://github.com/zenniruz/faceswaa.git
#   cd faceswaa
#   sudo DOMAIN=studio.example.com ./deploy/install.sh
#
# Safe to re-run: it rebuilds from the current checkout and keeps the saved domain.
# Update the code with `git pull` first, then run the same command.
# Without DOMAIN it uses https://<your-ip-with-dashes>.sslip.io (the camera needs HTTPS).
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

  # Keep the domain across re-runs if it is not passed again. An automatic
  # sslip.io name is worked out again, because the server's IP may have changed.
  if [ -z "$DOMAIN" ] && [ -f .env ]; then
    DOMAIN="$(grep -E '^DOMAIN=' .env | cut -d= -f2- || true)"
    case "$DOMAIN" in *.sslip.io) DOMAIN="" ;; esac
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

  local public_ip dns_ip caddyfile="Caddyfile"
  public_ip="$(detect_public_ip)"

  # Browsers only allow the camera over HTTPS. With no domain of your own,
  # use the free sslip.io name for this IP so a certificate can be issued.
  if [ -z "$DOMAIN" ] && [ -n "$public_ip" ]; then
    DOMAIN="${public_ip//./-}.sslip.io"
    log "No domain given: using https://$DOMAIN"
  fi
  [ -n "$DOMAIN" ] && caddyfile="Caddyfile.https"

  printf 'DOMAIN=%s\nCADDYFILE=%s\n' "$DOMAIN" "$caddyfile" > .env

  if [ -n "$DOMAIN" ]; then
    log "Checking DNS for $DOMAIN"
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
  docker compose up -d --build --force-recreate --remove-orphans

  log "Waiting for the app to become healthy"
  local status="starting"
  for _ in $(seq 1 60); do
    status="$(docker inspect --format '{{.State.Health.Status}}' faceswaa 2>/dev/null || echo starting)"
    [ "$status" = "healthy" ] && break
    sleep 3
  done
  [ "$status" = "healthy" ] || die "App did not become healthy. Check logs: cd $repo/deploy && sudo docker compose logs faceswaa"

  if [ -z "$DOMAIN" ]; then
    warn "Could not find this server's public IP, so HTTPS is off and the CAMERA WILL NOT WORK. Re-run with DOMAIN=your.domain"
    return
  fi

  log "Checking that https://$DOMAIN answers (the first certificate can take a minute)"
  local https_ok=0
  for _ in $(seq 1 30); do
    if curl -fsS -m 5 "https://$DOMAIN/api/health" >/dev/null 2>&1; then https_ok=1; break; fi
    sleep 3
  done

  echo
  if [ "$https_ok" -eq 1 ]; then
    echo "faceswaa is running. Open: https://$DOMAIN"
  else
    warn "The app is running but https://$DOMAIN does not answer yet.
In the EC2 security group, allow inbound TCP 80 and 443 from 0.0.0.0/0, then re-run this command.
Certificate logs: cd $repo/deploy && sudo docker compose logs caddy"
  fi
  echo "  Update later: sudo ./deploy/install.sh   |   Logs: cd $repo/deploy && sudo docker compose logs -f"
}

detect_public_ip() {
  local token ip=""
  token="$(curl -fsS -m 5 -X PUT 'http://169.254.169.254/latest/api/token' \
    -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' 2>/dev/null || true)"
  if [ -n "$token" ]; then
    ip="$(curl -fsS -m 5 -H "X-aws-ec2-metadata-token: $token" \
      http://169.254.169.254/latest/meta-data/public-ipv4 2>/dev/null || true)"
  fi
  if [ -z "$ip" ]; then
    ip="$(curl -fsS -m 5 https://checkip.amazonaws.com 2>/dev/null | tr -d '[:space:]' || true)"
  fi
  if [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then printf '%s' "$ip"; fi
}

main "$@"
