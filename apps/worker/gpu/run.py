"""Trusted Batch launcher. Only this process receives the host socket and task role."""
import base64
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import urllib.request


def interrupt(signum, frame):
    raise RuntimeError("Worker interrupted or deployment timeout reached")


def gpu_kind(name, memory):
    name = name.lower()
    if 'a100' in name:
        return 'a100-80gb' if int(memory) > 60000 else 'a100-40gb'
    if 'v100' in name:
        return 'v100-32gb' if int(memory) > 22000 else 'v100-16gb'
    for size in ('4500', '6000'):
        if 'rtx' in name and 'pro' in name and size in name:
            return 'rtx-pro-' + size
    tokens = re.findall('[a-z]+[0-9]+[a-z]*', name)
    return next((model for model in ('gb300', 'gb200', 'b300', 'b200', 'l40s', 'l40', 'a10g', 'a10', 'h200', 'h100', 'l4', 't4', 'p4') if model in tokens), '')

def inventory():
    rows = subprocess.check_output([
        "nvidia-smi", "--query-gpu=uuid,name,memory.total", "--format=csv,noheader,nounits"
    ], text=True).strip().splitlines()
    devices = []
    for row in rows:
        uuid, name, memory = [part.strip() for part in row.split(",")]
        kind = gpu_kind(name, memory)
        if not kind:
            raise ValueError("Unsupported GPU: " + name)
        devices.append((uuid, kind))
    return devices


def pull(client, image, registry, aws):
    first, slash, remainder = image.partition("/")
    explicit_registry = bool(slash) and ("." in first or ":" in first or first == "localhost")
    host = first if explicit_registry else "docker.io"
    repository = remainder if explicit_registry else image
    component = r"[a-z0-9]+(?:(?:[.]|_{1,2}|-+)[a-z0-9]+)*"
    reference = rf"{component}(?:/{component})*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{{0,127}})?(?:@sha256:[a-f0-9]{{64}})?"
    if not re.fullmatch(reference, repository):
        raise ValueError("Invalid model image reference")

    auth = None
    if host != "docker.io":
        if host != registry:
            raise ValueError("Unsupported model registry")
        entry = aws.client("ecr").get_authorization_token()["authorizationData"][0]
        if entry["proxyEndpoint"] != "https://" + host:
            raise ValueError("Configured registry does not match the ECR authorization endpoint")
        username, password = base64.b64decode(entry["authorizationToken"]).decode().split(":", 1)
        auth = {"username": username, "password": password}
    return client.images.pull(host + "/" + repository, auth_config=auth)


