"""Call-local endpoint evidence from the unmodified 16 kHz microphone.

One window has anonymous, permutable channels. No embeddings, persistence,
network access or caller identity. No ASR or artificial silence enters here.
"""
import hashlib
import json
import sys
from pathlib import Path

import numpy as np

# sherpa-onnx-pyannote-segmentation-3-0, full precision.
MODEL = "220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079"
POWERSET = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1],
                     [1, 1, 0], [1, 0, 1], [0, 1, 1]], dtype=np.float32)
STEP_MS = 80
STEP = STEP_MS * 16
WINDOW = 96000
FRAME_MS = 270 / 16


def load(path):
    with Path(path).open("rb") as stream:
        weights = stream.read(6_000_000)
    if hashlib.sha256(weights).hexdigest() != MODEL:
        raise ValueError("Unknown segmentation model")
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    return ort.InferenceSession(weights, options, providers=["CPUExecutionProvider"])


def quieter_tail(signal, lag):
    # Compare both sides of the estimated stop. As the window advances,
    # keep measuring the same 800 ms of speech before it.
    cut = len(signal) - lag * 16
    after = np.mean(signal[cut:] ** 2)
    return after > 1e-5 and np.mean(signal[cut-12800:cut] ** 2) > 4 * after


def prior_voice(p, slot, end):
    """A different voice was clearly audible before this one took over."""
    before = slice(max(0, end-240), end-48)
    for j, other in enumerate(p.T):
        if j == slot or other[end-48:end].mean() > .35:
            continue
        if np.count_nonzero((other[before] > .60) & (p[before, slot] < .20)) >= 24:
            return True
    return False


def endings(p, signal):
    """Look for speech ending inside a still active microphone signal.

    p contains 3 anonymous speech probabilities per ~17 ms frame. The
    model can exchange channels on every inference. Never compare their
    indices across windows or use them as a speaker label.
    """
    # Use short-time power relative to this utterance, not an assumed
    # caller volume. Residual energy is only a reason to ask for a final.
    power = (signal[-32000:].reshape(-1, 320) ** 2).mean(axis=1)
    prior = np.partition(power[:70], 50)[50]
    tail = power[-28:]
    background = np.count_nonzero(tail > 1e-5) >= 8
    # A loud voice is sometimes still assigned to the much quieter
    # ongoing sound. Require a sustained decrease, including the last 80 ms.
    drop = prior > 7 * max(1e-8, np.partition(tail, 24)[24]) and tail[-4:].max() < prior / 3
    if not background and not drop:
        return
    gap = np.convolve(power[-44:], np.full(5, .2), 'valid').min() < min(prior / 16, 1e-4)
    now = p[-20:].mean(axis=0)
    fading = background and drop and now.max() < .55
    for slot, voice in enumerate(p.T):
        # During a sustained level drop the network may keep assigning
        # faint commentary to this same channel. Look back to its last
        # strong frame only when no channel is confidently continuing.
        if fading:
            strong = np.flatnonzero(voice > .60)
            if len(strong):
                end = int(strong[-1]) + 1
                lag = round((len(p) - end) * FRAME_MS + 28)
                if 400 <= lag <= 1000 and voice[end-35:end].mean() > .65:
                    yield lag
                    continue
        active = np.flatnonzero(voice > .5)
        if not len(active):
            continue
        end = int(active[-1]) + 1
        lag = round((len(p) - end) * FRAME_MS + 28)
        if lag > 1000:
            continue
        # A brief question may fill only the shorter window. Anchor both
        # to this voice's last frame. As silence grows, the same evidence
        # must remain available to each of the four observations.
        if max(voice[end-70:end].mean(), voice[end-35:end].mean()) < .60:
            continue
        # Residual music, or a different voice after a short acoustic gap.
        if background and now[slot] < .25 and lag >= 400 and (gap or now.max() < .25):
            yield lag
        # Speakers can alternate without a silent gap or a sustained
        # overlap. Only use the relative drop when this voice clearly
        # took over, faded out, and no track is confidently continuing.
        elif (background and lag >= 400 and now[slot] < .20 and now.max() < .50 and
              voice[end-48:end].mean() >= .80 and quieter_tail(signal, lag) and
              prior_voice(p, slot, end)):
            yield lag
        elif drop:
            # Demand evidence of an independent voice, both on its own
            # and continuing or overlapping. A lone quiet pause is native ASR's.
            other = np.max(np.delete(p, slot, axis=1), axis=1)
            solo = (other[:-75] > .6) & (voice[:-75] < .35)
            if np.count_nonzero(solo) < 24 or np.count_nonzero(other > .6) < 34:
                continue
            overlap = (voice > .5) & (other > .5)
            if np.count_nonzero(overlap) >= 10 or other[-20:].mean() > .25:
                yield max(480, lag)


def shared_ending(p, signal):
    """A whole overlap can end without ever producing a gap in the mix."""
    # Start collecting evidence three 80 ms steps before the 800 ms
    # minimum. A single confident window is never enough to force ASR.
    # Channel numbers need not survive from one window to the next.
    for i, voice in enumerate(p.T):
        if voice[-24:].mean() > .20:
            continue
        active = np.flatnonzero(voice > .5)
        if not len(active):
            continue
        end = int(active[-1]) + 1
        lag = round((len(p) - end) * FRAME_MS + 28)
        if not 560 <= lag <= 1000:
            continue
        together = voice[end-48:end] > .60
        for j, other in enumerate(p.T):
            if j == i or other[end:].mean() < .65 or other[-24:].mean() < .65:
                continue
            if np.count_nonzero(together & (other[end-48:end] > .60)) < 24:
                continue
            # Avoid triggering on a quiet neighbour taking a breath in
            # the middle of a louder caller's continuous speech.
            if quieter_tail(signal, lag):
                yield lag
            break


