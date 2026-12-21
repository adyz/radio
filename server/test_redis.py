"""Use only a dedicated loopback Redis. Never touch the deployment database."""

import asyncio
import json
import multiprocessing
import os
import time
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from redis import ConnectionError

from api import identify as api


STATION = "radio-pro-b-romania"
SONG = {"artist": "Artist", "title": "Piesa"}
PORT = os.getenv("COJI_TEST_REDIS_PORT")


def isolated_worker(environment, barrier, release, replies):
    # Each process has its own regional and local caches. Redis is the only
    # way the workers can find out who is sampling or what was recognized.
    async def identify(station, audio):
        replies.put("capture")
        if not release.wait(15):
            raise asyncio.TimeoutError
        return SONG

    with patch.dict(os.environ, environment, clear=True), \
            patch.object(api, "cache", Mock(get=Mock(return_value=None))), \
            patch.object(api, "identify", identify):
        api.recent.clear()
        api.shared_redis.cache_clear()
        barrier.wait(15)
        replies.put(api.lookup(STATION))


class Configuration(unittest.TestCase):
    def setUp(self):
        api.recent.clear()
        api.shared_redis.cache_clear()
        self.addCleanup(api.shared_redis.cache_clear)
        self.addCleanup(api.recent.clear)
        self.cache = self.enterContext(patch.object(api, "cache", Mock(get=Mock(return_value=None))))
        self.identify = self.enterContext(patch.object(api, "identify"))

    def test_isolates_preview_from_production(self):
        with patch.dict(os.environ, VERCEL_ENV="production"):
            production = api.redis_key(STATION)
        with patch.dict(os.environ, VERCEL_ENV="preview"):
            self.assertNotEqual(production, api.redis_key(STATION))
            self.assertNotEqual(api.redis_key(STATION), api.redis_key("urban-fm"))

    def test_rejects_plaintext_on_vercel_without_exposing_credentials(self):
        with patch.dict(os.environ, VERCEL="1", COJI_REDIS_URL="redis://user:private@example.com"), \
                self.assertLogs(level="WARNING") as logs:
            self.assertEqual(api.lookup(STATION)[0]["status"], "503 Service Unavailable")
        self.assertNotIn("private", str(logs.output))
        self.identify.assert_not_called()

    def test_unavailable_redis_does_not_trigger_independent_lookups(self):
        client = Mock()
        client.set.side_effect = ConnectionError("private")
        with patch.object(api, "shared_redis", return_value=client), self.assertLogs(level="WARNING") as logs:
            self.assertEqual(api.lookup(STATION)[0]["status"], "503 Service Unavailable")
            self.assertEqual(api.lookup(STATION)[1], "hit")
        self.assertNotIn("private", str(logs.output))
        client.set.assert_called_once()
        self.cache.set.assert_not_called()
        self.identify.assert_not_called()

    def test_lost_lease_never_overwrites_a_newer_regional_result(self):
        client = Mock()
        client.set.return_value = None
        client.execute_command.return_value = None
        self.identify.return_value = SONG
        with patch.object(api, "shared_redis", return_value=client):
            result, _ = api.lookup(STATION)
        self.assertEqual(result["status"], "202 Accepted")
        self.assertNotIn(STATION, api.recent)
        self.cache.set.assert_called_once()
        self.assertEqual(self.cache.set.call_args.args[1]["status"], "202 Accepted")


