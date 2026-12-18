"""On-demand identification for one public station, served as a Vercel WSGI function."""

import asyncio
import json
import logging
import threading
import time
from pathlib import Path

import aiohttp
from aiohttp_retry import ExponentialRetry
from shazamio import Shazam
from shazamio.client import HTTPClient
from shazamio.exceptions import RateLimited

catalog = Path(__file__).resolve().parents[1] / "src" / "stations.json"
stations = json.loads(catalog.read_text(encoding="utf-8"))
STREAM = next(s["url"] for s in stations if s["id"] == "radio-pro-b-romania")
SECONDS = 12  # ShazamIO's default recognition window.


async def sample():
    async with aiohttp.ClientSession(auto_decompress=False) as session:
        async with session.get(STREAM, allow_redirects=False) as stream:
            bitrate = int(stream.headers.get("icy-br", 0))
            if (stream.status != 200 or stream.content_type != "audio/mpeg"
                    or not 32 <= bitrate <= 320):
                raise ValueError("Invalid Pro-B stream")
            return await stream.content.readexactly(SECONDS * bitrate * 125)


async def identify():
    async with asyncio.timeout(23):
        audio = await sample()
        # The default client retries some errors up to 20 times, including 429.
        async with HTTPClient(ExponentialRetry(attempts=1)) as client:
            result = await Shazam(http_client=client).recognize(audio)
        if not isinstance(result.get("matches"), list):
            raise ValueError("Unexpected recognition response")
        if not result["matches"]:
            return None
        track = result["track"]
        artist, title = track.get("subtitle"), track.get("title")
        if not all(isinstance(s, str) and 0 < len(s.strip()) <= 240 for s in (artist, title)):
            return None
        return {"artist": artist.strip(), "title": title.strip()}


# Requests on the same Python worker share one lookup. Never cache the audio.
lock = threading.Lock()
expires = 0
cached = None


def lookup():
    global cached, expires
    with lock:
        started = time.monotonic()
        if started < expires:
            return cached
        try:
            song = asyncio.run(identify())
            cached = ("200 OK", song)
            expires = started + 30 if song else time.monotonic() + 5
        except RateLimited:
            cached = ("429 Too Many Requests", None)
            expires = time.monotonic() + 30
        except Exception as error:
            logging.warning("Pro-B identification failed (%s)", type(error).__name__)
            cached = ("502 Bad Gateway", None)
            expires = time.monotonic() + 5
        return cached


def app(environ, start_response):
    headers = [("Cache-Control", "no-store"), ("Content-Type", "application/json")]
    song = None
    if environ["REQUEST_METHOD"] != "POST":
        status = "405 Method Not Allowed"
        headers.append(("Allow", "POST"))
    elif environ.get("HTTP_X_COJI_ACTION") != "identify":
        status = "403 Forbidden"
    else:
        status, song = lookup()
    start_response(status, headers)
    return [json.dumps(song).encode()]


if __name__ == "__main__":
    from wsgiref.simple_server import make_server

    with make_server("127.0.0.1", 8765, app) as server:
        server.serve_forever()
