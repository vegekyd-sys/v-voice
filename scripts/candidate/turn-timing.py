#!/usr/bin/env python3
"""Read private Voice day logs in place. Only anonymous counts and timings leave the process.

python3 scripts/candidate/turn-timing.py '/.../transcripts/2026-12*.jsonl'
Pass separate globs per environment in separate runs. Files must be in day order per directory.
"""
import glob
import json
import math
import sys
from collections import Counter
from pathlib import Path

MODELS = ('ultra', 'gpt-live-11', 'seedrealtime')


def percentiles(values):
    if not values:
        return {'n': 0}
    ordered = sorted(values)
    return {'n': len(values), **{f'p{p}Ms': ordered[math.ceil(p * len(ordered) / 100) - 1] for p in (50, 90)}}


def summarize(events):
    # Only completed calls with delivery diagnostics can contribute a timing.
    # A second final supersedes the first. Each reply's first packet is counted
    # once, even across a synthetic segment end. No words are retained.
    opened, closed = {}, {model: [] for model in MODELS}
    for e in events:
        k, kind, at = e.get('voiceSessionId'), e.get('type'), e.get('at')
        if not k or not isinstance(at, (int, float)):
            continue
        if kind == 'call.created' and e.get('provider') in closed:
            opened[k] = dict(provider=e['provider'], playing=False, finals=0, pending=None,
                             ids=set(), first=[], over=[], floor=[], outcomes=Counter(), gaps=[],
                             stats=False, under=None, starts=None, dry=0, prepared=0, withdrawn=0, pcm=[], final_pcm=[], input_pcm=[])
        c = opened.get(k)
        if not c:
            continue
        if kind == 'call.closed':
            closed[c['provider']].append(opened.pop(k))
        elif kind == 'client.playback-state':
            c['playing'] = bool(e.get('speaking'))
        elif kind == 'transcript' and e.get('role') == 'user' and e.get('final'):
            c['pending'] = None
            if not any(e.get(f) for f in ('own', 'wordless', 'playbackEcho')) and not str(e.get('turnId')).startswith('typed-'):
                c['finals'] += 1
                c['pending'] = (at, c['playing'])
        elif kind == 'audio.delivery' and e.get('phase') == 'first':
            rid = e.get('responseId')
            if not rid or rid in c['ids']:
                continue
            c['ids'].add(rid)
            if c['pending'] is not None:
                start, playing = c['pending']
                if at >= start:
                    c['over' if playing else 'first'].append(round(at - start))
                c['pending'] = None
        elif kind == 'audio.delivery' and e.get('phase') == 'gap' and e.get('elapsedMs', math.inf) <= 1600:
            c['gaps'].append(e['gapMs'])
        elif kind == 'floor.judged':
            if e.get('outcome') in ('cut', 'dropped', 'stale', 'fallback'):
                c['outcomes'][e['outcome']] += 1
            if isinstance(e.get('ms'), int):
                c['floor'].append(e['ms'])
        elif kind == 'client.playback-stats':
            c['stats'] = True
            for field, name in [('underflows', 'under'), ('burstStarts', 'starts'), ('burstUnderflows', 'dry')]:
                value = e.get('stats', {}).get(field)
                if isinstance(value, int) and value >= 0:
                    c[name] = max(c[name] or 0, value)
        elif kind == 'call.provider-status':
            # No inference from event adjacency: superseded ASR finals and
            # tool turns need not correspond one-to-one to audible replies.
            if e.get('stage') == 'ultra-turn' and type(e.get('finalToFirstPcmMs')) is int:
                c['final_pcm'].append(e['finalToFirstPcmMs'])
                if type(e.get('inputEndToFirstAudioMs')) is int:
                    c['input_pcm'].append(e['inputEndToFirstAudioMs'])
            if e.get('tailOverlap') is not True:
                continue
            if e.get('stage') == 'ultra-held-withdrawn':
                c['withdrawn'] += 1
            if e.get('stage') == 'ultra-turn' and isinstance(e.get('finalToFirstPcmMs'), int):
                c['pcm'].append(e['finalToFirstPcmMs'])
            c['prepared'] += e.get('piecesPrepared', 0)
    for model, calls in closed.items():
        timed = [c for c in calls if c['ids']]
        def series(name):
            return [v for c in calls for v in c[name]]
        yield model, dict(closed=len(calls), withNumberedAudio=len(timed), finals=sum(c['finals'] for c in timed),
                          finalToNextFirst=percentiles(series('first')), whilePlaying=percentiles(series('over')),
                          earlyGapMaxMs=max(series('gaps'), default=None), floorMs=percentiles(series('floor')),
                          outcomes=dict(sum((c['outcomes'] for c in calls), Counter())),
                          withStats=sum(c['stats'] for c in calls), withUnderflowCounter=sum(c['under'] is not None for c in calls),
                          observedDry=sum(bool(c['under']) for c in calls), withBurstCounter=sum(c['starts'] is not None for c in calls),
                          burstStarts=sum(c['starts'] or 0 for c in calls), burstUnderflows=sum(c['dry'] for c in calls),
                          **(dict(finalToFirstPcm=percentiles(series('final_pcm')),
                                  inputEndToFirstAudioEstimate=percentiles(series('input_pcm')),
                                  tailPcm=percentiles(series('pcm')), tailWithdrawals=sum(c['withdrawn'] for c in calls),
                                  heldPieces=sum(c['prepared'] for c in calls)) if model == 'ultra' else {}))


def read(patterns):
    files = sorted({Path(f) for pattern in patterns for f in glob.glob(pattern)})
    if not files:
        raise SystemExit('Expected one or more matching day logs')
    for path in files:
        with path.open(encoding='utf-8') as source:
            for line in source:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if isinstance(event, dict):
                    yield event


if __name__ == '__main__':
    print(json.dumps(dict(summarize(read(sys.argv[1:]))), sort_keys=True))
