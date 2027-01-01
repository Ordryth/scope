#!/bin/bash
set -euo pipefail
# The desktop is isolated. Only its unprivileged signaling companion has egress.
name="scope-desktop-${SCOPE_DESKTOP_ID:?}"
peer="$name-peer"
cleanup() {
  result=$?
  docker rm -fv "$peer" "$name" >/dev/null 2>&1 || true
  SCOPE_DESKTOP_EXIT="$result" python3 - <<'PY' || true
import json, os, urllib.request
body = {"finished": True}
if os.environ["SCOPE_DESKTOP_EXIT"] != "0":
    body["error"] = "The desktop worker exited unsuccessfully."
req = urllib.request.Request(os.environ["SCOPE_DESKTOP_SIGNAL"], data=json.dumps(body).encode(),
    headers={"Authorization": "Bearer " + os.environ["SCOPE_DESKTOP_TOKEN"], "Content-Type":"application/json"})
with urllib.request.urlopen(req, timeout=5): pass
PY
}
trap cleanup EXIT
trap 'exit 143' TERM INT
[ "$(date +%s)" -lt "$SCOPE_EXPIRES_AT" ]
ids=$(nvidia-smi --query-gpu=uuid --format=csv,noheader | paste -sd, -)
test "$(tr ',' '\n' <<< "$ids" | wc -l)" -eq "$SCOPE_GPU_COUNT"
docker image inspect "$SCOPE_DESKTOP_IMAGE" >/dev/null 2>&1 || docker pull "$SCOPE_DESKTOP_IMAGE"
common=(--user 10001:10001 --cap-drop ALL --security-opt no-new-privileges --pids-limit 1024)
if [ -n "${AWS_BATCH_JOB_ID:-}" ]; then common+=(--label "scope.batch.parent=$HOSTNAME"); fi
docker create "${common[@]}" --name "$name" --network none --gpus "\"device=$ids\"" --shm-size 512m \
  -v /home/desktop/.scope -v /home/desktop/Workspace -e SCOPE_EXPIRES_AT -e SCOPE_IDLE_MINUTES "$SCOPE_DESKTOP_IMAGE" >/dev/null
docker start "$name" >/dev/null
docker run -d "${common[@]}" --name "$peer" --volumes-from "$name:ro" \
  -e SCOPE_DESKTOP_SIGNAL -e SCOPE_DESKTOP_TOKEN -e SCOPE_EXPIRES_AT \
  --entrypoint /opt/desktop-peer/bin/python "$SCOPE_DESKTOP_IMAGE" /opt/scope/peer.py >/dev/null
while [ "$(date +%s)" -lt "$SCOPE_EXPIRES_AT" ]; do
  if [ "$(docker inspect -f '{{.State.Running}}' "$name")" != true ]; then
    exit "$(docker inspect -f '{{.State.ExitCode}}' "$name")"
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$peer")" != true ]; then
    exit "$(docker inspect -f '{{.State.ExitCode}}' "$peer")"
  fi
  sleep 2
done
