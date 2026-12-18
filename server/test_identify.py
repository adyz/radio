import asyncio
import json
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import AsyncMock, MagicMock, Mock, patch

from api import identify as api


def request(method="POST", action="identify", query="station=radio-pro-b-romania"):
    start = Mock()
    body = api.app({"REQUEST_METHOD": method, "HTTP_X_COJI_ACTION": action, "QUERY_STRING": query}, start)
    return int(start.call_args.args[0][:3]), json.loads(body[0])


class Identify(unittest.TestCase):
    def setUp(self):
        api.cache.clear()

    def test_only_explicit_post_starts_work(self):
        with patch.object(api, "identify") as identify:
            self.assertEqual(request("GET")[0], 405)
            self.assertEqual(request(action="")[0], 403)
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
            with patch.object(api.time, "monotonic", return_value=api.time.monotonic() + 31):
                self.assertEqual(request()[0], 200)
            self.assertEqual(recognize.await_count, 2)

    def test_no_match_does_not_invent_a_track(self):
        with patch.object(api, "sample", return_value=b"mp3"), \
                patch.object(api.Shazam, "recognize", return_value={"matches": []}):
            self.assertEqual(request(), (200, None))

    def test_rate_limit_has_no_automatic_retry(self):
        async def limited(client, *args, **kwargs):
            self.assertEqual(client.http_client.retry_options.attempts, 1)
            raise api.RateLimited()

        with patch.object(api, "sample", return_value=b"mp3") as sample, \
                patch.object(api.Shazam, "recognize", limited):
            self.assertEqual(request(), (429, None))
            self.assertEqual(request(), (429, None))
            sample.assert_awaited_once()

    def test_incomplete_stream_never_reaches_shazam(self):
        with patch.object(api, "sample", side_effect=asyncio.IncompleteReadError(b"", 480000)), \
                patch.object(api.Shazam, "recognize") as recognize, self.assertLogs(level="WARNING"):
            self.assertEqual(request(), (502, None))
            recognize.assert_not_called()
