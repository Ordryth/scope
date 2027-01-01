FROM nvidia/cuda:12.6.3-base-ubuntu22.04
COPY LICENSE NOTICE /usr/share/doc/scope/
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates python3-boto3 python3-docker docker.io && rm -rf /var/lib/apt/lists/*
COPY run.py checkpoint.py desktop.sh /opt/scope/
ENTRYPOINT ["python3", "-u", "/opt/scope/run.py"]
