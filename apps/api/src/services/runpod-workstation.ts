// Runpod supplies PUBLIC_KEY from the customer's account when startSsh is enabled.
// Both browser services sit behind the provider's HTTPS proxy. VNC itself stays on loopback.
export const workstationImage = 'nvidia/cuda:12.4.1-devel-ubuntu22.04';
export const workstationScript = `set -eo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends ca-certificates openssh-server python3-venv \\
  xfce4 xfce4-terminal dbus-x11 xauth x11-utils fonts-dejavu-core \\
  tigervnc-standalone-server tigervnc-tools novnc websockify
install -d -m 700 /root/.ssh /root/.vnc /tmp/scope-runtime
install -d /run/sshd /workspace
if [ -n "$PUBLIC_KEY" ]; then
  printf '%s\\n' "$PUBLIC_KEY" >/root/.ssh/authorized_keys
  chmod 600 /root/.ssh/authorized_keys
fi
ssh-keygen -A
/usr/sbin/sshd -o PermitRootLogin=prohibit-password -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no
test -n "$SCOPE_VNC_PASSWORD"
printf '%s\\n' "$SCOPE_VNC_PASSWORD" | tigervncpasswd -f >/root/.vnc/passwd
chmod 600 /root/.vnc/passwd
export DISPLAY=:1 XDG_RUNTIME_DIR=/tmp/scope-runtime
Xtigervnc :1 -geometry 1600x900 -depth 24 -localhost yes -rfbport 5901 -nolisten tcp \\
  -SecurityTypes VncAuth -PasswordFile /root/.vnc/passwd &
for i in {1..30}; do
  xdpyinfo >/dev/null 2>&1 && break
  sleep 1
done
xdpyinfo >/dev/null
dbus-launch --exit-with-session startxfce4 &
websockify --web=/usr/share/novnc 6080 127.0.0.1:5901 &
python3 -m venv /opt/scope-notebook
/opt/scope-notebook/bin/pip install --disable-pip-version-check 'jupyterlab>=4,<5'
test -n "$JUPYTER_PASSWORD"
export JUPYTER_TOKEN="$JUPYTER_PASSWORD"
exec /opt/scope-notebook/bin/jupyter lab --allow-root --ip=0.0.0.0 --port=8888 --no-browser \\
  --ServerApp.allow_remote_access=True --ServerApp.root_dir=/workspace
`;