@unittest.skipUnless(PORT, "set COJI_TEST_REDIS_PORT to run with local Redis 8.4+")
class RedisIntegration(unittest.TestCase):
    def setUp(self):
        self.environment = {"COJI_REDIS_URL": f"redis://127.0.0.1:{int(PORT)}",
                            "VERCEL_ENV": "test-" + uuid4().hex}
        self.enterContext(patch.dict(os.environ, self.environment, clear=True))
        self.enterContext(patch.object(api, "cache", Mock(get=Mock(return_value=None))))
        api.shared_redis.cache_clear()
        self.addCleanup(api.shared_redis.cache_clear)
        self.client = api.shared_redis()
        self.addCleanup(self.client.close)
        api.recent.clear()
        self.addCleanup(api.recent.clear)
        self.key = api.redis_key(STATION)
        self.addCleanup(self.client.delete, self.key)

    def test_five_cold_workers_run_one_capture_and_share_its_result(self):
        ctx = multiprocessing.get_context("spawn")
        barrier, release, replies = ctx.Barrier(5), ctx.Event(), ctx.Queue()
        workers = [ctx.Process(target=isolated_worker, args=(self.environment, barrier, release, replies))
                   for _ in range(5)]
        for worker in workers:
            worker.start()
        try:
            first = [replies.get(timeout=20) for _ in workers]
            self.assertEqual(first.count("capture"), 1)
            for value in first:
                if value != "capture":
                    result, source = value
                    self.assertEqual((result["status"], source), ("202 Accepted", "hit"))
            release.set()
            result, source = replies.get(timeout=10)
            self.assertEqual((result["song"], source), (SONG, "miss"))
            with patch.object(api, "identify") as identify:
                self.assertEqual(api.lookup(STATION), (result, "hit"))
                identify.assert_not_called()
        finally:
            release.set()
            for worker in workers:
                worker.join(5)
                if worker.is_alive():
                    worker.terminate()
                    worker.join()
            replies.close()
        self.assertEqual([worker.exitcode for worker in workers], [0] * 5)

    def test_recovery_after_expiry_rejects_a_late_writer(self):
        pending = {"owner": "original", "until": time.time() + 26}
        lease, _ = api.reserve(self.client, self.key, pending, {}, time.time())
        self.assertEqual(lease, json.dumps(pending))
        self.assertTrue(0 < self.client.ttl(self.key) <= api.LEASE_SECONDS)
        self.client.pexpire(self.key, 1)
        time.sleep(0.02)
        pending["owner"] = "replacement"
        replacement, _ = api.reserve(self.client, self.key, pending, {}, time.time())
        self.assertEqual(replacement, json.dumps(pending))
        result = {"status": "200 OK", "song": SONG, "until": time.time() + 8}
        self.assertFalse(api.publish_if_owner(self.client, self.key, lease, result))
        self.assertEqual(self.client.get(self.key), replacement)
        self.assertTrue(api.publish_if_owner(self.client, self.key, replacement, result))
        self.assertEqual(json.loads(self.client.get(self.key)), result)
        self.assertTrue(0 < self.client.ttl(self.key) <= api.HISTORY_SECONDS)

    def test_cold_workers_inherit_pacing_and_cannot_replace_a_newer_result(self):
        with patch.object(api.time, "time", return_value=1000) as clock, \
                patch.object(api, "identify", side_effect=[api.RateLimited(), SONG, SONG]) as identify:
            limited, _ = api.lookup(STATION)
            clock.return_value += 30
            api.recent.clear()
            first, source = api.lookup(STATION)
            self.assertEqual((source, first["nextAt"], first["until"]), ("miss", 1055, 1045))
            self.assertEqual((first["floor"], first["accepted"]), (25, 1))
            clock.return_value = 1050
            api.recent[STATION] = limited
            self.assertEqual(api.lookup(STATION), (first, "hit"))
            self.assertEqual(identify.await_count, 2)
            clock.return_value = 1055
            api.recent.clear()
            second, _ = api.lookup(STATION)
            self.assertEqual((second["floor"], second["accepted"], second["nextAt"]), (25, 2, 1080))
            self.assertNotEqual(first["captureId"], second["captureId"])

    def test_warm_worker_renews_history_in_two_commands(self):
        with patch.object(api.time, "time", return_value=1000) as clock, \
                patch.object(api, "identify", return_value=SONG):
            api.lookup(STATION)
            clock.return_value += 18
            with patch.object(self.client, "execute_command", wraps=self.client.execute_command) as commands:
                repeated, source = api.lookup(STATION)
                self.assertEqual((source, repeated["nextAt"]), ("miss", 1040))
                self.assertEqual(commands.call_count, 2)

    def test_cold_listener_sees_the_original_deadline_during_a_lease_and_cooldown(self):
        with patch.object(api.time, "time", return_value=1000) as clock, \
                patch.object(api, "identify", return_value=SONG) as identify:
            match, _ = api.lookup(STATION)
            expected = {"song": SONG, "captureId": match["captureId"], "expiresAt": 1090000}
            api.recent.clear()
            clock.return_value = 1016
            before = self.client.get(self.key)
            self.assertEqual(api.snapshot(STATION), expected)
            self.assertEqual(self.client.get(self.key), before)
            self.assertIsNone(api.snapshot("urban-fm"))
            identify.assert_awaited_once()

            async def limited(station, audio):
                self.assertIn("owner", json.loads(self.client.get(self.key)))
                self.assertEqual(api.snapshot(station), expected)
                raise api.RateLimited()

            identify.side_effect = limited
            clock.return_value = 1018
            self.assertEqual(api.lookup(STATION)[0]["cooldown"], 30)
            api.recent.clear()
            clock.return_value = 1048
            self.assertEqual(api.lookup(STATION)[0]["cooldown"], 60)
            clock.return_value = 1089.999
            self.assertEqual(api.snapshot(STATION), expected)
            clock.return_value = 1090
            self.assertIsNone(api.snapshot(STATION))
            self.assertEqual(api.lookup(STATION)[0]["cooldown"], 60)
            self.assertEqual(identify.await_count, 3)

    def test_two_distinct_misses_clear_the_song_across_cold_workers_even_with_a_429(self):
        with patch.object(api.time, "time", return_value=1000) as clock, \
                patch.object(api, "identify", side_effect=[SONG, None, api.RateLimited(), None, SONG]):
            first, _ = api.lookup(STATION)
            clock.return_value = 1018
            api.recent.clear()
            miss, _ = api.lookup(STATION)
            expected = {**first["display"], "firstMissId": miss["missId"]}
            self.assertEqual(api.snapshot(STATION), expected)
            api.recent.clear()
            self.assertEqual(api.lookup(STATION), (miss, "hit"))
            clock.return_value = 1036
            api.lookup(STATION)
            self.assertEqual(api.snapshot(STATION), expected)
            api.recent.clear()
            clock.return_value = 1066
            second, _ = api.lookup(STATION)
            self.assertEqual(api.snapshot(STATION), {"missId": second["missId"], "cleared": True,
                                                     "expiresAt": expected["expiresAt"]})
            self.assertNotEqual(second["missId"], miss["missId"])
            clock.return_value = 1091
            renewed, _ = api.lookup(STATION)
            self.assertEqual(api.snapshot(STATION), {"song": SONG, "captureId": renewed["captureId"],
                                                     "expiresAt": 1181000})

    def test_cooldown_is_shared_without_regional_cache(self):
        with patch.object(api, "identify", side_effect=api.RateLimited) as identify:
            result, _ = api.lookup(STATION)
            self.assertEqual(result["cooldown"], 30)
            api.recent.clear()
            self.assertEqual(api.lookup(STATION), (result, "hit"))
            identify.assert_awaited_once()
