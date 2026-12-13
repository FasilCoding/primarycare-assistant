#!/usr/bin/env bash
# Runs on the VM as the "deploy" user (called by .github/workflows/deploy.yml).
#   bash remote-deploy.sh <release-id> <path-to-release-tarball>
# Unpacks the release, installs production dependencies, switches the "current" link,
# restarts the service, checks /healthz, and rolls back to the previous release on failure.
set -euo pipefail

RELEASE_ID="$1"
TARBALL="$2"
APP_ROOT=/opt/intake
RELEASES="$APP_ROOT/releases"
TARGET="$RELEASES/$RELEASE_ID"
KEEP=3

echo "==> Unpacking $RELEASE_ID"
rm -rf "$TARGET"
mkdir -p "$TARGET"
tar -xzf "$TARBALL" -C "$TARGET"
rm -f "$TARBALL"

echo "==> Installing production dependencies"
cd "$TARGET"
npm ci --omit=dev --no-audit --no-fund

# The live release before this deploy (empty on the first deploy or if the link is broken).
PREVIOUS=""
if [[ -L "$APP_ROOT/current" ]]; then
  PREVIOUS="$(readlink -e "$APP_ROOT/current" 2>/dev/null || true)"
  [[ "$PREVIOUS" == "$RELEASES"/* ]] || PREVIOUS=""
fi

switch_to() {
  ln -sfn "$1" "$APP_ROOT/current.tmp"
  mv -Tf "$APP_ROOT/current.tmp" "$APP_ROOT/current"
  sudo /usr/bin/systemctl restart intake
}

healthy() {
  for _ in $(seq 1 30); do
    if curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

echo "==> Switching to $RELEASE_ID and restarting"
switch_to "$TARGET"

if healthy; then
  echo "==> Healthy"
else
  echo "!! Health check failed. Recent log:" >&2
  sudo /usr/bin/journalctl -u intake -n 40 --no-pager >&2 || true
  if [[ -n "$PREVIOUS" && -d "$PREVIOUS" && "$PREVIOUS" != "$TARGET" ]]; then
    echo "!! Rolling back to $(basename "$PREVIOUS")" >&2
    switch_to "$PREVIOUS"
    healthy && echo "!! Rolled back; the previous release is running." >&2
  fi
  exit 1
fi

echo "==> Removing old releases (keeping $KEEP)"
cd "$RELEASES"
ls -1t | tail -n +$((KEEP + 1)) | while read -r old; do
  [[ "$RELEASES/$old" == "$(readlink -f "$APP_ROOT/current")" ]] || rm -rf "${RELEASES:?}/$old"
done
