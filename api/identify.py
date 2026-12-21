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
from shazamio.client import HTTPClient
from shazamio.exceptions import RateLimited
from vercel.cache import get_cache

if __name__ == "__main__" and not __package__:  # python api/identify.py
    from _audio_metrics import MeasuredShazam as Shazam
else:
    from api._audio_metrics import MeasuredShazam as Shazam

catalog = Path(__file__).resolve().parents[1] / "src" / "stations.json"
streams = {s["id"]: s["url"] for s in json.loads(catalog.read_text(encoding="utf-8"))}
# FIP's player uses HLS. Radio France also publishes a continuous MP3 for this station.
streams["fip-radio-france"] = "https://icecast.radiofrance.fr/fip-midfi.mp3?id=openapi"
# These encoders omit icy-br. Values in kbit/s.
bitrates = {"national-fm": 32, "digi-fm": 128, "profm": 128, "dance-fm": 128}
SECONDS = 12  # ShazamIO's default recognition window.
AUDIO_TYPES = {"audio/mpeg", "audio/aac", "audio/aacp"}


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
            if (stream.status != 200 or stream.content_type not in AUDIO_TYPES
                    or not 32 <= bitrate <= 320):
                raise ValueError("Invalid radio stream")
            audio = await stream.content.readexactly(SECONDS * bitrate * 125)
            return audio if stream.content_type == "audio/mpeg" else complete_aac_frames(audio)


def buffered_sample(environ):
    # Called only for an authenticated request and a station in the catalog.
    # A bodyless POST keeps the direct sampler for feeds and unsupported streams.
    length = environ.get("CONTENT_LENGTH") or "0"
    if length == "0":
        return None
    content_type = environ.get("CONTENT_TYPE")
    if content_type not in AUDIO_TYPES or not re.fullmatch(r"[0-9]{1,6}", length):
        raise ValueError("Invalid sample headers")
    bitrate, remainder = divmod(int(length), SECONDS * 125)
    if remainder or not 32 <= bitrate <= 320:
        raise ValueError("Invalid sample size")
    audio = environ["wsgi.input"].read(int(length))
    if len(audio) != int(length):
        raise ValueError("Incomplete sample")
    if content_type == "audio/mpeg":
        return audio
    try:
        return complete_aac_frames(audio)
    except ValueError:
        # A mislabelled or interrupted AAC stream can still work directly.
        return None


def matched_song(result):
    if not isinstance(result.get("matches"), list):
        raise ValueError("Unexpected recognition response")
    if not result["matches"]:
        return None
    track = result["track"]
    artist, title = track.get("subtitle"), track.get("title")
    if not all(isinstance(s, str) and 0 < len(s.strip()) <= 240 for s in (artist, title)):
        raise ValueError("Invalid matched track")
    return {"artist": artist.strip(), "title": title.strip()}


async def identify(station, audio=None):
    source = "buffer" if audio is not None else "direct"
    recognizer = None
    outcome = "error"
    try:
        async with asyncio.timeout(23):
            if audio is None:
                audio = await sample(station)
            # The default client retries some errors up to 20 times, including 429.
            async with HTTPClient(ExponentialRetry(attempts=1)) as client:
                recognizer = Shazam(http_client=client)
                print(f"radio station={station} shazam=start", flush=True)
                recognizer.measure(audio, SECONDS)
                song = matched_song(await recognizer.recognize(audio))
                outcome = "match" if song else "no_match"
                return song
    except RateLimited:
        outcome = "429"
        raise
    finally:
        if recognizer is not None:
            recognizer.report(station, source, outcome)


# Per-process locks and the regional cache avoid unnecessary Redis trips.
# When configured, Redis serializes captures across workers and regions.
locks = {station: threading.Lock() for station in streams}
cache = get_cache(namespace="recognition-v1")
recent = {}  # One record per station, also used if the regional cache is unavailable.
INTERVAL = 18
REPEAT_INTERVAL = 22
REPLAY_SECONDS = 15
DISPLAY_SECONDS = 90
ERROR_RETRY = 15
RECOVERY_SUCCESSES = 10
HISTORY_SECONDS = 300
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


def deadline(entry):
    # Capture pacing is independent of the last confirmed title.
    return entry.get("nextAt", entry.get("until", 0))


def current_display(entry, now):
    display = entry.get("display")
    if (isinstance(display, dict) and isinstance(display.get("expiresAt"), int)
            and 0 < display["expiresAt"] - now * 1000 <= DISPLAY_SECONDS * 1000):
        return display


