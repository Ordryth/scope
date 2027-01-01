FROM nvidia/cuda:12.8.1-runtime-ubuntu24.04 AS base
ENV DEBIAN_FRONTEND=noninteractive DISPLAY=:1 HOME=/home/desktop
ENV NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics,video
RUN apt-get update && apt-get install -y --no-install-recommends xfce4 xfce4-terminal mousepad thunar dbus-x11 tigervnc-standalone-server xprintidle xauth x11-utils x11-xkb-utils python3 python3-venv ca-certificates fonts-dejavu-core wget gpg \
    && install -d /etc/apt/keyrings \
    && wget -qO /tmp/ms.asc https://packages.microsoft.com/keys/microsoft.asc \
    && gpg --dearmor --output /etc/apt/keyrings/microsoft.gpg /tmp/ms.asc \
    && wget -qO /tmp/google.asc https://dl.google.com/linux/linux_signing_key.pub \
    && gpg --dearmor --output /etc/apt/keyrings/google.gpg /tmp/google.asc \
    && echo 'deb [arch=amd64 signed-by=/etc/apt/keyrings/microsoft.gpg] https://packages.microsoft.com/repos/code stable main' > /etc/apt/sources.list.d/code.list \
    && echo 'deb [arch=amd64 signed-by=/etc/apt/keyrings/google.gpg] https://dl.google.com/linux/chrome/deb stable main' > /etc/apt/sources.list.d/google-chrome.list \
    && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable code \
    && rm -rf /var/lib/apt/lists/* /tmp/ms.asc /tmp/google.asc \
    && useradd --create-home --uid 10001 --shell /bin/bash desktop \
    && python3 -m venv /opt/desktop-peer \
    && /opt/desktop-peer/bin/pip install --no-cache-dir --only-binary=:all: aiortc==1.18.1 \
    && install -d -o desktop -g desktop /home/desktop/.scope /home/desktop/Workspace
COPY LICENSE NOTICE /usr/share/doc/scope-desktop/
COPY --chmod=755 deploy/desktop/image/session.sh deploy/desktop/image/peer.py /opt/scope/
USER 10001:10001
WORKDIR /home/desktop
ENTRYPOINT ["/opt/scope/session.sh"]

FROM base AS three-d
USER root
RUN apt-get update && apt-get install -y --no-install-recommends blender && rm -rf /var/lib/apt/lists/*
USER 10001:10001

FROM base AS video
USER root
RUN apt-get update && apt-get install -y --no-install-recommends kdenlive ffmpeg vlc && rm -rf /var/lib/apt/lists/*
USER 10001:10001

FROM base AS python-tools
USER root
# Ubuntu's Firefox package is a snap. Install a conventional desktop browser.
RUN apt-get update && apt-get install -y --no-install-recommends wget bzip2 libgtk-3-0t64 libasound2t64 libx11-xcb1 libdbus-glib-1-2 xz-utils \
    && wget -qO /tmp/firefox.tar.xz 'https://download.mozilla.org/?product=firefox-esr-latest-ssl&os=linux64&lang=en-US' \
    && tar -xJf /tmp/firefox.tar.xz -C /opt && ln -s /opt/firefox/firefox /usr/local/bin/firefox && rm /tmp/firefox.tar.xz \
    && rm -rf /var/lib/apt/lists/* && python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:${PATH}"
RUN pip install --no-cache-dir torch torchvision torchaudio --index-url https://download.pytorch.org/whl/cu128

FROM python-tools AS ml
RUN pip install --no-cache-dir jupyterlab tensorboard
ENV SCOPE_TEMPLATE=ml
USER 10001:10001

FROM python-tools AS ai-art
ARG COMFYUI_COMMIT=507b58302b1a4c466d64be50aca5173c88c30da6
RUN test -n "$COMFYUI_COMMIT" && echo "$COMFYUI_COMMIT" | grep -Eq '^[0-9a-f]{40}$' \
    && wget -qO /tmp/comfy.tar.gz "https://github.com/Comfy-Org/ComfyUI/archive/${COMFYUI_COMMIT}.tar.gz" \
    && mkdir -p /opt/comfy && tar -xf /tmp/comfy.tar.gz -C /opt/comfy --strip-components=1 && rm /tmp/comfy.tar.gz \
    && pip install --no-cache-dir -r /opt/comfy/requirements.txt && chown -R desktop:desktop /opt/comfy
COPY --chmod=755 deploy/desktop/image/install-art.sh deploy/desktop/image/art-studio /opt/scope/
RUN /opt/scope/install-art.sh && ln -s /opt/scope/art-studio /usr/local/bin/art-studio
ENV SCOPE_TEMPLATE=ai-art
USER 10001:10001