def run():
    import boto3
    import docker
    from botocore.auth import SigV4Auth
    from botocore.awsrequest import AWSRequest
    from docker.types import DeviceRequest, LogConfig

    env = os.environ
    if "SCOPE_DESKTOP_IMAGE" in env:
        devices = inventory()
        if len(devices) != int(env["SCOPE_GPU_COUNT"]) or any(k != env["SCOPE_GPU_TYPE"] for _, k in devices):
            raise ValueError("Assigned desktop GPU differs from the selected pool")
        env["SCOPE_DESKTOP_ID"] = env["AWS_BATCH_JOB_ID"]
        image = env["SCOPE_DESKTOP_IMAGE"]
        if image.startswith(env["SCOPE_REGISTRY"] + "/"):
            client = docker.from_env()
            try: pull(client, image, env["SCOPE_REGISTRY"], boto3)
            finally: client.close()
        os.execv("/bin/bash", ["bash", "/opt/scope/desktop.sh"])
    job = env["SCOPE_JOB_ID"]
    attempt = env["AWS_BATCH_JOB_ATTEMPT"]
    batch_id = env["AWS_BATCH_JOB_ID"]
    spec = json.loads(env["SCOPE_DEPLOYMENT"])
    data = json.loads(env["SCOPE_JOB_INPUT"])
    devices = inventory()
    if len(devices) != int(env["SCOPE_GPU_COUNT"]) or any(k != env["SCOPE_GPU_TYPE"] for _, k in devices):
        raise RuntimeError("Assigned hardware does not match requested pool")
    signal.alarm(spec["timeoutSeconds"])
    client = docker.from_env(timeout=60)
    image = pull(client, spec["containerImage"], env["SCOPE_REGISTRY"], boto3)
    variables = dict(spec["envVars"] or {})
    for key, value in data.items():
        if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            variables["SCOPE_INPUT_" + key] = value if isinstance(value, str) else json.dumps(value)
    ids = [uuid for uuid, _ in devices]
    variables.update(SCOPE_JOB_ID="job_" + job, SCOPE_JOB_INPUT=env["SCOPE_JOB_INPUT"],
                     SCOPE_JOB_ATTEMPT=attempt, NVIDIA_VISIBLE_DEVICES=",".join(ids),
                     NVIDIA_DRIVER_CAPABILITIES="compute,utility")
    name = "scope-model-" + batch_id + "-" + attempt
    child = None
    checkpoint = json.loads(env.get('SCOPE_CHECKPOINT', 'null'))
    work = tempfile.TemporaryDirectory()
    settings = os.path.join(work.name, 'settings.json')
    marker = os.path.join(work.name, 'interrupted')
    watcher = None
    if checkpoint:
        with open(settings, 'w') as f: json.dump(checkpoint, f)
        variables.update(SCOPE_CHECKPOINT_DIR='/checkpoint', SCOPE_RESUME_FILE='/checkpoint/resume.tar.gz' if checkpoint.get('resume') else '')
    try:
        child = client.containers.create(
            image.id, command=spec.get('command'), name=name, environment=variables, volumes=["/output", "/checkpoint"] if checkpoint else ["/output"],
            network_mode="none", cap_drop=["ALL"], security_opt=["no-new-privileges"],
            device_requests=[DeviceRequest(driver="nvidia", device_ids=ids, capabilities=[["gpu"]])],
            mem_limit="6g", nano_cpus=3000000000, pids_limit=512,
            labels={"scope.batch.job": batch_id, "scope.batch.parent": env["HOSTNAME"]},
            log_config=LogConfig(type="json-file", config={"max-size": "2m", "max-file": "1"}))
        helper = [sys.executable, '/opt/scope/checkpoint.py']
        if checkpoint and checkpoint.get('resume'):
            subprocess.run(helper + ['restore', settings, name, marker], check=True)
        child.start()
        if checkpoint and checkpoint['spot']:
            watcher = subprocess.Popen(helper + ['watch', settings, name, marker])
        for chunk in child.logs(stream=True, follow=True):
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()
        status = child.wait(timeout=spec["timeoutSeconds"] + 5)["StatusCode"]
        if os.path.exists(marker):
            print('Spot interruption reported', flush=True)
            raise SystemExit(75)
        if status:
            raise RuntimeError("Model exited with code " + str(status))
        chunks, _ = child.get_archive("/output/.")
        checksum = hashlib.sha256()
        key = "/".join([env["SCOPE_ORG_ID"], job, batch_id, attempt + ".tar"])
        with tempfile.TemporaryFile() as archive:
            for chunk in chunks:
                checksum.update(chunk)
                archive.write(chunk)
                if archive.tell() > 4 * 1024**3:
                    raise ValueError("Output exceeds 4 GiB")
            archive.seek(0)
            boto3.client("s3").upload_fileobj(archive, env["SCOPE_OUTPUT_BUCKET"], key,
                ExtraArgs={"ContentType": "application/x-tar", "Metadata": {
                    "sha256": checksum.hexdigest(), "gpu": devices[0][1], "count": str(len(ids))}})
    finally:
        if watcher and watcher.poll() is None:
            watcher.kill()
            watcher.wait()
        if child:
            child.remove(force=True, v=True)
        work.cleanup()
        client.close()
    signal.alarm(0)
    if env.get("SCOPE_CALLBACK_ENDPOINT"):
        endpoint = env["SCOPE_CALLBACK_ENDPOINT"]
        body = json.dumps({"jobId": job, "token": env["SCOPE_CALLBACK_TOKEN"]}).encode()
        session = boto3.Session()
        signed = AWSRequest(method="POST", url=endpoint, data=body, headers={"Content-Type": "application/json"})
        SigV4Auth(session.get_credentials().get_frozen_credentials(), "execute-api", session.region_name).add_auth(signed)
        try:
            with urllib.request.urlopen(urllib.request.Request(endpoint, data=body, headers=dict(signed.headers)), timeout=5) as response:
                print("Completion callback", response.status)
        except Exception as error:
            print("Callback deferred to Batch polling:", type(error).__name__)
    elif env.get("SCOPE_CALLBACK_URL"):
        request = urllib.request.Request(env["SCOPE_CALLBACK_URL"], data=b"{}",
            headers={"Authorization": "Bearer " + env["SCOPE_CALLBACK_TOKEN"],
                     "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                print("Completion callback", response.status)
        except Exception as error:
            print("Callback deferred to Batch polling:", type(error).__name__)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGALRM, interrupt)
    try:
        run()
    except Exception as error:
        print(str(error), file=sys.stderr, flush=True)
        sys.exit(1)