def update_display(previous, result, now):
    # Only a new match can advance the deadline. Keep the second miss as
    # an explicit clear for a reconnecting listener who missed the first.
    display = current_display(previous, now)
    if result.get("captureId"):
        display = {"song": result["song"], "captureId": result["captureId"],
                   "expiresAt": int((now + DISPLAY_SECONDS) * 1000)}
    elif display and not display.get("cleared") and (miss := result.get("missId")):
        if display.get("firstMissId", miss) == miss:
            display = {**display, "firstMissId": miss}
        else:
            display = {"cleared": True, "missId": miss, "expiresAt": display["expiresAt"]}
    if display:
        result["display"] = display


def snapshot(station):
    # No capture lock, reservation, audio, or change to the retry schedule.
    client = shared_redis()
    if client is not None:
        entry = json.loads(client.get(redis_key(station)) or "{}")
    else:
        entry = cache.get(station) or recent.get(station, {})
    return current_display(entry, time.time())


def reserve(client, key, pending, previous, started):
    def lease(entry):
        # A listener can arrive while a different worker is sampling.
        # Copy only the state belonging to the record we actually replace.
        marker = pending.copy()
        update_display(entry, marker, started)
        return json.dumps(marker)

    # Reuse the exact previous record as a compare-and-set token on warm
    # workers. The usual cycle still needs just one claim and one publish.
    if previous and "owner" not in previous and deadline(previous) <= started:
        token = lease(previous)
        if client.execute_command("SET", key, token, "IFEQ", json.dumps(previous, sort_keys=True),
                                  "EX", LEASE_SECONDS):
            return token, previous

    # A cold worker (or a race) must read the authoritative history. Only
    # replace an expired result if it hasn't changed since SET NX GET.
    token = json.dumps(pending)
    existing = client.set(key, token, nx=True, get=True, ex=LEASE_SECONDS)
    if existing is None:
        return token, {}
    entry = json.loads(existing)
    if deadline(entry) > started:
        return None, entry
    token = lease(entry)
    if "owner" not in entry and client.execute_command("SET", key, token, "IFEQ", existing,
                                                      "EX", LEASE_SECONDS):
        return token, entry
    return None, {"status": "202 Accepted", "until": time.time() + PENDING_POLL}


def publish_if_owner(client, key, pending, result):
    # Replace the lease directly. There is no gap between unlocking and
    # publishing, and a late worker cannot overwrite its successor.
    return client.execute_command("SET", key, json.dumps(result, sort_keys=True), "IFEQ", pending,
                                  "EX", HISTORY_SECONDS)


def redis_unavailable(station, error):
    # A configured coordinator must never silently become a local-only lock.
    logging.warning("Redis unavailable for %s (%s)", station, type(error).__name__)
    result = {"status": "503 Service Unavailable", "until": time.time() + ERROR_RETRY}
    recent[station] = result
    return result, "unavailable"


def completed_capture(previous, song, owner, started, finished):
    # Count actual accepted requests, including misses, never cache hits.
    floor = previous.get("floor", 0)
    accepted = previous.get("accepted", 0) + 1
    if accepted >= RECOVERY_SUCCESSES:
        floor = floor - 5 if floor > 20 else 0
        accepted = 0
    repeated = (previous.get("status") == "200 OK" and previous.get("song") == song
                and deadline(previous) >= started - REPLAY_SECONDS)
    cadence = max(floor, REPEAT_INTERVAL if repeated else INTERVAL)
    next_at = max(finished + PENDING_POLL, started + cadence)
    result = {"status": "200 OK", "song": song, "nextAt": next_at,
              "until": min(next_at, finished + REPLAY_SECONDS)}
    result["missId" if song is None else "captureId"] = owner
    if floor:
        result.update(floor=floor, accepted=accepted)
    return result


