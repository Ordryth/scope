"""HTTPS is terminated by the customer reverse proxy. Listen on loopback only."""

import argparse
import asyncio
import fcntl
import json
import logging
import os
from pathlib import Path
import re
from urllib.parse import urlsplit
import uuid

from aiohttp import ClientSession, ClientTimeout, web, WSMsgType
from agent import Agent
from providers import Provider

HERE = Path(__file__).resolve().parent


class API:
    def __init__(self, pairing, http):
        self.http = http
        self.root = pairing["apiOrigin"] + "/v1/desktop/gateways/" + str(uuid.UUID(pairing["connectionId"]))
        self.headers = {"Authorization": "Bearer " + pairing["token"]}

    async def post(self, path, body):
        async with self.http.post(
            self.root + path, json=body, headers=self.headers, allow_redirects=False
        ) as res:
            if res.status == 204:
                return None
            if res.status != 200:
                raise RuntimeError("SCOPE HTTP " + str(res.status))
            return await res.json()


async def build(args):
    pairing = json.loads(args.pairing.read_text(encoding="utf-8-sig"))
    config = json.loads(args.config.read_text(encoding="utf-8-sig"))
    for key in ("apiOrigin", "gatewayOrigin"):
        u = urlsplit(pairing[key])
        if (
            (
                u.scheme != "https"
                and not (u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost", "::1"))
            )
            or u.username
            or u.password
            or u.path
            or u.query
            or u.fragment
        ):
            raise ValueError("Configure a canonical HTTPS origin")
    args.state.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock = (args.state / "gateway.lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    provider = Provider(pairing, config, args.state)
    await provider.check(pairing["account"])
    app = web.Application(client_max_size=8192)

    async def lifecycle(_app):
        async with ClientSession(timeout=ClientTimeout(total=12)) as http:
            api = API(pairing, http)
            agent = Agent(provider, args.state, pairing["connectionId"], api)
            app["agent"] = agent

            async def run():
                while True:
                    await agent.poll()
                    await asyncio.sleep(4)

            task = asyncio.create_task(run())
            try:
                yield
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                # Detached SkyPilot tasks retain their own hard deadline and autodown.
                for op in agent.operations.values():
                    op.cancel()
                await asyncio.gather(*agent.operations.values(), return_exceptions=True)
                agent.db.close()
                lock.close()

    app.cleanup_ctx.append(lifecycle)

    async def viewer(req):
        return web.FileResponse(
            HERE / ("connect.html" if req.path == "/connect" else "viewer.js"),
            headers={
                "Cache-Control": "no-store",
                "Referrer-Policy": "same-origin",
                "Content-Security-Policy": "default-src 'self'; connect-src 'self' "
                + pairing["gatewayOrigin"].replace("https://", "wss://").replace("http://", "ws://")
                + "; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
                "form-action 'self'; object-src 'none'; base-uri 'none'; frame-ancestors "
                + pairing["apiOrigin"],
            },
        )

    async def authorize(req, ticket):
        agent = app["agent"]
        try:
            session = str(uuid.UUID(req.match_info["session"]))
        except ValueError:
            raise web.HTTPNotFound()
        if (
            req.headers.get("Origin") != pairing["gatewayOrigin"]
            or not agent.live(session)
            or not isinstance(ticket, str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", ticket)
        ):
            raise web.HTTPForbidden()
        try:
            await agent.api.post("/sessions/" + session + "/redeem", {"ticket": ticket})
        except Exception:
            raise web.HTTPForbidden(text="Open your session again for a fresh ticket.")
        return session

    async def archive(req):
        fields = await req.post()
        session = await authorize(req, fields.get("ticket"))
        proc = await asyncio.create_subprocess_exec(
            *provider.guest(session, "tar", "-czf", "-", "-C", "/home/desktop/Workspace", "."),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        res = web.StreamResponse(
            headers={
                "Content-Type": "application/gzip",
                "Content-Disposition": 'attachment; filename="scope-workspace-' + session + '.tar.gz"',
                "Cache-Control": "no-store",
            }
        )
        try:
            await res.prepare(req)
            while chunk := await proc.stdout.read(65536):
                if not app["agent"].live(session):
                    raise ConnectionError("Session closed")
                await res.write(chunk)
            if await proc.wait() != 0:
                raise ConnectionError("Workspace export interrupted")
            await res.write_eof()
            return res
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()

    async def socket(req):
        agent = app["agent"]
        protocols = [v.strip() for v in req.headers.get("Sec-WebSocket-Protocol", "").split(",")]
        ticket = next((v[6:] for v in protocols if re.fullmatch(r"scope\.[\w-]{43}", v)), None)
        if not ticket or "binary" not in protocols:
            raise web.HTTPForbidden()
        ws = web.WebSocketResponse(protocols=["binary"], compress=False, max_msg_size=4 * 1024**2)
        if not ws.can_prepare(req).ok:
            raise web.HTTPBadRequest()
        session = await authorize(req, ticket)
        await ws.prepare(req)
        proc = await asyncio.create_subprocess_exec(
            *provider.guest(session, "python3", "/opt/scope/bridge.py", interactive=True),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )

        async def from_guest():
            while chunk := await proc.stdout.read(65536):
                await ws.send_bytes(chunk)

        async def from_browser():
            async for msg in ws:
                if msg.type != WSMsgType.BINARY:
                    break
                proc.stdin.write(msg.data)
                await proc.stdin.drain()

        async def monitor():
            while agent.live(session):
                await asyncio.sleep(2)

        tasks = [asyncio.create_task(f()) for f in (from_guest, from_browser, monitor)]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if proc.returncode is None:
                proc.kill()
            await proc.wait()
            await ws.close()
        return ws

    app.router.add_get("/connect", viewer)
    app.router.add_get("/viewer.js", viewer)
    app.router.add_get("/display/{session}", socket)
    app.router.add_post("/archive/{session}", archive)
    # Only browser assets from the installed noVNC distribution are served.
    for name in ("core", "vendor"):
        app.router.add_static("/novnc/" + name, args.novnc / name)
    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("pairing", type=Path)
    parser.add_argument("config", type=Path)
    parser.add_argument("--state", type=Path, default=Path.home() / ".scope-desktop")
    parser.add_argument("--novnc", type=Path, default=Path("/usr/share/novnc"))
    parser.add_argument("--port", type=int, default=6080)
    args = parser.parse_args()
    os.umask(0o077)
    logging.basicConfig(level=logging.INFO)
    web.run_app(build(args), host="127.0.0.1", port=args.port, access_log=None)
