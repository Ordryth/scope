#!/usr/bin/env python3
"""Binary RFB stream between the gateway and this container's single local X display."""

import os
import selectors
import socket
import sys

with socket.create_connection(("127.0.0.1", 5901), timeout=5) as peer:
    peer.settimeout(None)
    with selectors.DefaultSelector() as poll:
        poll.register(peer, selectors.EVENT_READ)
        poll.register(sys.stdin.buffer, selectors.EVENT_READ)
        while True:
            for item, _ in poll.select():
                if item.fileobj is peer:
                    chunk = peer.recv(65536)
                    if not chunk:
                        sys.exit(0)
                    sys.stdout.buffer.write(chunk)
                    sys.stdout.buffer.flush()
                else:
                    chunk = os.read(0, 65536)
                    if not chunk:
                        sys.exit(0)
                    peer.sendall(chunk)
