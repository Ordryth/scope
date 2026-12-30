"""Trusted checkpoint transport. The model atomically publishes /checkpoint/latest.tar.gz."""
import base64
import io
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request

LIMIT = 256 * 1024**2
METADATA = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def metadata(path, headers=None, method="GET"):
    req = urllib.request.Request(path, headers=headers or {}, method=method)
    with METADATA.open(req, timeout=0.8) as response:
        return response.read(65536).decode()


def reclaimed(provider):
    try:
        if provider == "aws":
            if os.path.isdir("/run/scope-notices"):
                return os.path.exists("/run/scope-notices/interrupted")
            root = "http://169.254.169.254/latest/"
            token = metadata(root + "api/token", {"X-aws-ec2-metadata-token-ttl-seconds": "60"}, "PUT")
            return bool(metadata(root + "meta-data/spot/instance-action", {"X-aws-ec2-metadata-token": token}))
        if provider == "gcp":
            return metadata("http://metadata.google.internal/computeMetadata/v1/instance/preempted",
                            {"Metadata-Flavor": "Google"}).strip().upper() == "TRUE"
        if provider == "azure":
            events = json.loads(metadata("http://169.254.169.254/metadata/scheduledevents?api-version=2020-07-01",
                                         {"Metadata": "true"}))
            vm = metadata("http://169.254.169.254/metadata/instance/compute/name?api-version=2021-02-01&format=text",
                          {"Metadata": "true"})
            return any(e.get("EventType") == "Preempt" and vm in e.get("Resources", []) for e in events["Events"])
    except (OSError, ValueError, KeyError):
        pass
    return False


def upload(cfg, key, file, length):
    store = cfg["store"]
    if store["provider"] == "s3":
        import boto3
        boto3.client("s3", region_name=store["region"]).put_object(Bucket=store["bucket"], Key=key, Body=file,
                                                                   ContentLength=length)
        return
    if store["provider"] == "gcs":
        token = json.loads(metadata("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
                                    {"Metadata-Flavor": "Google"}))["access_token"]
        url = "https://storage.googleapis.com/upload/storage/v1/b/" + store["bucket"] + "/o?" + urllib.parse.urlencode(
            {"uploadType": "media", "name": key, "ifGenerationMatch": "0"})
        headers = {}
        method = "POST"
    else:
        token = json.loads(metadata("http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fstorage.azure.com%2F",
                                    {"Metadata": "true"}))["access_token"]
        url = "https://" + store["account"] + ".blob.core.windows.net/" + store["bucket"] + "/" + key
        headers = {"x-ms-blob-type": "BlockBlob", "x-ms-version": "2021-12-02", "If-None-Match": "*"}
        method = "PUT"
    headers.update({"Authorization": "Bearer " + token, "Content-Length": str(length), "Content-Type": "application/gzip"})
    with urllib.request.urlopen(urllib.request.Request(url, data=file, headers=headers, method=method), timeout=4):
        pass


def docker_tar(container, file):
    if shutil.which("docker"):
        return subprocess.run(["docker", "cp", container + ":/checkpoint/latest.tar.gz", "-"], stdout=file,
                              stderr=subprocess.DEVNULL).returncode == 0
    import docker
    client = docker.from_env(timeout=3)
    try:
        chunks, _ = client.containers.get(container).get_archive("/checkpoint/latest.tar.gz")
        for chunk in chunks:
            file.write(chunk)
            if file.tell() > LIMIT + 65536:
                raise ValueError("Checkpoint too large")
        return True
    except docker.errors.NotFound:
        return False
    finally:
        client.close()


