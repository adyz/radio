"""Per-attempt diagnostics. No audio or signature is written to storage."""

import base64
import io
import math
import struct
from array import array
from concurrent.futures import ThreadPoolExecutor
from itertools import chain

from shazamio import Shazam

RATE = 16000
BLOCK = RATE // 10  # 100 ms
FULL_SCALE = 32768
QUIET_POWER = FULL_SCALE ** 2 * 10 ** (-50 / 10)
decoders = ThreadPoolExecutor(max_workers=2, thread_name_prefix="audio-level")


def levels(pcm):
    if not pcm:
        raise ValueError("No decoded samples")
    energy = quiet = 0
    for offset in range(0, len(pcm), BLOCK):
        block = pcm[offset:offset + BLOCK]
        block_energy = math.sumprod(block, block)
        energy += block_energy
        if block_energy < QUIET_POWER * len(block):
            quiet += len(block)
    rms_dbfs = 10 * math.log10(max(energy / len(pcm) / FULL_SCALE ** 2, 1e-10))
    return round(rms_dbfs, 1), round(100 * quiet / len(pcm), 1)


def audio_levels(audio, seconds):
    # Keep the optional decoder off the snapshot and cache paths. AAC has
    # already been aligned to an ADTS header by complete_aac_frames.
    import av

    fmt = "aac" if len(audio) >= 2 and audio[0] == 0xFF and audio[1] & 0xF6 == 0xF0 else "mp3"
    pcm = array("h")
    resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
    with av.open(io.BytesIO(audio), format=fmt) as stream:
        for frame in chain(stream.decode(audio=0), [None]):  # flush the resampler at EOF
            for output in resampler.resample(frame):
                if len(pcm) + output.samples > 2 * seconds * RATE:
                    raise ValueError("Unexpected sample duration")
                pcm.frombytes(memoryview(output.planes[0])[:output.samples * pcm.itemsize])
    # As in ShazamIO, use the middle window if variable bitrate gave us more.
    start = max(0, (len(pcm) - seconds * RATE) // 2)
    return levels(pcm[start:start + seconds * RATE])


def fingerprint_density(signature):
    # shazamio-core 2.0.0, src/fingerprinting/signature_format.rs. The
    # signature duration is in ms, even when the audio is shorter than 12 s.
    prefix = "data:audio/vnd.shazam.sig;base64,"
    duration = signature.samples
    uri = signature.uri
    if not isinstance(duration, int) or duration <= 0 or not isinstance(uri, str) or not uri.startswith(prefix):
        raise ValueError("Invalid signature")
    data = base64.b64decode(uri[len(prefix):], validate=True)
    if len(data) < 56 or struct.unpack_from("<I", data)[0] != 0xCAFE2580:
        raise ValueError("Unknown signature format")
    if struct.unpack_from("<II", data, 48) != (0x40000000, len(data) - 48):
        raise ValueError("Invalid signature length")
    offset = 56
    peaks = 0
    while offset < len(data):
        band, length = struct.unpack_from("<II", data, offset)
        offset += 8
        end = offset + length
        if not 0x60030040 <= band <= 0x60030043 or length % 5 or end > len(data):
            raise ValueError("Invalid frequency band")
        # A five-byte record starting with FF advances the time cursor
        # across a long gap. It is not a spectral peak.
        peaks += sum(data[pos] != 0xFF for pos in range(offset, end, 5))
        offset = end + (-length % 4)
    if offset != len(data):
        raise ValueError("Truncated frequency band")
    return duration, peaks, round(1000 * peaks / duration, 1)


class MeasuredShazam(Shazam):
    density = None
    measurement = None

    def measure(self, audio, seconds):
        # A separate pool keeps asyncio.run from waiting on a slow diagnostic
        # decoder when it shuts down the event loop for this capture.
        try:
            self.measurement = decoders.submit(audio_levels, audio, seconds)
        except RuntimeError:
            self.measurement = None

    async def send_recognize_request_v2(self, sig, proxy=None):
        # Inspect the exact signature ShazamIO is about to submit, once.
        # A future format change must never prevent the request.
        try:
            self.density = fingerprint_density(sig.signature)
        except Exception:
            self.density = None
        return await super().send_recognize_request_v2(sig=sig, proxy=proxy)

    def report(self, station, source, outcome):
        rms = quiet = "na"
        if self.measurement is not None:
            try:
                # Decoding overlaps the original recognition. Bound any
                # remaining wait even on a very fast HTTP error.
                rms, quiet = self.measurement.result(timeout=0.05)
            except Exception:
                self.measurement.cancel()
        duration, peaks, density = self.density or ("na", "na", "na")
        print(f"radio station={station} shazam=metrics source={source} outcome={outcome} "
              f"rms_dbfs={rms} quiet_pct={quiet} signature_ms={duration} "
              f"peaks={peaks} peaks_per_s={density}", flush=True)
