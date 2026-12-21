import asyncio
import json
import os
import secrets
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import AsyncMock, MagicMock, Mock, patch

from api import identify as api

TEST_SECRET = secrets.token_hex(32)


def request(method="POST", query="station=radio-pro-b-romania", headers=None,
            authorization=f"Bearer {TEST_SECRET}", **extra):
    start = Mock()
    environ = {"REQUEST_METHOD": method, "QUERY_STRING": query, **extra}
    if authorization is not None:
        environ["HTTP_AUTHORIZATION"] = authorization
    body = api.app(environ, start)
    if headers is not None:
        headers.update(start.call_args.args[1])
    return int(start.call_args.args[0][:3]), json.loads(body[0])


class Identify(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, COJI_IDENTIFY_SECRET=TEST_SECRET))
        self.enterContext(patch.object(api, "shared_redis", return_value=None))
        api.recent.clear()
        # Isolate tests from the runtime cache even with Vercel credentials present.
        self.shared = {}
        cache = Mock(get=self.shared.get, set=lambda key, value, options: self.shared.update({key: value}))
        self.enterContext(patch.object(api, "cache", cache))

    def test_rejects_unauthorized_requests_before_lookup(self):
        with patch.object(api, "lookup") as lookup:
            for value in (None, "", TEST_SECRET, "Bearer " + "x" * 64, "Bearer ș"):
                with self.subTest(authorization=value):
                    headers = {}
                    self.assertEqual(request(authorization=value, headers=headers), (403, None))
                    self.assertNotIn("X-Recognition-Cache", headers)
            self.assertEqual(request(authorization=None, HTTP_X_COJI_ACTION="identify"), (403, None))
            self.assertEqual(request(authorization=None, query="station=unknown"), (403, None))
            lookup.assert_not_called()

    def test_missing_or_invalid_server_secret_fails_closed(self):
        with patch.object(api, "lookup") as lookup:
            del os.environ["COJI_IDENTIFY_SECRET"]
            self.assertEqual(request(), (403, None))
            for value in ("", "  ", "short", "a" * 32 + " b"):
                os.environ["COJI_IDENTIFY_SECRET"] = value
                self.assertEqual(request(authorization=f"Bearer {value}"), (403, None))
            lookup.assert_not_called()

    def test_only_valid_station_post_starts_work(self):
        with patch.object(api, "identify") as identify:
            self.assertEqual(request("GET")[0], 405)
            for query in ("", "station=unknown", "station=https://example.com", "station=kiss-fm&station=profm"):
                self.assertEqual(request(query=query)[0], 400)
            identify.assert_not_called()

    def test_fixed_stream_and_bounded_mp3_sample(self):
        with patch.object(api.aiohttp, "ClientSession") as session:
            get = session.return_value.__aenter__.return_value.get = MagicMock()
            stream = get.return_value.__aenter__.return_value
            stream.status, stream.content_type = 200, "audio/mpeg"
            stream.headers = {"icy-br": "320"}
            stream.content.readexactly = AsyncMock(return_value=b"mp3")
            self.assertEqual(asyncio.run(api.sample("radio-pro-b-romania")), b"mp3")
            get.assert_called_once_with("https://live.radioprob.ro/8888/live", allow_redirects=False, ssl=True)
            stream.content.readexactly.assert_awaited_once_with(480000)
            stream.headers["icy-br"] = "99999"
            with self.assertRaises(ValueError):
                asyncio.run(api.sample("radio-pro-b-romania"))
            stream.content.readexactly.assert_awaited_once()

    def test_aac_keeps_only_complete_frames_for_kiss_fm(self):
        frame = bytes.fromhex("ff f9 5c 80 01 81 40") + b"audio"
        audio = frame * 12
        with patch.object(api.aiohttp, "ClientSession") as session:
            get = session.return_value.__aenter__.return_value.get = MagicMock()
            stream = get.return_value.__aenter__.return_value
            stream.status, stream.content_type = 200, "audio/aac"
            stream.headers = {"icy-br": "80"}
            stream.content.readexactly = AsyncMock(return_value=frame[5:] + audio + frame[:-1])
            self.assertEqual(asyncio.run(api.sample("kiss-fm")), audio)
            stream.content.readexactly.assert_awaited_once_with(120000)
        with self.assertRaises(ValueError):
            api.complete_aac_frames(bytes(100))

    def test_lookups_are_isolated_by_station(self):
        async def identify(station):
            return {"artist": "Artist", "title": station}

        with patch.object(api, "identify", side_effect=identify) as lookup:
            for station in ["kiss-fm", "fip-radio-france", "kiss-fm"]:
                self.assertEqual(request(query="station=" + station)[1]["title"], station)
            self.assertEqual(lookup.await_count, 2)

    def test_shared_match_returns_only_the_artist_and_title(self):
        result = {"matches": [{}], "track": {"title": " Piesa ", "subtitle": "Artist", "key": "123"}}
        with patch.object(api, "sample", return_value=b"mp3") as sample, \
                patch.object(api.Shazam, "recognize", return_value=result) as recognize, \
                ThreadPoolExecutor(max_workers=4) as pool:
            requests = [pool.submit(request) for _ in range(4)]
            for response in requests:
                self.assertEqual(response.result(), (200, {"title": "Piesa", "artist": "Artist"}))
            sample.assert_awaited_once_with("radio-pro-b-romania")
            recognize.assert_awaited_once_with(b"mp3")
            with patch.object(api.time, "time", return_value=api.time.time() + 15):
                self.assertEqual(request()[0], 200)
            self.assertEqual(recognize.await_count, 2)

    def test_keeps_tempo_and_pitch_shifted_matches_across_stations(self):
        song = {"artist": "Artist", "title": "Title"}
        # Exercise ShazamIO without live audio or an external request.
        with patch.object(api, "sample", return_value=b"mp3"), \
                patch("shazamio.api.Recognizer") as core, \
                patch.object(api.Shazam, "send_recognize_request_v2") as send:
            core.return_value.recognize_bytes = AsyncMock()
            for station, time_skew, frequency_skew in [
                ("radio-pro-b-romania", 0.01443, 0),
                ("vanilla-radio-deep", 0, -0.00354),
                ("kiss-fm", -0.00101, 0.02),
            ]:
                with self.subTest(station=station, time=time_skew, frequency=frequency_skew):
                    self.shared.clear()
                    api.recent.clear()
                    send.reset_mock()
                    send.return_value = {
                        "matches": [{"timeskew": time_skew, "frequencyskew": frequency_skew}],
                        "track": {"title": "Title", "subtitle": "Artist"},
                    }
                    self.assertEqual(request(query="station=" + station), (200, song))
                    api.recent.clear()
                    self.assertEqual(request(query="station=" + station), (200, song))
                    send.assert_awaited_once()

    def test_miss_id_survives_local_and_shared_cache_hits_until_the_next_sample(self):
        with patch.object(api, "sample", return_value=b"mp3"), \
                patch.object(api.Shazam, "recognize", return_value={"matches": []}) as recognize:
            first, local, shared, following = {}, {}, {}, {}
            self.assertEqual(request(headers=first), (200, None))
            self.assertEqual(request(headers=local), (200, None))
            api.recent.clear()
            self.assertEqual(request(headers=shared), (200, None))
            miss_id = first["X-Recognition-Miss"]
            self.assertTrue(miss_id)
            self.assertEqual(local["X-Recognition-Miss"], miss_id)
            self.assertEqual(shared["X-Recognition-Miss"], miss_id)
            recognize.assert_awaited_once()
            with patch.object(api.time, "time", return_value=api.time.time() + api.INTERVAL):
                self.assertEqual(request(headers=following), (200, None))
            self.assertNotEqual(following["X-Recognition-Miss"], miss_id)
            self.assertEqual(recognize.await_count, 2)

    def test_another_worker_shares_the_pending_capture_and_result(self):
        station = "radio-pro-b-romania"
        headers = {}
        with patch.object(api, "identify") as identify:
            self.shared[station] = {"owner": "worker", "until": api.time.time() + 25, "status": "202 Accepted"}
            self.assertEqual(request(headers=headers), (202, None))
            self.assertNotIn("X-Recognition-Miss", headers)
            self.assertEqual(headers["Retry-After"], "2")
            song = {"title": "B", "artist": "A"}
            self.shared[station] = {"status": "200 OK", "song": song, "until": api.time.time() + 7}
            self.assertEqual(request(headers=headers), (200, song))
            self.assertNotIn("X-Recognition-Miss", headers)
            self.assertEqual(headers["X-Recognition-Cache"], "hit")
            self.assertEqual(headers["Retry-After"], "7")
            identify.assert_not_called()

    def test_paces_real_captures_across_workers_and_speeds_up_on_change(self):
        song = {"artist": "Artist", "title": "Prima"}
        new = {**song, "title": "A doua"}
        now = 1000

        async def sample(station):
            nonlocal now
            now += 10
            return next(results)

        # A cache hit must not count as another confirmation or another miss.
        results = iter([song, song, new, None, None, new])
        seen = set()
        with patch.object(api.time, "time", side_effect=lambda: now), \
                patch.object(api, "identify", side_effect=sample) as identify:
            for index, cadence in enumerate([15, 20, 15, 15, 20, 15], start=1):
                start = now
                first, replay = {}, {}
                status, result = request(headers=first)
                self.assertEqual(status, 200)
                self.assertEqual(int(first["Retry-After"]), cadence - 10)
                key = "X-Recognition-Id" if result else "X-Recognition-Miss"
                self.assertNotIn(first[key], seen)
                seen.add(first[key])
                api.recent.clear()
                now = start + cadence - 1
                self.assertEqual(request(headers=replay), (status, result))
                self.assertEqual(replay[key], first[key])
                self.assertEqual(replay["Retry-After"], "1")
                self.assertEqual(identify.await_count, index)
                now += 1

    def test_adaptive_cadence_bounds_freshness_and_forgets_a_long_gap(self):
        song = {"artist": "Artist", "title": "Piesa"}
        previous = {"status": "200 OK", "song": song, "until": 100}
        self.assertEqual(api.next_lookup(previous, song, 100, 101), 116)
        self.assertEqual(api.next_lookup(previous, song, 100, 122), 124)
        self.assertEqual(api.next_lookup(previous, song, 150, 160), 165)

    def test_concurrent_claim_does_not_start_a_second_recognition(self):
        other = {"owner": "other", "status": "202 Accepted", "until": api.time.time() + 25}
        with patch.object(api.cache, "get", side_effect=[None, other]), patch.object(api, "identify") as identify:
            self.assertEqual(request(), (202, None))
            identify.assert_not_called()

    def test_rate_limits_back_off_across_workers_without_immediate_retries(self):
        async def limited(client, *args, **kwargs):
            self.assertEqual(client.http_client.retry_options.attempts, 1)
            raise api.RateLimited()

        with patch.object(api, "sample", return_value=b"mp3") as sample, \
                patch.object(api.Shazam, "recognize", limited):
            headers = {}
            now = api.time.time()
            for index, delay in enumerate([30, 60, 120, 120], start=1):
                with patch.object(api.time, "time", return_value=now):
                    self.assertEqual(request(headers=headers), (429, None))
                    self.assertEqual(headers["Retry-After"], str(delay))
                    api.recent.clear()
                    self.assertEqual(request(), (429, None))
                    self.assertEqual(sample.await_count, index)
                now += delay

    def test_incomplete_stream_never_reaches_shazam(self):
        with patch.object(api, "sample", side_effect=asyncio.IncompleteReadError(b"", 480000)), \
                patch.object(api.Shazam, "recognize") as recognize, self.assertLogs(level="WARNING"):
            self.assertEqual(request(), (502, None))
            recognize.assert_not_called()
