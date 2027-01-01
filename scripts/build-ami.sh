#!/usr/bin/env bash
set -euo pipefail

# Run on an Ubuntu EC2 build instance with the NVIDIA driver already installed.
root=$(cd "$(dirname "$0")/.." && pwd)
template="$root/apps/frontend/public/cloudformation/scope-connect.yaml"
bootstrap=$(mktemp)
trap 'rm -f "$bootstrap"' EXIT

nvidia-smi -L
awk '
  { sub(/\r$/, "") }
  /^          Fn::Base64: \|$/ { copying = 1; next }
  copying && /^            / { print substr($0, 13); next }
  copying { exit }
' "$template" >"$bootstrap"
test -s "$bootstrap"
sudo bash "$bootstrap"
printf '%s\n' 'Workstation bootstrap complete. Create an AMI from this EC2 build instance.'
