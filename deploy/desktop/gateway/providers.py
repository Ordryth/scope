"""Provider operations run only on the paired customer gateway."""

import asyncio
import json
from pathlib import Path
import re
import shlex
import uuid

SKY_CLOUDS = {"aws": "aws", "lambda": "lambda", "gcp": "gcp", "azure": "azure"}
IMAGE = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9./:_-]*@sha256:[a-f0-9]{64}")


async def command(*args, timeout=60, stdin=None):
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        out, _ = await asyncio.wait_for(proc.communicate(stdin), timeout)
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    if proc.returncode:
        raise RuntimeError(f"{Path(args[0]).name} exited with status {proc.returncode}")
    return out.decode().strip()


class Provider:
    def __init__(self, pairing, config, directory):
        self.provider = pairing["provider"]
        self.region = pairing["region"]
        self.config = config
        self.directory = directory
        if self.provider not in {*SKY_CLOUDS, "coreweave"}:
            raise ValueError("This connection does not support desktops")
        self.k8s = self.provider == "coreweave"
        if self.k8s:
            self.kubectl = ["kubectl", "--context", config["context"], "--namespace", config["namespace"]]
        for pool in config["pools"]:
            for image in pool["images"].values():
                if not IMAGE.fullmatch(image):
                    raise ValueError("Pin each desktop image by digest")
            if self.k8s:
                labels = pool.get("nodeSelector", {})
                if labels.get("topology.kubernetes.io/region") != self.region or len(labels) < 2:
                    raise ValueError(
                        "Select the paired region and a GPU node class for each CoreWeave pool"
                    )

    async def check(self, account):
        if self.k8s:
            for verb, resource in (
                ("create", "pods"),
                ("get", "pods"),
                ("delete", "pods"),
                ("create", "pods/exec"),
            ):
                await command(*self.kubectl, "auth", "can-i", verb, resource)
            return
        if self.provider == "aws":
            identity = await command(
                "aws", "sts", "get-caller-identity", "--query", "Account", "--output", "text"
            )
            if identity != account:
                raise ValueError("AWS account does not match the paired SCOPE connection")
        result = json.loads(await command("sky", "check", self.provider, "-o", "json", timeout=300))
        if not any(
            name.lower() == self.provider and "compute" in capabilities
            for clouds in result.values()
            for name, capabilities in clouds.items()
        ):
            raise ValueError(
                f"SkyPilot cannot launch compute on {self.provider}; check the gateway credentials"
            )

    @property
    def offers(self):
        return [
            {
                **{k: p[k] for k in ("gpuType", "cards", "instanceType", "hourlyUsd", "vramGb", "diskGb")},
                "templates": list(p["images"]),
            }
            for p in self.config["pools"]
        ]

    @staticmethod
    def name(session):
        return "sd-" + uuid.UUID(session).hex

    def pool(self, s):
        for p in self.config["pools"]:
            if (
                p["instanceType"] == s["instanceType"]
                and p["gpuType"] == s["gpuType"]
                and p["cards"] == s["cards"]
                and p["hourlyUsd"] <= float(s["hourlyUsd"])
                and s["templateId"] in p["images"]
            ):
                return p
        raise ValueError("Offer changed; request a new desktop")

    async def launch(self, s, expiry, remaining):
        p = self.pool(s)
        name = self.name(s["id"])
        image = p["images"][s["templateId"]]
        env = {"SCOPE_EXPIRES_AT": str(expiry), "SCOPE_IDLE_MINUTES": str(s["idleMinutes"])}
        if self.k8s:
            pod = {
                "apiVersion": "v1",
                "kind": "Pod",
                "metadata": {"name": name, "labels": {"app": "scope-desktop"}},
                "spec": {
                    "restartPolicy": "Never",
                    "activeDeadlineSeconds": remaining,
                    "automountServiceAccountToken": False,
                    "nodeSelector": p["nodeSelector"],
                    "securityContext": {
                        "runAsNonRoot": True,
                        "runAsUser": 10001,
                        "seccompProfile": {"type": "RuntimeDefault"},
                    },
                    "containers": [
                        {
                            "name": "desktop",
                            "image": image,
                            "securityContext": {
                                "allowPrivilegeEscalation": False,
                                "capabilities": {"drop": ["ALL"]},
                            },
                            "env": [{"name": k, "value": v} for k, v in env.items()],
                            "resources": {
                                "limits": {
                                    "nvidia.com/gpu": p["cards"],
                                    "ephemeral-storage": str(p["diskGb"]) + "Gi",
                                },
                                "requests": {"ephemeral-storage": str(p["diskGb"]) + "Gi"},
                            },
                        }
                    ],
                },
            }
            await command(*self.kubectl, "create", "-f", "-", stdin=json.dumps(pod).encode())
            return
        # The guest receives no SSH key, cloud credentials, host mounts or host network.
        docker = [
            "docker",
            "run",
            "--rm",
            "--name",
            "scope-desktop",
            "--network",
            "none",
            "--gpus",
            "all",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--pids-limit",
            "1024",
            "--shm-size",
            "512m",
            "--user",
            "10001:10001",
        ]
        for key, value in env.items():
            docker.extend(["--env", key + "=" + value])
        docker.append(image)
        resources = {
            "cloud": SKY_CLOUDS[self.provider],
            "region": self.region,
            "instance_type": p["instanceType"],
            "accelerators": {p["gpuType"]: p["cards"]},
            "use_spot": False,
        }
        if self.provider != "lambda":  # Lambda instance types supply a fixed local disk.
            resources["disk_size"] = p["diskGb"]
            if p.get("vmImage"):
                resources["image_id"] = p["vmImage"]
        task = {"name": "scope-desktop", "resources": resources, "run": shlex.join(docker)}
        path = self.directory / (name + ".yaml")
        path.write_text(json.dumps(task), encoding="utf-8")
        await command(
            "sky", "launch", "-y", "-d", "--down", "-c", name, str(path), timeout=max(60, remaining)
        )

    def guest(self, session, *args, interactive=False):
        name = self.name(session)
        if self.k8s:
            return [
                *self.kubectl,
                "exec",
                *(["-i"] if interactive else []),
                name,
                "-c",
                "desktop",
                "--",
                *args,
            ]
        return [
            "ssh",
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=8",
            name,
            shlex.join(["docker", "exec", *(["-i"] if interactive else []), "scope-desktop", *args]),
        ]

    async def probe(self, session):
        return int(await command(*self.guest(session, "xprintidle"), timeout=15))

    async def down(self, session):
        name = self.name(session)
        if self.k8s:
            await command(
                *self.kubectl,
                "delete",
                "pod",
                name,
                "--ignore-not-found",
                "--wait=true",
                "--timeout=180s",
                timeout=200,
            )
        else:
            await command("sky", "down", "-y", name, timeout=1200)
