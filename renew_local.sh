#!/bin/bash
set -e

REPO_DIR="/storage/emulated/0/Download/iptv-auto-proxy-cloakbrowser"
PROOT_ROOTFS="/data/user/0/com.agy/files/usr/var/lib/proot-distro/containers/ubuntu/rootfs"
RENDER_UPDATE_URL="https://iptv-auto-register.onrender.com/update-creds?username=szaby&password=2002"

unset LD_PRELOAD
export LD_LIBRARY_PATH="/data/user/0/com.agy/files/usr/lib"
export PROOT_TMP_DIR="/data/user/0/com.agy/files/usr/tmp"
export PROOT_LOADER="/data/user/0/com.agy/files/usr/libexec/proot/loader"
export GIT_CONFIG_NOSYSTEM=1

echo "[*] IPTV helyi regisztráció indítása (proot)..."
if ! proot --link2symlink -0 -r "$PROOT_ROOTFS" \
  -b /dev -b /proc -b /sys -b /storage/emulated/0:/mnt/sd \
  -w /mnt/sd/Download/iptv-auto-proxy-cloakbrowser \
  /usr/bin/env -i HOME=/root PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin TERM=xterm-256color \
  node server.js --register-once; then
  echo "[-] Helyi regisztráció sikertelen!"
  command -v agy-notify >/dev/null 2>&1 && agy-notify post -t "IPTV hiba" -m "A helyi fiók-regisztráció sikertelen volt." || true
  exit 1
fi

CREDS_FILE="$REPO_DIR/active_creds.json"
if [ ! -f "$CREDS_FILE" ]; then
  echo "[-] Hiányzik az active_creds.json!"
  exit 1
fi

USER_NAME=$(python -c "import json; print(json.load(open('$CREDS_FILE'))['username'])" 2>/dev/null || echo "uj-fiok")

echo "[*] Feltöltés élő Renderre (/update-creds)..."
RESP=$(curl -s -X POST -H "Content-Type: application/json" -d @"$CREDS_FILE" "$RENDER_UPDATE_URL" || true)
echo "[*] Render válasz: $RESP"

if [ -f "$HOME/.iptv_extra_targets" ]; then
  while IFS= read -r EXTRA_URL || [ -n "$EXTRA_URL" ]; do
    EXTRA_URL=$(echo "$EXTRA_URL" | tr -d '\r\n' | xargs)
    [ -z "$EXTRA_URL" ] && continue
    echo "[*] Feltöltés extra célra (/update-creds)..."
    ERESP=$(curl -s -X POST -H "Content-Type: application/json" -d @"$CREDS_FILE" "$EXTRA_URL" || true)
    echo "[*] Extra válasz: $ERESP"
  done < "$HOME/.iptv_extra_targets"
fi

AUTH_PREFIX=""
if [ -f "$HOME/.iptv_git_auth" ]; then
  AUTH_PREFIX=$(cat "$HOME/.iptv_git_auth" | tr -d '\r\n')
elif [ -f "/storage/emulated/0/Download/iptv/.git/config" ]; then
  AUTH_PREFIX=$(grep -o 'https://[^@]*@github\.com' /storage/emulated/0/Download/iptv/.git/config | head -n1 || true)
fi

if [ -n "$AUTH_PREFIX" ]; then
  echo "[*] Mentés GitHubra (active_creds.json)..."
  git -C "$REPO_DIR" config --global --add safe.directory "$REPO_DIR" >/dev/null 2>&1 || true
  git -C "$REPO_DIR" add active_creds.json
  if ! git -C "$REPO_DIR" diff --cached --quiet; then
    git -C "$REPO_DIR" commit -m "Auto-renew trial: $USER_NAME"
    git -C "$REPO_DIR" push "${AUTH_PREFIX}/0szaby0-lab/iptv-auto-proxy-cloakbrowser.git" main
  fi
fi

command -v agy-notify >/dev/null 2>&1 && agy-notify post -t "IPTV megújítva" -m "Aktív fiók: $USER_NAME (Render frissítve)" || true
echo "[+] Kész: $USER_NAME"
