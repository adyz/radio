"""Loopback-only identification server. Playwright supplies each Shazam reply via stdin."""

import json
import sys
from queue import Queue
from socketserver import ThreadingMixIn
from threading import Thread
from unittest.mock import Mock, patch
from wsgiref.simple_server import WSGIServer, make_server

from api import identify


class Server(ThreadingMixIn, WSGIServer):
    daemon_threads = True


replies = {station: Queue() for station in identify.streams}


async def sample(station):
    # A distinct synthetic sample for each station, even under concurrency.
    return station.encode()


class Fingerprint:
    def __init__(self, **options):
        pass

    async def recognize_bytes(self, value, options):
        if value == b"Z" * 48000:
            print("buffer verified", flush=True)
            return "radio-pro-b-romania"
        return value.decode()


async def shazam(self, sig, **options):
    print(f"capture {sig}", flush=True)
    return replies[sig].get(timeout=20)


if __name__ == "__main__":
    # Exercise the real WSGI handler, per-station locks and ShazamIO client
    # with local substitutes for the external services.
    records = {}
    identify.shared_redis = lambda: None
    identify.cache = Mock(get=records.get, set=lambda key, value, options: records.update({key: value}))
    identify.INTERVAL = int(sys.argv[1])
    identify.REPEAT_INTERVAL = identify.INTERVAL
    identify.sample = sample
    identify.Shazam.send_recognize_request_v2 = shazam
    with patch("shazamio.api.Recognizer", Fingerprint), \
            make_server("127.0.0.1", 0, identify.app, server_class=Server) as server:
        print(server.server_port, flush=True)
        Thread(target=server.serve_forever, daemon=True).start()
        for line in sys.stdin:
            station, response = json.loads(line)
            replies[station].put(response)
