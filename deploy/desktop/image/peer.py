"""Bridge one authorized WebRTC channel to the private desktop socket."""
import asyncio
import ipaddress
import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path


HOME = Path("/home/desktop")
SOCKET = HOME / ".scope/rfb.sock"


def exchange(payload):
    request = urllib.request.Request(os.environ["SCOPE_DESKTOP_SIGNAL"], json.dumps(payload).encode(),
        headers={"Authorization": "Bearer " + os.environ["SCOPE_DESKTOP_TOKEN"], "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def relayed(sdp):
    # The peer connects only to numeric public relay candidates. Ignore host/mDNS candidates.
    lines = []
    candidates = 0
    for line in sdp.splitlines():
        if line.startswith("m=") and not line.startswith("m=application "):
            raise ValueError("Expected a data channel")
        if line.startswith("a=candidate:"):
            fields = line.split()
            if len(fields) < 8 or fields[6:8] != ["typ", "relay"] or not ipaddress.ip_address(fields[4]).is_global:
                continue
            candidates += 1
        lines.append(line)
    if not candidates:
        raise ValueError("TURN supplied no public relay candidate")
    return "\r\n".join(lines) + "\r\n"


async def send(channel, data):
    while channel.readyState == "open" and channel.bufferedAmount > 256 * 1024:
        await asyncio.sleep(0.02)
    channel.send(data)


async def transfer(channel):
    if channel.label == "workspace":
        proc = await asyncio.create_subprocess_exec("tar", "-czf", "-", "-C", str(HOME / "Workspace"), ".",
                                                    stdout=asyncio.subprocess.PIPE)
        try:
            while block := await proc.stdout.read(16384):
                await send(channel, block)
            await send(channel, "done" if await proc.wait() == 0 else "failed")
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
        return
    reader, writer = await asyncio.open_unix_connection(SOCKET)
    @channel.on("message")
    def incoming(data):
        if isinstance(data, bytes) and len(data) <= 65536 and writer.transport.get_write_buffer_size() < 1048576:
            writer.write(data)
        else:
            channel.close()
    try:
        while block := await reader.read(16384):
            await send(channel, block)
    finally:
        writer.close()
        await writer.wait_closed()


async def serve():
    from aiortc import RTCConfiguration, RTCIceServer, RTCIceTransportPolicy, RTCPeerConnection, RTCSessionDescription
    peer, current, answer, tasks = None, None, None, set()
    channels = {}
    deadline = int(os.environ["SCOPE_EXPIRES_AT"])
    while not SOCKET.is_socket():
        if time.time() >= deadline: return
        await asyncio.sleep(1)
    last_contact = time.monotonic()
    try:
        while time.time() < deadline and SOCKET.is_socket():
            try:
                payload = {"seen": current} if current else {}
                if answer: payload["answer"] = answer
                response = await asyncio.to_thread(exchange, payload)
                if response["accepted"]: answer = None
                last_contact = time.monotonic()
                offer = response["offer"]
                if response["id"] != current:
                    if peer: await peer.close()
                    for task in tuple(tasks): task.cancel()
                    channels.clear()
                    current, answer = (offer["id"] if offer else None), None
                    if offer:
                        peer = RTCPeerConnection(RTCConfiguration(
                            iceServers=[RTCIceServer(**s) for s in response["iceServers"]],
                            iceTransportPolicy=RTCIceTransportPolicy.RELAY,
                        ))
                        @peer.on("datachannel")
                        def opened(channel):
                            if channel.label not in ("display", "workspace") or channel.label in channels:
                                channel.close()
                                return
                            task = asyncio.create_task(transfer(channel))
                            channels[channel.label] = task
                            tasks.add(task)
                            channel.on("close", task.cancel)
                            def finished(t):
                                tasks.discard(t)
                                if channels.get(channel.label) is t: channels.pop(channel.label)
                                if not t.cancelled() and t.exception(): channel.close()
                            task.add_done_callback(finished)
                        await peer.setRemoteDescription(RTCSessionDescription(sdp=relayed(offer["sdp"]), type="offer"))
                        await peer.setLocalDescription(await peer.createAnswer())
                        answer = {"id": current, "sdp": relayed(peer.localDescription.sdp)}
            except urllib.error.HTTPError as exc:
                if exc.code in (401, 403, 404): return
            except (OSError, TimeoutError, ValueError):
                pass
            if peer and time.monotonic() - last_contact > 30:
                await peer.close()
                peer, current, answer = None, None, None
            await asyncio.sleep(2)
    finally:
        if peer: await peer.close()
        for task in tuple(tasks): task.cancel()
        try: await asyncio.to_thread(exchange, {"finished": True})
        except OSError: pass


if __name__ == "__main__":
    asyncio.run(serve())