def confirm(previous, at, lags):
    # Four successive observations of the same ending, even if the
    # model changes channel numbers. A voice resuming clears its vote.
    current = {}
    for lag in lags:
        stop = at - lag
        current[stop] = min((start for end, start in previous.items()
                             if abs(end - stop) <= 2 * STEP_MS), default=at)
    return current, [at - end for end, start in current.items() if at - start >= 240]


def confirmed_endings(previous, at, p, signal):
    # Different acoustic evidence can agree on the same physical stop.
    # In particular, a continuous overlap can turn into a level drop.
    # Vote once per stop and window, never once per channel.
    usual = set(endings(p, signal))
    candidates = usual.union(shared_ending(p, signal))
    current, mature = confirm(previous, at, sorted(candidates))
    return current, [lag for lag in mature if lag in usual or lag >= 800]


def at_floor(p, signal, *, brief=False):
    """Measure silence in the mix. A brief gap needs corroboration by ASR."""
    power = (signal[-32000:].reshape(-1, 320) ** 2).mean(axis=1)
    tail = power[-12:] if brief else power[-16:]
    if tail[-3:].max() > 1e-5 or np.partition(tail, -2)[-2] > 1e-5:
        return False
    # Only the longer gap after overlap may stand on its own.
    if not brief and np.count_nonzero(np.sum(p > .60, axis=1) >= 2) < 12:
        return False
    speech = np.minimum(1, p.sum(axis=1))
    before = speech[-56:-20].mean()
    prior = np.partition(power[-64:-16], 36)[36]
    return (before >= .60 and speech[-6:].mean() <= min(.80, before * .92)
            and prior >= max(3e-5, tail.mean() * 14))


def overlapping_start(p, lag):
    """Locate a distinct voice that came and went over a continuous one."""
    begin = None
    for i, voice in enumerate(p.T):
        active = np.flatnonzero(voice > .5)
        if not len(active):
            continue
        end = active[-1]
        if abs((len(p) - 1 - end) * FRAME_MS + 28 - lag) > 2 * FRAME_MS:
            continue
        previous = np.flatnonzero(voice[:end] <= .5)
        start = (previous[-1] + 1) if len(previous) else 0
        if start < 24 or end - start < 24 or end + 20 >= len(p):
            continue
        if voice[start-24:start].mean() > .25 or voice[-20:].mean() > .25:
            continue
        continuous = [u for j, u in enumerate(p.T) if i != j and u[start-24:start].mean() > .7 and
                      u[start:end+1].mean() > .7 and u[-20:].mean() > .7]
        if len(continuous) != 1 or voice[start:end+1].mean() < .7:
            continue
        if begin is not None:
            return None
        begin = round((len(p) - 1 - start) * FRAME_MS + 28)
    return begin


def single_voice_ms(p):
    """Duration of one still-speaking voice, within this window only."""
    # About 200 ms per block. The last three blocks must be unambiguous.
    # A brief dip in confidence can lie inside the span, but never a
    # silence, another dominant voice, or a stretch of simultaneous speech.
    blocks = p[-288:].reshape(-1, 12, 3).mean(axis=1)
    recent = blocks[-3:].mean(axis=0)
    lead = recent.argmax()
    if recent[lead] < .80:
        return 0
    other = np.delete(blocks, lead, axis=1).max(axis=1)
    count = 0
    for keep in ((blocks[:, lead] > .36) & (other < .25))[::-1]:
        if not keep:
            break
        count += 1
    return round(count * 12 * FRAME_MS)


def simultaneous(probs):
    # The last three powerset classes explicitly represent pairs of
    # simultaneous voices. Alternating solo speakers cannot add up to a
    # pair, even if the model swaps its channel numbers between windows.
    pair = probs[-18:, 4:].sum(axis=1)
    return bool(pair.mean() >= .55 and np.count_nonzero(pair >= .50) >= 12)


def stream(net, source, dest):
    ring = np.zeros(WINDOW, dtype=np.float32)
    elapsed, previous, prior_pair = 0, {}, False
    while True:
        chunk = source.read(STEP * 2)
        if len(chunk) < STEP * 2:
            return
        ring[:-STEP] = ring[STEP:]
        ring[-STEP:] = np.frombuffer(chunk, dtype="<i2") / 32768
        elapsed += STEP_MS
        edges = []
        span = 0
        pair = False
        if elapsed >= 1200 and np.max(np.abs(ring[-18000:])) > .001:
            log_probs = net.run(None, {"x": ring[None, None, :]})[0][0]
            probs = np.exp(log_probs)
            pair = simultaneous(probs)
            p = probs @ POWERSET
            span = min(elapsed, single_voice_ms(p))
            previous, mature = confirmed_endings(previous, elapsed, p, ring)
            if at_floor(p, ring):
                edges.append(320)
            else:
                for lag in mature:
                    start = overlapping_start(p, lag)
                    edges.append([lag, start] if start is not None else lag)
                if not edges and at_floor(p, ring, brief=True):
                    edges.append(240)
        else:
            previous = {}
        # Acknowledge every block so the caller can discard a stale result.
        row = [elapsed, edges]
        if pair and prior_pair:
            row.extend((0, True))
        elif span:
            row.append(span)
        prior_pair = pair
        dest.write(json.dumps(row, separators=(",", ":")) + "\n")
        dest.flush()


if __name__ == "__main__":
    stream(load(sys.argv[1]), sys.stdin.buffer, sys.stdout)
