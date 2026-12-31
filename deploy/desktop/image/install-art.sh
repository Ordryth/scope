#!/bin/bash
set -euo pipefail
# These two applications require different pinned dependencies and Python 3.10.
apt-get update
apt-get install -y --no-install-recommends git build-essential libgl1 libglib2.0-0t64
rm -rf /var/lib/apt/lists/*
pip install --no-cache-dir uv==0.9.18
export UV_PYTHON_INSTALL_DIR=/opt/managed-python UV_LINK_MODE=copy
uv python install 3.10
for app in automatic1111 fooocus; do
    uv venv --seed --python 3.10 "/opt/venv-$app"
    "/opt/venv-$app/bin/pip" install --no-cache-dir torch==2.1.2 torchvision==0.16.2 --index-url https://download.pytorch.org/whl/cu121
    "/opt/venv-$app/bin/pip" install --no-cache-dir 'setuptools<70' 'pip<24.1' wheel
done
checkout() {
    git init --quiet "$3"
    git -C "$3" remote add origin "$1"
    git -C "$3" fetch --depth 1 origin "$2"
    git -C "$3" checkout --quiet --detach FETCH_HEAD
}
checkout https://github.com/AUTOMATIC1111/stable-diffusion-webui.git 82a973c04367123ae98bd9abdf80d9eda9b910e2 /opt/automatic1111
checkout https://github.com/lllyasviel/Fooocus.git ae05379cc97bc4361ec8b4ec90193dab21be763f /opt/fooocus
cd /opt/automatic1111
STABLE_DIFFUSION_REPO=https://github.com/w-e-w/stablediffusion.git \
    /opt/venv-automatic1111/bin/python launch.py --skip-torch-cuda-test --exit
cd /opt/fooocus
/opt/venv-fooocus/bin/pip install --no-cache-dir -r requirements_versions.txt
chown -R desktop:desktop /opt/automatic1111 /opt/fooocus
uv cache clean
