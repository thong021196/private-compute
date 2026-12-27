#!/bin/bash
# Makes the test server (vps.sh) one that is in use: Docker with a few services, a closed firewall, 26 GB of disk left.
set -eu
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
apt-get update -qq
apt-get install -y -qq docker.io docker-compose-v2 >/dev/null
mkdir -p /srv/app
cat > /srv/app/compose.yml <<'Y'
services:
  db:
    image: "postgres:16-alpine"
    restart: unless-stopped
    environment: { POSTGRES_PASSWORD: x }
    mem_limit: 512m
    volumes: ["db:/var/lib/postgresql/data"]
  web:
    image: "nginx:alpine"
    restart: unless-stopped
    ports: ["80:80"]
    mem_limit: 128m
  internal:
    image: "nginx:alpine"
    restart: unless-stopped
    ports: ["172.17.0.1:8400:80"]
  beat:
    image: "busybox"
    restart: unless-stopped
    command: ["sh", "-c", "while :; do if wget -q -T 5 -O /dev/null http://web; then echo ok; else echo FAIL; fi; sleep 5; done"]
volumes:
  db: {}
Y
cd /srv/app
docker compose up -d
ufw default deny incoming
ufw default allow outgoing
ufw default deny routed
ufw allow 22/tcp
ufw --force enable
docker ps --format '{{.Names}} {{.Status}}'
free=$(df -Pk / | awk 'NR==2{print int($4/1048576)}')
fallocate -l "$((free - 26))G" /srv/fill
df -h /

