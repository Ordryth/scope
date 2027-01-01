#!/bin/bash
set -eu
: "${SCOPE_EXPIRES_AT:?missing session deadline}"
: "${SCOPE_IDLE_MINUTES:?missing idle limit}"
# The guest also enforces both deadlines if the control plane becomes unreachable.
nvidia-smi -L | grep -q GPU
mkdir -p "$HOME/Workspace" "$HOME/Desktop"
ln -sfn "$HOME/Workspace" "$HOME/Desktop/Workspace"
export XDG_RUNTIME_DIR="/tmp/runtime-$(id -u)"
mkdir -m 700 -p "$XDG_RUNTIME_DIR"
Xtigervnc :1 -geometry 1600x900 -depth 24 -rfbunixpath "$HOME/.scope/rfb.sock" -rfbunixmode 0600 -rfbport -1 -localhost yes -SecurityTypes None -AlwaysShared -nolisten tcp &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
for i in {1..30}; do xdpyinfo >/dev/null 2>&1 && break; sleep 1; done
xdpyinfo >/dev/null
dbus-launch --exit-with-session startxfce4 > /tmp/xfce.log 2>&1 &
case "${SCOPE_TEMPLATE:-base}" in
  ml) jupyter lab --no-browser --ip=127.0.0.1 --ServerApp.root_dir="$HOME" > /tmp/jupyter.log 2>&1 &
      (sleep 8; jupyter server list | awk '/^http/{print $1;exit}' | xargs -r firefox) & ;;
  ai-art) for app in comfyui automatic1111 fooocus; do
              cat > "$HOME/Desktop/$app.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=$app
Exec=art-studio $app
Terminal=true
EOF
              chmod +x "$HOME/Desktop/$app.desktop"
          done ;;
esac
while kill -0 "$server" && [ "$(date +%s)" -lt "$SCOPE_EXPIRES_AT" ]; do
  idle=$(xprintidle)
  [ "$idle" -lt "$(( SCOPE_IDLE_MINUTES * 60000 ))" ] || break
  sleep 5
done
