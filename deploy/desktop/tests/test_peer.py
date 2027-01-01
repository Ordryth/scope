import io
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "image"))
import peer


class DesktopPeerTests(unittest.IsolatedAsyncioTestCase):
    def test_requires_public_relay_candidate(self):
        public = "a=candidate:2 1 udp 42 8.8.8.8 4567 typ relay"
        host = "a=candidate:1 1 udp 43 192.168.0.1 4567 typ host"
        self.assertEqual(peer.relayed(host + "\r\n" + public), public + "\r\n")
        with self.assertRaises(ValueError):
            peer.relayed(host.replace("typ host", "typ relay"))

    async def test_export_workspace_archive(self):
        class Channel:
            label, readyState, bufferedAmount = "workspace", "open", 0
            def __init__(self):
                self.messages = []
            def send(self, chunk):
                self.messages.append(chunk)

        with tempfile.TemporaryDirectory() as directory, patch.object(peer, "HOME", Path(directory)):
            workspace = Path(directory) / "Workspace"
            workspace.mkdir()
            (workspace / "result.txt").write_text("render finished", encoding="utf8")
            channel = Channel()
            await peer.transfer(channel)
            self.assertEqual(channel.messages.pop(), "done")
            with tarfile.open(fileobj=io.BytesIO(b"".join(channel.messages)), mode="r:gz") as archive:
                self.assertEqual(archive.extractfile("./result.txt").read(), b"render finished")
