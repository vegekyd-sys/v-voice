#!/usr/bin/env python3
"""How much of each lesson reached the phone, in a regression-suite run (scripts/candidate/regression) or any run
directory of eval results with a score.json beside them. Run on V as root:

  sudo python3 lesson-heard.py <candidate name> <run dir>...

The suite counts a lesson by the service's own line (a host line with a source); a lesson the model reads itself
(trait scriptAsResult) has none. Here, as in lesson-delivery-report.py: for every explain_on_board call, the reading
is the longest answer begun between the call (less 1.5 s) and 4 s after its script was handed over; heard = its audio,
cut where an audio.clear retired it; against the script's length at about five characters a second. Prints numbers
only, one JSON line per lesson and one per echo level.
"""
import datetime, json, pathlib, re, statistics, sys

name, runs = sys.argv[1], sys.argv[2:]
root = pathlib.Path('/var/lib/v-voice-candidates') / name / 'transcripts'
letters = lambda text: ''.join(re.findall(r'[一-鿿\w]', text or ''))
iso = lambda value: value if isinstance(value, (int, float)) else datetime.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp() * 1000


def rows(pattern, calls):
    out = {call: [] for call in calls}
    for path in sorted(root.glob(pattern)):
        for raw in path.open():
            hit = next((call for call in calls if call in raw), None)
            if not hit:
                continue
            try:
                row = json.loads(raw)
            except ValueError:
                continue
            if row.get('voiceSessionId') == hit and isinstance(row.get('at'), (str, int, float)):
                row['ms'] = iso(row['at'])
                out[hit].append(row)
    return out


by_echo = {}
for run in runs:
    scores = json.load(open(pathlib.Path(run) / 'score.json'))
    calls = {s['voiceSessionId']: s for s in scores if s.get('voiceSessionId')}
    logs = {s['voiceSessionId']: json.load(open(pathlib.Path(run) / s['file'])) for s in scores if s.get('voiceSessionId')}
    audits, boards = rows('2*.jsonl', calls), rows('board-*.jsonl', calls)
    for call, score in calls.items():
        audit, board = sorted(audits[call], key=lambda r: r['ms']), sorted(boards[call], key=lambda r: r['ms'])
        spans = {}
        for r in audit:
            rid = r.get('responseId')
            if r.get('type') == 'audio.delivery' and rid:
                span = spans.setdefault(rid, {'id': rid, 'first': None, 'audioMs': 0})
                if r.get('phase') == 'first' and span['first'] is None: span['first'] = r['ms']
                if r.get('phase') != 'first': span['audioMs'] = max(span['audioMs'], r.get('audioMs') or 0)
        # The caller's lines (the suite's itinerary): a cut is put to the line being said, or ended within 6 s, as the
        # suite does (none: nobody was speaking, so V's own echo or nothing).
        result = logs[call]; steps = []
        for e in result.get('log') or []:
            if e.get('type') == 'itinerary.step' and e.get('voice'): steps.append({'voice': e['voice'], 'label': e.get('label') or 'question', 'at': result['startedWall'] + e['at'], 'end': None})
            if e.get('type') == 'voice.end':
                step = next((s for s in reversed(steps) if s['voice'] == e.get('voice') and s['end'] is None), None)
                if step: step['end'] = result['startedWall'] + e['at']
        for step in steps: step['end'] = step['end'] or step['at'] + 2000
        cause = lambda at: next((s['label'] for s in reversed(steps) if s['at'] <= at and s['end'] >= at - 6000), None)
        cleared = {r.get('retiredResponseId'): r for r in audit if r.get('type') == 'audio.clear' and r.get('retiredResponseId')}
        for c in [r for r in audit if r.get('type') == 'tool.call' and r.get('name') == 'explain_on_board']:
            handed = next((r['ms'] for r in audit if r.get('type') == 'tool.delivered' and r.get('callId') == c.get('callId') and r.get('status') == 'ok'), None)
            lesson = next((r for r in board if r.get('type') == 'board.lesson' and r.get('ok') and c['ms'] - 1000 <= r['ms'] <= c['ms'] + 60000), None)
            chars = len(letters(''.join(lesson.get('say') or []))) if lesson else 0
            entry = {'file': score['file'], 'echo': score['echo'], 'call': call[:8], 'scriptChars': chars}
            if handed is None or not chars:
                entry['outcome'] = 'no script'
            else:
                reading = max((s for s in spans.values() if s['first'] is not None and c['ms'] - 1500 <= s['first'] <= handed + 4000),
                              key=lambda s: s['audioMs'], default=None)
                if not reading:
                    entry['outcome'] = 'not read'
                    entry['heardShare'] = 0.0
                else:
                    clear = cleared.get(reading['id'])
                    heard = reading['audioMs'] if not clear else min(reading['audioMs'], clear['ms'] - reading['first'])
                    entry.update({'readingSec': round(reading['audioMs'] / 1000, 1), 'heardSec': round(heard / 1000, 1),
                                  'heardShare': round(min(1.0, heard / (chars / 5.0 * 1000)), 2),
                                  'cut': clear.get('reason') if clear and clear['ms'] - reading['first'] < reading['audioMs'] - 500 else None})
                    if entry['cut']: entry['cutAfter'] = cause(clear['ms'])
            print(json.dumps(entry, ensure_ascii=False))
            if 'heardShare' in entry:
                by_echo.setdefault(score['echo'], []).append(entry['heardShare'])
for echo, shares in sorted(by_echo.items()):
    print(json.dumps({'echo': echo, 'lessons': len(shares), 'heardOver90': sum(1 for s in shares if s >= 0.9), 'median': statistics.median(shares)}))
