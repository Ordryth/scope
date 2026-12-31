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
    && useradd --create-home --uid 10001 --shell /bin/bash desktop
COPY LICENSE NOTICE /usr/share/doc/scope-desktop/
COPY --chmod=755 deploy/desktop/image/session.sh deploy/desktop/image/bridge.py /opt/scope/
USER 10001:10001
WORKDIR /home/desktop
ENTRYPOINT ["/opt/scope/session.sh"]