def snapshot(cfg, container):
    with tempfile.TemporaryFile() as raw, tempfile.TemporaryFile() as data:
        if container:
            if not docker_tar(container, raw):
                return
            raw.seek(0)
            with tarfile.open(fileobj=raw, mode="r|") as archive:
                item = archive.next()
                if not item or not item.isfile() or item.size > LIMIT:
                    raise ValueError("Invalid checkpoint file")
                shutil.copyfileobj(archive.extractfile(item), data)
        else:
            try:
                fd = os.open("/checkpoint/latest.tar.gz", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            except FileNotFoundError:
                return
            with os.fdopen(fd, "rb") as src:
                info = os.fstat(src.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > LIMIT:
                    raise ValueError("Invalid checkpoint file")
                shutil.copyfileobj(src, data)
        length = data.tell()
        data.seek(0)
        with tarfile.open(fileobj=data, mode="r|gz") as archive:
            manifest = archive.next()
            if not manifest or manifest.name != "progress.json" or not manifest.isfile() or manifest.size > 4096:
                raise ValueError("Expected progress.json as first checkpoint entry")
            progress = json.load(archive.extractfile(manifest))["progress"]
            if not isinstance(progress, (float, int)) or not 0 <= progress <= 100:
                raise ValueError("Invalid progress")
        data.seek(0)
        key = cfg["prefix"] + "checkpoint-" + str(time.time_ns() // 1000000) + ".tar.gz"
        upload(cfg, key, data, length)
        print("Checkpoint saved", key.rsplit("/", 1)[-1], progress, flush=True)


def restore(cfg, container):
    if not cfg.get("resume"):
        return
    with tempfile.TemporaryDirectory() as folder:
        path = os.path.join(folder, "resume.tar.gz")
        if cfg.get("resumeKey"):
            import boto3
            store = cfg["store"]
            src = boto3.client("s3", region_name=store["region"]).get_object(
                Bucket=store["bucket"], Key=cfg["resumeKey"])["Body"]
        else:
            src = urllib.request.urlopen(cfg["resume"], timeout=30)
        with src, open(path, "wb") as dst:
            while chunk := src.read(1024**2):
                dst.write(chunk)
                if dst.tell() > LIMIT:
                    raise ValueError("Checkpoint exceeds size limit")
        if not container:
            shutil.copyfile(path, "/checkpoint/resume.tar.gz")
        elif shutil.which("docker"):
            subprocess.run(["docker", "cp", path, container + ":/checkpoint/resume.tar.gz"], check=True)
        else:
            import docker
            with tempfile.TemporaryFile() as stream:
                with tarfile.open(fileobj=stream, mode="w") as tar:
                    tar.add(path, arcname="resume.tar.gz")
                stream.seek(0)
                docker.from_env().containers.get(container).put_archive("/checkpoint", stream)
    print("Resumed from checkpoint after spot interruption", flush=True)


def control(container, action):
    if not container:
        return
    if shutil.which("docker"):
        subprocess.run(["docker", action, container], timeout=3, check=False, stdout=subprocess.DEVNULL)
    else:
        import docker
        getattr(docker.from_env(timeout=3).containers.get(container), action)()


def watch(cfg, container, marker):
    terminating = False
    def notice(*_):
        nonlocal terminating
        terminating = True
    signal.signal(signal.SIGTERM, notice)
    next_at = time.monotonic() + cfg["interval"]
    while True:
        warning = reclaimed(cfg["provider"]) or terminating
        if warning and container:
            try:
                control(container, "pause")
            except Exception:
                pass
        if warning or time.monotonic() >= next_at:
            try:
                subprocess.run([sys.executable, __file__, "save", sys.argv[2], container, marker],
                               timeout=4.8, check=True, start_new_session=True)
            except (subprocess.SubprocessError, OSError):
                print("Checkpoint missed its five-second budget or upload failed", flush=True)
            next_at = time.monotonic() + cfg["interval"]
        if warning:
            with open(marker, "w") as file:
                file.write("interrupted")
            if container:
                try:
                    control(container, "unpause")
                finally:
                    control(container, "kill")
            break
        time.sleep(1)


if __name__ == "__main__":
    command, config, container, marker = sys.argv[1:]
    with open(config) as src:
        cfg = json.load(src)
    if command == "watch":
        watch(cfg, container, marker)
    elif command == "restore":
        restore(cfg, container)
    else:
        snapshot(cfg, container)
