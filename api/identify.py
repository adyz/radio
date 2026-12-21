"""Shared song identification for stations in the radio catalog."""

import asyncio
import json
import logging
import os
import re
import secrets
import ssl
import threading
import time
from functools import lru_cache
from math import ceil
from pathlib import Path
from urllib.parse import parse_qs
from uuid import uuid4

import aiohttp
from aiohttp_retry import ExponentialRetry
from redis import Redis, RedisError
from redis.backoff import NoBackoff
from redis.retry import Retry
from shazamio import Shazam
from shazamio.client import HTTPClient
from shazamio.exceptions import RateLimited
from vercel.cache import get_cache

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
            print(f"radio station={station} shazam=start", flush=True)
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


# Per-process locks and the regional cache avoid unnecessary Redis trips.
# When configured, Redis serializes captures across workers and regions.
locks = {station: threading.Lock() for station in streams}
cache = get_cache(namespace="recognition-v1")
recent = {}  # One record per station, also used if the regional cache is unavailable.
INTERVAL = 15
REPEAT_INTERVAL = 20
PENDING_POLL = 2
LEASE_SECONDS = 30  # Longer than the 23s capture, bounded by the function timeout.


@lru_cache(maxsize=1)
def shared_redis():
    url = os.getenv("COJI_REDIS_URL") or os.getenv("REDIS_URL") or os.getenv("KV_URL")
    if not url:
        return None
    if os.getenv("VERCEL") and not url.startswith("rediss://"):
        raise ValueError("Redis requires TLS on Vercel")
    # Never retry an ambiguous write. The next subscriber will see the
    # reservation or the completed result if the response was lost.
    return Redis.from_url(url, decode_responses=True, protocol=2, socket_connect_timeout=1.5,
                          socket_timeout=1.5, retry=Retry(NoBackoff(), 0))


def redis_key(station):
    environment = os.getenv("VERCEL_ENV") or "local"
    return f"coji:recognition:v1:{environment}:{station}"


def reserve(client, key, pending):
    # NX + GET is one atomic command. None means this worker created the
    # lease. Otherwise the value is another lease or a completed capture.
    existing = client.set(key, pending, nx=True, get=True, ex=LEASE_SECONDS)
    if existing is None:
        return
    entry = json.loads(existing)
    if entry["until"] <= time.time():
        # A key may live a little longer than the application deadline.
        return {"status": "202 Accepted", "until": time.time() + PENDING_POLL}
    return entry


def publish_if_owner(client, key, pending, result):
    # Replace the lease directly. There is no gap between unlocking and
    # publishing, and a late worker cannot overwrite its successor.
    remaining = max(1, ceil((result["until"] - time.time()) * 1000))
    return client.execute_command("SET", key, json.dumps(result), "IFEQ", pending, "PX", remaining)


def redis_unavailable(station, error):
    # A configured coordinator must never silently become a local-only lock.
    logging.warning("Redis unavailable for %s (%s)", station, type(error).__name__)
    result = {"status": "503 Service Unavailable", "until": time.time() + INTERVAL}
    recent[station] = result
    return result, "unavailable"


def next_lookup(previous, song, started, finished):
    # Slow down only after two consecutive captures of the same song (or
    # two misses). A station coming back after a long gap starts fresh.
    repeated = (previous.get("status") == "200 OK" and previous.get("song") == song
                and previous["until"] >= started - INTERVAL)
    cadence = REPEAT_INTERVAL if repeated else INTERVAL
    # Always leave a follower one poll to see the result. Even on a fast
    # stream, a recognition must never be replayed for more than 15 seconds.
    return max(finished + PENDING_POLL, min(started + cadence, finished + INTERVAL))


