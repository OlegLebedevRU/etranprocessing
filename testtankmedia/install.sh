#!/usr/bin/env bash
# Install as the stand owner, after transferring the verified bundle.
set -euo pipefail
umask 077
cd "$HOME/testtankmedia"
: "${CAMERA_HOST:?provide the verified server name}"
[[ $CAMERA_HOST =~ ^[[:alnum:]][[:alnum:].-]+$ ]] || exit 64
exec 8>.running
flock -n 8 || { echo "Stop the foreground agents first" >&2; exit 75; }
sha256sum --quiet -c --strict SHA256SUMS
bash -n run.sh
mkdir -p "$HOME/.local/bin"
for link in "$HOME/tank" "$HOME/.local/bin/tank"; do
  if [[ -e "$link" || -L "$link" ]]; then
    [[ "$link" -ef "$PWD/tank.py" ]] || { echo "$link already in use" >&2; exit 1; }
  fi
done
if [[ -f camera-host && $(<camera-host) != "$CAMERA_HOST" ]]; then
  echo "camera-host mismatch" >&2
  exit 1
fi
printf '%s\n' "$CAMERA_HOST" > camera-host
loginctl enable-linger "$(id -un)" --no-ask-password
chmod 700 tank.py run.sh
./tank.py doctor
for link in "$HOME/tank" "$HOME/.local/bin/tank"; do
  if [[ ! -e "$link" ]]; then ln -s "$PWD/tank.py" "$link"; fi
done
