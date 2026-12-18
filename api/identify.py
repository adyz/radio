"""On-demand song identification for stations in the radio catalog."""

import asyncio
import json
import logging
import ssl
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs

import aiohttp
from aiohttp_retry import ExponentialRetry
from shazamio import Shazam
from shazamio.client import HTTPClient
from shazamio.exceptions import RateLimited

catalog = Path(__file__).resolve().parents[1] / "src" / "stations.json"
streams = {s["id"]: s["url"] for s in json.loads(catalog.read_text(encoding="utf-8"))}
# FIP's player uses HLS. Radio France also publishes a continuous MP3 for this station.
streams["fip-radio-france"] = "https://icecast.radiofrance.fr/fip-midfi.mp3?id=openapi"
# These encoders omit icy-br. Values in kbit/s.
bitrates = {"national-fm": 32, "digi-fm": 128, "profm": 128, "dance-fm": 128}
SECONDS = 12  # ShazamIO's default recognition window.


def complete_aac_frames(audio):
    # Live reads can start and end inside an ADTS frame. ShazamIO rejects
    # truncated AAC. Find the sync word and walk the 13-bit frame lengths.
    for start in range(min(8192, len(audio))):
        end = start
        frames = 0
        while end + 7 <= len(audio) and audio[end] == 0xFF and audio[end + 1] & 0xF6 == 0xF0:
            length = (int.from_bytes(audio[end + 3:end + 6], "big") >> 5) & 0x1FFF
            if length < 7 or end + length > len(audio):
                break
            end += length
            frames += 1
        if frames >= 10:  # Reject false sync words inside the first partial frame.
            return audio[start:end]
    raise ValueError("Invalid AAC stream")


async def sample(station):
    tls = True
    if station == "national-fm":
        # This Icecast server requires TLS 1.2 RSA. Keep certificate and host checks.
        tls = ssl.create_default_context()
        tls.set_ciphers("ECDHE+AESGCM:ECDHE+CHACHA20:AES256-GCM-SHA384")
    async with aiohttp.ClientSession(auto_decompress=False) as session:
        async with session.get(streams[station], allow_redirects=False, ssl=tls) as stream:
            bitrate = int(stream.headers.get("icy-br", bitrates.get(station, 0)))
            if (stream.status != 200 or stream.content_type not in {"audio/mpeg", "audio/aac", "audio/aacp"}
                    or not 32 <= bitrate <= 320):
                raise ValueError("Invalid radio stream")
            audio = await stream.content.readexactly(SECONDS * bitrate * 125)
            return audio if stream.content_type == "audio/mpeg" else complete_aac_frames(audio)


async def identify(station):
    async with asyncio.timeout(23):
        audio = await sample(station)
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


# Share work per station on each worker. Never cache the audio.
locks = {station: threading.Lock() for station in streams}
cache = {}


def lookup(station):
    with locks[station]:
        started = time.monotonic()
        expires, cached = cache.get(station, (0, None))
        if started < expires:
            return cached
        try:
            song = asyncio.run(identify(station))
            cached = ("200 OK", song)
            expires = started + 30 if song else time.monotonic() + 5
        except RateLimited:
            cached = ("429 Too Many Requests", None)
            expires = time.monotonic() + 30
        except Exception as error:
            logging.warning("Identification failed for %s (%s)", station, type(error).__name__)
            cached = ("502 Bad Gateway", None)
            expires = time.monotonic() + 5
        cache[station] = (expires, cached)
        return cached


def app(environ, start_response):
    headers = [("Cache-Control", "no-store"), ("Content-Type", "application/json")]
    ids = parse_qs(environ.get("QUERY_STRING", ""), keep_blank_values=True).get("station", [])
    song = None
    if environ["REQUEST_METHOD"] != "POST":
        status = "405 Method Not Allowed"
        headers.append(("Allow", "POST"))
    elif environ.get("HTTP_X_COJI_ACTION") != "identify":
        status = "403 Forbidden"
    elif len(ids) != 1 or ids[0] not in streams:
        status = "400 Bad Request"
    else:
        status, song = lookup(ids[0])
    start_response(status, headers)
    return [json.dumps(song).encode()]


if __name__ == "__main__":
    from wsgiref.simple_server import make_server

    with make_server("127.0.0.1", 8765, app) as server:
        server.serve_forever()
