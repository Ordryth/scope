import asyncio
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "gateway"))
from agent import Agent
from providers import Provider


class GatewayTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.connection = str(uuid.uuid4())
        self.api = AsyncMock()
        self.provider = AsyncMock()
        self.agent = Agent(self.provider, self.directory, self.connection, self.api)
        self.addCleanup(lambda: self.agent.db.close())
        self.session = {
            "id": str(uuid.uuid4()),
            "expiry": time.time() + 900,
            "idleMinutes": 1,
            "accepted": time.time(),
            "instanceType": "machine",
            "gpuType": "A100",
            "hourlyUsd": "1",
            "cards": 1,
            "templateId": "base",
        }
        self.agent.sessions[self.session["id"]] = self.session
        self.agent.persist(self.session, "new")

    async def test_cleanup_retries_without_marking_normal_stop_failed(self):
        s = self.session
        await self.agent.step(s, "pending")
        await asyncio.sleep(0)
        self.provider.probe.return_value = 10
        await self.agent.step(s, "provisioning")
        self.assertEqual(s["phase"], "running")
        self.provider.probe.return_value = 60001
        await self.agent.step(s, "running")
        self.assertEqual(s["phase"], "stopping")
        self.provider.down.side_effect = [RuntimeError("provider unavailable"), None]
        await self.agent.step(s, "running")
        await asyncio.sleep(0)
        await self.agent.step(s, "stopping")
        self.assertGreater(s["retryAt"], time.time())
        await self.agent.step(s, "stopping")
        self.assertEqual(self.provider.down.await_count, 1)
        s["retryAt"] = 0
        await self.agent.step(s, None)
        await asyncio.sleep(0)
        await self.agent.step(s, None)
        self.assertEqual(s["phase"], "released")
        await self.agent.step(s, "stopping")
        self.assertNotIn(s["id"], self.agent.sessions)
        self.assertEqual(self.api.post.await_args.args[1]["status"], "stopped")

    async def test_restart_during_launch_cleans_up_without_launching_again(self):
        s = self.session
        self.agent.persist(s, "launching")
        self.agent.db.close()
        self.agent = Agent(self.provider, self.directory, self.connection, self.api)
        restored = self.agent.sessions[s["id"]]
        await self.agent.step(restored, "provisioning")
        await asyncio.sleep(0)
        await self.agent.step(restored, "stopping")
        self.provider.launch.assert_not_called()
        self.provider.down.assert_awaited_once_with(s["id"])
        self.assertEqual(self.api.post.await_args.args[1]["status"], "failed")

    async def test_exact_region_size_image_and_private_guest_for_all_providers(self):
        s = self.session
        image = "registry.example/scope@sha256:" + "a" * 64
        pool = {
            **s,
            "vramGb": 40,
            "diskGb": 100,
            "hourlyUsd": 1,
            "images": {"base": image},
            "nodeSelector": {"topology.kubernetes.io/region": "region1", "example.org/gpu": "a100"},
        }
        config = {"pools": [pool], "context": "private", "namespace": "scope-desktops"}
        for cloud in ("aws", "azure", "lambda", "gcp", "coreweave"):
            with self.subTest(cloud=cloud), patch("providers.command", new_callable=AsyncMock) as command:
                p = Provider({"provider": cloud, "region": "region1"}, config, self.directory)
                await p.launch(s, 1234, 60)
                args = command.await_args.args
                if p.k8s:
                    pod = json.loads(command.await_args.kwargs["stdin"])["spec"]
                    self.assertFalse(pod["automountServiceAccountToken"])
                    self.assertEqual(pod["containers"][0]["image"], image)
                    self.assertEqual(pod["activeDeadlineSeconds"], 60)
                else:
                    task = json.loads(Path(args[-1]).read_text())
                    self.assertEqual(task["resources"]["cloud"], cloud)
                    self.assertEqual(task["resources"]["region"], "region1")
                    self.assertEqual(task["resources"]["instance_type"], "machine")
                    self.assertIn("--network none", task["run"])
                    self.assertIn(image, task["run"])
                await p.down(s["id"])
                self.assertIn(p.name(s["id"]), command.await_args.args)
