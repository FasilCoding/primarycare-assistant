#!/usr/bin/env bash
# One-time setup of a Google Compute Engine e2-micro VM (Debian 12) for the intake app.
# Run on the VM as a sudo user:
#   sudo bash setup-vm.sh <domain> "<deploy public SSH key>"
# Example:
#   sudo bash setup-vm.sh icare.blmtech.com "ssh-ed25519 AAAA... github-deploy"
#
# What it does (safe to run again; it never overwrites secrets it already made):
#   - adds 1 GB swap (the e2-micro has 1 GB RAM)
#   - installs Node.js 22 and Caddy (automatic HTTPS from Let's Encrypt)
#   - creates the "intake" service user (runs the app) and the "deploy" user (used by GitHub Actions)
#   - writes /etc/intake/intake.env with generated secrets (edit it to add your AI key etc.)
#   - installs the systemd service and the Caddy site for <domain>
set -euo pipefail

DOMAIN="${1:-}"
DEPLOY_KEY="${2:-}"
if [[ -z "$DOMAIN" || -z "$DEPLOY_KEY" ]]; then
  echo "Usage: sudo bash setup-vm.sh <domain> \"<deploy public SSH key>\"" >&2
  exit 1
fi
if [[ $EUID -ne 0 ]]; then echo "Run with sudo." >&2; exit 1; fi

APP_ROOT=/opt/intake
ENV_FILE=/etc/intake/intake.env

echo "==> Swap"
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 1G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "==> Packages"
apt-get update -y
apt-get install -y ca-certificates curl gnupg debian-keyring debian-archive-keyring apt-transport-https openssl unattended-upgrades

if ! command -v node >/dev/null || ! node -v | grep -q '^v22\.'; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -y
  apt-get install -y nodejs
fi

if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y
  apt-get install -y caddy
fi

echo "==> Users and folders"
id intake >/dev/null 2>&1 || useradd --system --home "$APP_ROOT" --shell /usr/sbin/nologin intake
id deploy >/dev/null 2>&1 || useradd --create-home --shell /bin/bash deploy
install -d -o deploy -g deploy -m 0755 "$APP_ROOT" "$APP_ROOT/releases"
install -d -o intake -g intake -m 0750 "$APP_ROOT/data"

install -d -o deploy -g deploy -m 0700 /home/deploy/.ssh
touch /home/deploy/.ssh/authorized_keys
grep -qxF "$DEPLOY_KEY" /home/deploy/.ssh/authorized_keys || echo "$DEPLOY_KEY" >> /home/deploy/.ssh/authorized_keys
chown deploy:deploy /home/deploy/.ssh/authorized_keys
chmod 600 /home/deploy/.ssh/authorized_keys

# The deploy user may only restart and check the app service.
cat > /etc/sudoers.d/intake-deploy <<'EOF'
deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart intake, /usr/bin/systemctl is-active intake, /usr/bin/journalctl -u intake *
EOF
chmod 440 /etc/sudoers.d/intake-deploy
visudo -cf /etc/sudoers.d/intake-deploy

echo "==> Environment file"
install -d -m 0750 -o root -g intake /etc/intake
if [[ ! -f "$ENV_FILE" ]]; then
  cat > "$ENV_FILE" <<EOF
# Intake app settings. Owned by root, readable by the intake service only.
# After editing: sudo systemctl restart intake
NODE_ENV=production
PORT=3000
BASE_URL=https://${DOMAIN}
PGLITE_DIR=${APP_ROOT}/data/pglite

# Generated once by setup-vm.sh. Never change FIELD_ENCRYPTION_KEY after real data exists:
# encrypted fields can no longer be read. Back these two values up somewhere safe.
TOKEN_PEPPER=$(openssl rand -base64 32)
FIELD_ENCRYPTION_KEY=$(openssl rand -base64 32)

# Printed once in the log on first start if no platform admin exists (journalctl -u intake).
# PLATFORM_BOOTSTRAP_TOKEN=

# AI provider. Free tiers are for synthetic data only; real patients need a paid plan with a BAA.
# AI_PROVIDER=gemini
# AI_MODEL=gemini-3.5-flash-lite
# GEMINI_API_KEY=

# SMS. Without Twilio, production sends no texts (the dev outbox is off in production).
# SMS_PROVIDER=twilio
# TWILIO_ACCOUNT_SID=
# TWILIO_AUTH_TOKEN=
# TWILIO_FROM=

# Billing. Without Stripe, billing is off in production.
# STRIPE_SECRET_KEY=
# STRIPE_WEBHOOK_SECRET=
EOF
  chown root:intake "$ENV_FILE"
  chmod 640 "$ENV_FILE"
  echo "    Wrote $ENV_FILE (edit it to add your AI key)."
else
  echo "    $ENV_FILE already exists; left unchanged."
fi

echo "==> systemd service"
cat > /etc/systemd/system/intake.service <<EOF
[Unit]
Description=Primary care intake app
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=intake
Group=intake
WorkingDirectory=${APP_ROOT}/current
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/bin/node --max-old-space-size=512 src/server.js
Restart=always
RestartSec=5
# Hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${APP_ROOT}/data
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictSUIDSGID=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable intake >/dev/null

echo "==> Caddy (HTTPS for ${DOMAIN})"
cat > /etc/caddy/Caddyfile <<EOF
${DOMAIN} {
	encode zstd gzip
	reverse_proxy 127.0.0.1:3000
}
EOF
systemctl reload caddy || systemctl restart caddy

echo
echo "Done. Next:"
echo "  1. Point a DNS A record for ${DOMAIN} at this VM's external IP (Caddy gets the certificate once it resolves)."
echo "  2. Edit ${ENV_FILE} to add your AI key, then run the Deploy workflow in GitHub."
echo "  3. After the first deploy: sudo journalctl -u intake | grep -i bootstrap   (one-time platform admin token)"
