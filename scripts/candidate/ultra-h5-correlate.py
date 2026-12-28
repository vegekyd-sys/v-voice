"""Private browser replay. Consume PCM on stdin and return only measurements.

numpy and scipy are needed on the test host. The reference is the real
decoded 24 kHz downlink, not speech synthesized from the final transcript.
"""
import base64
import json
import sys

import numpy as np
from scipy.signal import correlate, resample_poly


def samples(encoded):
    return np.frombuffer(base64.b64decode(encoded), dtype="<i2").astype(float) / 32768


def locate(frame, signal, left, right):
    window = signal[left:right]
    if len(window) < len(frame) or not len(frame) or np.linalg.norm(frame) < 1e-9:
        return 0, left
    energy = np.cumsum(np.r_[0., window * window])
    norm = np.sqrt(np.maximum(1e-12, energy[len(frame):] - energy[:-len(frame)]))
    similarity = correlate(window, frame, mode="valid", method="fft") / (norm * np.linalg.norm(frame))
    cursor = int(similarity.argmax())
    return float(similarity[cursor]), left + cursor


def sample_offset(x, y, start, initial, frames):
    # A transport delay need not be a whole number of 20 ms blocks.
    # Resolve only the sub-frame component from the *waveform*, within
    # one frame of the coarse peak. No warping, skipping or padding.
    a, b = 320 * start, 320 * (start + initial)
    size = 320 * frames
    if a + size > len(x) or b < 0 or b + size > len(y):
        return
    reference = x[a:a+size]
    quality, pos = locate(reference, y, max(0, b-319), min(len(y), b+size+319))
    if quality < .75 or abs(pos-b) >= 320:
        return
    def levels(v):
        power = np.mean(v.reshape(-1, 320)**2, axis=1)
        return np.round(10 * np.log10(power + 1e-10))
    first, second = levels(reference), levels(y[pos:pos+size])
    if np.ptp(first) < 10 or np.ptp(second) == 0:
        return
    return (pos-a)/16, float(np.corrcoef(first, second)[0, 1]), quality


def align(source, received, clock, epoch, pcm=None):
    # Estimate the microphone delay separately in each 12 s piece. An early
    # hangup or a stalled capture must not earn credit for the remaining input.
    src, dest = np.asarray(source), np.asarray(received)
    clock = np.asarray(clock)
    if not len(clock) or len(dest) < len(src) or len(src) < 20:
        return []
    offset = round(np.interp(epoch, clock[:, 0], clock[:, 1]) / 20)
    rows = []
    for start in range(0, len(src), 600):
        # Overlap the last piece if needed so that the tail is also checked.
        start = min(start, max(0, len(src)-125))
        x = src[start:start + 600]
        if np.ptp(x) < 10:
            continue
        lo = max(0, start + offset - 150)
        hi = min(len(dest), start + offset + len(x) + 150)
        if hi - lo < len(x):
            return []
        # A level shift due to the codec is not an audio gap. Subtract the
        # mean separately in each moving window before correlating levels.
        y = dest[lo:hi]
        def rolling(a):
            sums = np.cumsum(np.r_[0., a])
            return sums[len(x):] - sums[:-len(x)]
        var = np.maximum(1., rolling(y * y) - rolling(y)**2 / len(x))
        score = np.correlate(y, x - x.mean()) / (np.sqrt(var) * np.linalg.norm(x - x.mean()))
        j = int(score.argmax())
        ms = (lo + j - start) * 20
        row = [start * 20, ms, round(float(score[j]), 4)]
        if pcm is not None:
            refined = sample_offset(*pcm, start, ms // 20, len(x))
            if refined is not None:
                delay, value, quality = refined
                # Use the independently determined lag, including when
                # the aligned envelope is worse. Retain both measurements.
                row = [row[0], delay, round(value, 4), row[2], round(quality, 4)]
        rows.append(row)
    return rows


def verify(data):
    tap, epoch = data["tap"], data["epoch"]
    signal = samples(tap["audio"])
    clock = np.asarray(tap["clock"]) - epoch
    if len(clock) != (len(signal) + 319) // 320:
        raise ValueError("bad sample clock")
    # Do not infer silence from the absence of a matching reference.
    # Measure the entire output, including unexpected or untracked audio.
    activity = []
    if len(signal):
        power = np.mean(np.pad(signal, (0, -len(signal) % 320)).reshape(-1, 320)**2, axis=1)
        for begin in clock[(power > 2e-6) & (clock >= 0)].tolist():
            if activity and begin <= activity[-1][1] + 25:
                activity[-1][1] = begin + 20
            else:
                activity.append([begin, begin + 20])
    def match(frame, low, high):
        left, right = np.searchsorted(clock, [low, high]) * 320
        score, index = locate(frame, signal, left, right)
        if score <= 0:
            return 0, 0
        return score, round(float(clock[index // 320] + index % 320 / 16))

    answers = []
    earliest = 0
    for ref in tap["refs"]:
        start = ref["ms"] - epoch
        audio = resample_poly(samples(ref["pcm"]), 2, 3)
        end = max(start + len(audio) / 16, ref["doneMs"] - epoch) + 7500
        clear = next((e for e in tap["events"] if e["type"] == "audio.clear" and e["ms"] >= ref["ms"]), None)
        if clear:
            end = min(end, clear["ms"] - epoch + 120)
        # Require non-silent 120 ms windows in order. Re-lock only on a
        # strong match; one repeated sound cannot satisfy two responses.
        n = 1920
        points = [p for p in range(0, len(audio)-n+1, n) if np.mean(audio[p:p+n]**2) > 2e-6]
        if points and len(audio)-points[-1] > n*1.25 and np.mean(audio[-n:]**2) > 2e-6:
            points.append(len(audio)-n)
        hit = []
        earliest = max(start - 65, earliest)
        offset = start + 110
        for p in points:
            frame = audio[p:p+n]
            expected = offset + p/16
            score, ms = match(frame, max(earliest, expected-125), min(end, expected+315))
            if score < .52:
                other, later = match(frame, earliest, end)
                if other > .94:
                    score, ms = other, later
            if score > .50:
                hit.append((p, ms))
                earliest = ms + 35
                if score > .90:
                    offset = ms - p/16
        result = dict(count=len(points), matches=len(hit), durationMs=round(len(audio)/16))
        if hit:
            result.update(headMs=hit[0][1], tailMs=hit[-1][1]+120,
                          missingStartMs=round((hit[0][0]-points[0])/16),
                          missingEndMs=round((points[-1]-hit[-1][0])/16))
        answers.append(result)
    pcm = tuple(samples(data[key]) for key in ("original", "uplink")) if "original" in data else None
    return dict(input=align(data["source"], data["received"], data["clock"], epoch, pcm),
                answers=answers, activity=activity)


if __name__ == "__main__":
    json.dump(verify(json.load(sys.stdin)), sys.stdout, allow_nan=False)
