"""Durable customer-side reconciliation. One state directory belongs to one connection."""

import asyncio
from datetime import datetime
import json
import logging
import sqlite3
import time
import uuid

log = logging.getLogger("scope.desktop")


class Agent:
    def __init__(self, provider, directory, connection, api):
        self.provider, self.api = provider, api
        self.db = sqlite3.connect(directory / "gateway.sqlite3")
        self.db.execute(
            "create table if not exists identity (connection text primary key, instance text not null)"
        )
        self.db.execute("create table if not exists sessions (id text primary key, record text not null)")
        self.db.execute("insert or ignore into identity values (?,?)", (connection, str(uuid.uuid4())))
        ident = self.db.execute("select connection, instance from identity").fetchall()
        if len(ident) != 1 or ident[0][0] != connection:
            raise ValueError("Use a separate state directory for each paired connection")
        self.instance = ident[0][1]
        self.db.commit()
        self.operations = {}
        self.sessions = {
            key: json.loads(data) for key, data in self.db.execute("select id, record from sessions")
        }
        self.last_poll = 0
        for s in self.sessions.values():
            if s["phase"] == "launching":
                self.stopping(s, "Gateway restarted during provisioning")

    def persist(self, s, phase):
        s["phase"] = phase
        self.db.execute("insert or replace into sessions values (?,?)", (s["id"], json.dumps(s)))
        self.db.commit()

    def stopping(self, s, reason=None):
        if reason and not s.get("error"):
            s["error"] = reason
        self.persist(s, "stopping")

    def live(self, session):
        s = self.sessions.get(session)
        return bool(
            s
            and s["phase"] == "running"
            and s["expiry"] > time.time()
            and time.monotonic() - self.last_poll < 60
        )

    async def report(self, s, status, **fields):
        await self.api.post("/sessions/" + s["id"] + "/state", {"status": status, **fields})

    async def step(self, s, remote):
        key = s["id"]
        now = time.time()
        if s["phase"] != "released" and (s["expiry"] <= now or remote == "stopping" or remote == "gone"):
            self.stopping(s)
        op = self.operations.get(key)
        if op:
            if not op.done():
                return
            del self.operations[key]
            try:
                op.result()
            except (OSError, RuntimeError, ValueError, TimeoutError) as error:
                if s.get("removing"):
                    delay = min(120, 5 * 2 ** min(s.get("downFailures", 0), 5))
                    s["downFailures"] = s.get("downFailures", 0) + 1
                    s["retryAt"] = now + delay
                    self.persist(s, "stopping")
                    log.warning("Teardown of %s failed (%s); retrying in %ss", key, error, delay)
                else:
                    log.warning("Launch of %s failed: %s", key, error)
                    self.stopping(
                        s, "Provider could not launch the desktop. Check capacity and gateway logs."
                    )
                return
            if s.pop("removing", False):
                self.persist(s, "released")
            elif s["phase"] != "stopping":
                self.persist(s, "starting")
        if s["phase"] == "released":
            if remote is None:  # control plane unavailable
                return
            if remote != "gone":
                if remote != "stopping":
                    await self.report(s, "stopping")
                await self.report(
                    s,
                    "failed" if s.get("error") else "stopped",
                    **({"error": s["error"]} if s.get("error") else {}),
                )
            self.db.execute("delete from sessions where id=?", (key,))
            self.db.commit()
            del self.sessions[key]
        elif s["phase"] == "stopping":
            # Cleanup also runs while the control plane is offline.
            if now < s.get("retryAt", 0):
                return
            s["removing"] = True
            self.persist(s, "stopping")
            self.operations[key] = asyncio.create_task(self.provider.down(key))
            if remote not in (None, "stopping", "gone"):
                await self.report(s, "stopping")
        elif s["phase"] == "new" and remote in ("pending", "provisioning"):
            await self.report(s, "provisioning")
            self.persist(s, "launching")
            self.operations[key] = asyncio.create_task(
                self.provider.launch(s, s["expiry"], max(1, int(s["expiry"] - now)))
            )
        elif s["phase"] in ("starting", "running"):
            if remote == "provisioning":
                await self.report(s, "starting")
            try:
                idle_ms = await self.provider.probe(key)
            except (OSError, RuntimeError, TimeoutError, ValueError):
                if now - s.get("lastProbe", s["accepted"]) > (120 if s["phase"] == "running" else 1800):
                    self.stopping(s, "The GPU desktop did not pass its display health check.")
                return
            if idle_ms >= s["idleMinutes"] * 60000:
                self.stopping(s)
                return
            s["lastProbe"] = now
            if remote is not None:
                await self.report(s, "running", activity=idle_ms < 10000)
            self.persist(s, "running")

    async def poll(self):
        try:
            data = await self.api.post("/poll", {"instance": self.instance, "offers": self.provider.offers})
            self.last_poll = time.monotonic()
            remote = {s["id"]: s for s in data["sessions"]}
            for key, item in remote.items():
                uuid.UUID(key)
                if key not in self.sessions:
                    s = {
                        **item,
                        "expiry": int(
                            datetime.fromisoformat(item["expiresAt"].replace("Z", "+00:00")).timestamp()
                        ),
                        "accepted": time.time(),
                    }
                    self.sessions[key] = s
                    self.persist(s, "new" if item["status"] == "pending" else "stopping")
        except Exception as error:
            log.warning("Control plane heartbeat unavailable: %s", type(error).__name__)
            remote = None

        async def reconcile(key, s):
            state = None if remote is None else remote.get(key, {}).get("status", "gone")
            try:
                await self.step(s, state)
            except Exception as error:
                log.warning("Reconciliation deferred for %s: %s", key, type(error).__name__)

        await asyncio.gather(*(reconcile(k, s) for k, s in list(self.sessions.items())))
