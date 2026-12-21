"""Use real codecs and the installed ShazamIO encoder, never the live endpoint."""

import asyncio
import base64
import io
import math
import random
import struct
import unittest
from array import array
from concurrent.futures import Future
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch

import av
from shazamio import Shazam

from api import _audio_metrics as metrics
from api import identify as api


def encode(codec, pcm):
    buffer = io.BytesIO()
    with av.open(buffer, "w", format="mp3" if codec == "mp3" else "adts") as container:
        stream = container.add_stream(codec, rate=44100)
        stream.cctx.layout = "mono"
        stream.cctx.bit_rate = 128000
        frame = av.AudioFrame(format="s16", layout="mono", samples=len(pcm))
        frame.sample_rate = 44100
        frame.planes[0].update(pcm.tobytes())
        container.mux(stream.encode(frame))
        container.mux(stream.encode(None))
    return buffer.getvalue()


class AudioMetrics(unittest.TestCase):
    def test_dbfs_and_quiet_time_use_decoded_samples_including_the_final_partial_block(self):
        half = array("h", [16384]) * 1600
        self.assertEqual(metrics.levels(half), (-6.0, 0.0))
        self.assertEqual(metrics.levels(half + array("h", [0]) * 800), (-7.8, 33.3))
        self.assertEqual(metrics.levels(array("h", [0]) * 1600), (-100.0, 100.0))
        with self.assertRaises(ValueError):
            metrics.levels([])

    def test_real_mp3_and_aac_levels(self):
        tone = array("h", (round(16384 * math.sin(2 * math.pi * 400 * i / 44100)) for i in range(44100)))
        for codec in ("mp3", "aac"):
            with self.subTest(codec=codec):
                rms, quiet = metrics.audio_levels(encode(codec, tone), 12)
                self.assertAlmostEqual(rms, -9.0, delta=1)
                self.assertEqual(quiet, 0)

    def test_density_counts_peaks_across_padded_bands_and_skips_time_markers(self):
        band = struct.pack("<II", 0x60030040, 15) + bytes(5) + b"\xff" + bytes(9) + bytes(1)
        other = struct.pack("<II", 0x60030043, 5) + bytes(8)
        header = struct.pack("<I", 0xCAFE2580) + bytes(44)
        payload = header + struct.pack("<II", 0x40000000, 8 + len(band + other)) + band + other
        prefix = "data:audio/vnd.shazam.sig;base64,"
        sig = SimpleNamespace(samples=1500, uri=prefix + base64.b64encode(payload).decode())
        self.assertEqual(metrics.fingerprint_density(sig), (1500, 3, 2.0))
        sig.uri = prefix + base64.b64encode(payload[:-1]).decode()
        with self.assertRaises(ValueError):
            metrics.fingerprint_density(sig)

    def test_silence_still_reaches_shazam_once_with_the_original_signature(self):
        data = encode("mp3", array("h", [0]) * 44100)
        with patch.object(Shazam, "send_recognize_request_v2", return_value={"matches": []}) as send, \
                redirect_stdout(io.StringIO()) as logs:
            self.assertIsNone(asyncio.run(api.identify("urban-fm", data)))
        send.assert_awaited_once()
        self.assertTrue(send.await_args.kwargs["sig"].signature.uri.startswith("data:audio/"))
        self.assertIn("shazam=metrics source=buffer outcome=no_match rms_dbfs=-100.0 quiet_pct=100.0", logs.getvalue())
        self.assertIn("peaks=0 peaks_per_s=0.0", logs.getvalue())
        self.assertNotIn("data:audio/", logs.getvalue())

    def test_real_signature_metrics_survive_a_429_without_retrying_or_leaking_audio(self):
        data = encode("aac", array("h", [0]) * 44100)
        with patch.object(api, "sample", return_value=data) as sample, \
                patch.object(Shazam, "send_recognize_request_v2", side_effect=api.RateLimited("private")) as send, \
                redirect_stdout(io.StringIO()) as logs, self.assertRaises(api.RateLimited):
            asyncio.run(api.identify("radio-pro-b-romania"))
        sample.assert_awaited_once()
        send.assert_awaited_once()
        self.assertIn("source=direct outcome=429 rms_dbfs=-100.0 quiet_pct=100.0", logs.getvalue())
        self.assertIn("peaks=0 peaks_per_s=0.0", logs.getvalue())
        self.assertNotIn("private", logs.getvalue())
        self.assertNotIn("base64", logs.getvalue())

    def test_real_nonempty_fingerprint_on_a_match_and_an_upstream_error(self):
        rng = random.Random(2026)
        data = encode("mp3", array("h", (rng.randrange(-12000, 12000) for _ in range(88200))))
        reply = {"matches": [{}], "track": {"title": "Title", "subtitle": "Artist"}}
        with patch.object(Shazam, "send_recognize_request_v2", side_effect=[reply, TimeoutError()]) as send, \
                redirect_stdout(io.StringIO()) as logs:
            self.assertEqual(asyncio.run(api.identify("urban-fm", data))["title"], "Title")
            with self.assertRaises(TimeoutError):
                asyncio.run(api.identify("urban-fm", data))
        self.assertEqual(send.await_count, 2)
        rows = [dict(field.split("=") for field in line.split()[1:])
                for line in logs.getvalue().splitlines() if "shazam=metrics" in line]
        self.assertEqual([row["outcome"] for row in rows], ["match", "error"])
        for row in rows:
            self.assertGreater(int(row["peaks"]), 0)
            self.assertEqual(float(row["peaks_per_s"]), round(1000 * int(row["peaks"]) / int(row["signature_ms"]), 1))

    def test_unavailable_metrics_cannot_change_a_match_or_publish_the_signature(self):
        data = encode("mp3", array("h", [0]) * 44100)
        song = {"matches": [{}], "track": {"title": "Title", "subtitle": "Artist"}}
        stalled = Future()
        with patch.object(metrics.decoders, "submit", return_value=stalled), \
                patch.object(metrics, "fingerprint_density", side_effect=ValueError("private")), \
                patch.object(Shazam, "send_recognize_request_v2", return_value=song) as send, \
                redirect_stdout(io.StringIO()) as logs:
            self.assertEqual(asyncio.run(api.identify("urban-fm", data)), {"artist": "Artist", "title": "Title"})
        send.assert_awaited_once()
        self.assertTrue(stalled.cancelled())
        self.assertIn("outcome=match rms_dbfs=na quiet_pct=na signature_ms=na peaks=na peaks_per_s=na", logs.getvalue())
        self.assertNotIn("private", logs.getvalue())