def lookup(station):
    with locks[station]:
        local = recent.get(station, {})
        if local.get("until", 0) > time.time():
            return local, "hit"
        previous = cache.get(station) or local
        started = time.time()
        if previous.get("until", 0) > started:
            return previous, "hit"

        owner = uuid4().hex
        pending = {"until": started + 26, "owner": owner, "status": "202 Accepted"}
        try:
            client = shared_redis()
            if client is not None:
                key, lease = redis_key(station), json.dumps(pending)
                existing = reserve(client, key, lease)
                if existing is not None:
                    print(f"radio station={station} redis=hit status={existing['status'][:3]}", flush=True)
                    # The owner updates its regional marker. A follower must
                    # not replace a just-published result with a stale 202.
                    if existing["status"] != "202 Accepted":
                        recent[station] = existing
                    return existing, "hit"
        except (RedisError, ValueError, TypeError, KeyError, OSError) as error:
            return redis_unavailable(station, error)

        cache.set(station, pending, {"ttl": 26})
        if client is None:
            # Best effort only for installations without a Redis server.
            time.sleep(0.1)
            current = cache.get(station)
            if current and current.get("owner") != owner and current["until"] > started:
                return current, "hit"

        try:
            song = asyncio.run(identify(station))
            result = {"status": "200 OK", "song": song, "until": next_lookup(previous, song, started, time.time())}
            # Replays of the same capture count only once in the browser.
            result["missId" if song is None else "captureId"] = owner
        except RateLimited:
            cooldown = min(120, previous.get("cooldown", 15) * 2)
            result = {"status": "429 Too Many Requests", "cooldown": cooldown, "until": time.time() + cooldown}
        except Exception as error:
            logging.warning("Identification failed for %s (%s)", station, type(error).__name__)
            result = {"status": "502 Bad Gateway", "until": time.time() + INTERVAL}

        if client is not None:
            try:
                if not publish_if_owner(client, key, lease, result):
                    return {"status": "202 Accepted", "until": time.time() + PENDING_POLL}, "hit"
            except (RedisError, OSError) as error:
                return redis_unavailable(station, error)
            print(f"radio station={station} redis=published", flush=True)

        # A later worker needs the previous outcome to adjust the cadence.
        # Only 'until' determines whether the result can still be served.
        ttl = 300 if "cooldown" in result else max(1, ceil(result["until"] - time.time()))
        if result["status"] == "200 OK":
            ttl += INTERVAL
        recent[station] = result
        cache.set(station, result, {"ttl": ttl})
        return result, "miss"


def authorized(environ):
    # Match the server-only token format in server/liveTrack.ts.
    secret = os.environ.get("COJI_IDENTIFY_SECRET", "").strip()
    authorization = environ.get("HTTP_AUTHORIZATION", "")
    return (re.fullmatch(r"[!-~]{32,}", secret) is not None
            and authorization.isascii()
            and secrets.compare_digest(authorization, f"Bearer {secret}"))


def requested_station(environ):
    ids = parse_qs(environ.get("QUERY_STRING", ""), keep_blank_values=True).get("station", [])
    return ids[0] if len(ids) == 1 and ids[0] in streams else None


def app(environ, start_response):
    headers = [("Cache-Control", "no-store"), ("Content-Type", "application/json")]
    song = None
    if environ["REQUEST_METHOD"] != "POST":
        status = "405 Method Not Allowed"
        headers.append(("Allow", "POST"))
    elif not authorized(environ):
        status = "403 Forbidden"
    elif (station := requested_station(environ)) is None:
        status = "400 Bad Request"
    else:
        result, source = lookup(station)
        status, song = result["status"], result.get("song")
        delay = PENDING_POLL if "owner" in result else max(1, ceil(result["until"] - time.time()))
        headers.extend([("Retry-After", str(delay)), ("X-Recognition-Cache", source)])
        if song and "captureId" in result:
            headers.append(("X-Recognition-Id", result["captureId"]))
        if "missId" in result:
            headers.append(("X-Recognition-Miss", result["missId"]))
    start_response(status, headers)
    return [json.dumps(song).encode()]


if __name__ == "__main__":
    from wsgiref.simple_server import make_server

    with make_server("127.0.0.1", 8765, app) as server:
        server.serve_forever()