def lookup(station, audio=None):
    with locks[station]:
        local = recent.get(station, {})
        if deadline(local) > time.time():
            return local, "hit"
        previous = cache.get(station) or local
        started = time.time()
        if deadline(previous) > started:
            return previous, "hit"

        owner = uuid4().hex
        pending = {"until": started + 26, "owner": owner, "status": "202 Accepted"}
        try:
            client = shared_redis()
            if client is not None:
                key = redis_key(station)
                lease, existing = reserve(client, key, pending, previous, started)
                if not lease:
                    print(f"radio station={station} redis=hit status={existing['status'][:3]}", flush=True)
                    # The owner updates its regional marker. A follower must
                    # not replace a just-published result with a stale 202.
                    if existing["status"] != "202 Accepted":
                        recent[station] = existing
                    return existing, "hit"
                previous = existing
                pending = json.loads(lease)
            else:
                update_display(previous, pending, started)
        except (RedisError, ValueError, TypeError, KeyError, OSError) as error:
            return redis_unavailable(station, error)

        cache.set(station, pending, {"ttl": 26})
        if client is None:
            # Best effort only for installations without a Redis server.
            time.sleep(0.1)
            current = cache.get(station)
            if current and current.get("owner") != owner and deadline(current) > started:
                return current, "hit"

        # A long-lived process may still hold a record after both caches evict it.
        if started - previous.get("recordedAt", deadline(previous)) >= HISTORY_SECONDS:
            previous = {}
        try:
            print(f"radio station={station} sample={'buffer' if audio is not None else 'direct'}", flush=True)
            song = asyncio.run(identify(station, audio))
            result = completed_capture(previous, song, owner, started, time.time())
        except RateLimited:
            cooldown = min(120, previous.get("cooldown", 15) * 2)
            floor = min(35, max(25, previous.get("floor", 0) + 5))
            result = {"status": "429 Too Many Requests", "cooldown": cooldown,
                      "floor": floor, "until": time.time() + cooldown}
        except Exception as error:
            logging.warning("Identification failed for %s (%s)", station, type(error).__name__)
            result = {"status": "502 Bad Gateway", "until": time.time() + max(ERROR_RETRY, previous.get("floor", 0))}
            for field in ("floor", "accepted", "cooldown"):
                if field in previous:
                    result[field] = previous[field]

        result["recordedAt"] = time.time()
        update_display(previous, result, result["recordedAt"])
        if client is not None:
            try:
                if not publish_if_owner(client, key, lease, result):
                    return {"status": "202 Accepted", "until": time.time() + PENDING_POLL}, "hit"
            except (RedisError, OSError) as error:
                return redis_unavailable(station, error)
            print(f"radio station={station} redis=published", flush=True)

        print(f"radio station={station} status={result['status'][:3]} "
              f"next_in={ceil(deadline(result) - time.time())} floor={result.get('floor', 0)} "
              f"accepted={result.get('accepted', 0)}", flush=True)
        recent[station] = result
        cache.set(station, result, {"ttl": HISTORY_SECONDS})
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
    body = None
    if environ["REQUEST_METHOD"] != "POST":
        status = "405 Method Not Allowed"
        headers.append(("Allow", "POST"))
    elif not authorized(environ):
        status = "403 Forbidden"
    elif (station := requested_station(environ)) is None:
        status = "400 Bad Request"
    elif environ.get("HTTP_X_RECOGNITION_MODE") == "snapshot":
        try:
            body = snapshot(station)
            status = "200 OK"
            print(f"radio station={station} snapshot={'hit' if body else 'empty'}", flush=True)
        except (RedisError, ValueError, TypeError, KeyError, OSError) as error:
            logging.warning("Snapshot unavailable for %s (%s)", station, type(error).__name__)
            status = "503 Service Unavailable"
    else:
        try:
            audio = buffered_sample(environ)
        except (ValueError, OSError):
            start_response("400 Bad Request", headers)
            return [b"null"]
        result, source = lookup(station, audio)
        status, song = result["status"], result.get("song")
        now = time.time()
        delay = PENDING_POLL if "owner" in result else max(1, ceil(deadline(result) - now))
        headers.extend([("Retry-After", str(delay)), ("X-Recognition-Cache", source)])
        if status == "200 OK":
            remaining = int((result["until"] - now) * 1000)
            if remaining <= 0:
                status, song = "202 Accepted", None
            else:
                headers.append(("X-Recognition-Valid-For-Ms", str(remaining)))
                if song and "captureId" in result:
                    headers.append(("X-Recognition-Id", result["captureId"]))
                if "missId" in result:
                    headers.append(("X-Recognition-Miss", result["missId"]))
        body = song
        if environ.get("HTTP_X_RECOGNITION_MODE") == "state" and (display := current_display(result, now)):
            headers.append(("X-Recognition-Display", "1"))
            body = {"song": song, "display": display}
    start_response(status, headers)
    return [json.dumps(body).encode()]


if __name__ == "__main__":
    from wsgiref.simple_server import make_server

    with make_server("127.0.0.1", 8765, app) as server:
        server.serve_forever()
