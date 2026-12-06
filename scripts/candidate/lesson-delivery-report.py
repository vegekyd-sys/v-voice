#!/usr/bin/env python3
"""What the service did in lesson-delivery-eval.mjs calls, from a Candidate's own audit. Run on V as root:

  sudo python3 lesson-delivery-report.py <candidate name> <result.json>...

Per call and step: explain_on_board calls (a lesson told twice), short lines before the script (a double "好，我讲讲"),
how much of the script V said and how closely (difflib over Han characters and letters), whether the page opened a
new scene, when V first spoke and when the lesson itself began, audio clears, what the provider and floor judge
reported. Prints JSON lines; the words compared are the synthetic call's own, kept here only as short excerpts.
"""
import datetime, difflib, json, pathlib, re, sys

name, results = sys.argv[1], sys.argv[2:]
root = pathlib.Path('/var/lib/v-voice-candidates') / name / 'transcripts'
letters = lambda text: ''.join(re.findall(r'[一-鿿\w]', text or ''))
# An audit row's time: epoch milliseconds, or an ISO string.
iso = lambda value: value if isinstance(value, (int, float)) else datetime.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp() * 1000


def lines(pattern, call):
    for path in sorted(root.glob(pattern)):
        for raw in path.open():
            if call not in raw:
                continue
            try:
                row = json.loads(raw)
            except ValueError:
                continue
            if row.get('voiceSessionId') == call:
                yield row


for path in results:
    run = json.load(open(path))
    call, wall, log = run['voiceSessionId'], run['startedWall'], run['log']
    if not call:
        print(json.dumps({'result': path, 'error': 'no call'}))
        continue
    timed = lambda rows: [dict(row, ms=iso(row['at']) - wall) for row in rows if isinstance(row.get('at'), (str, int, float))]
    audit, board = timed(lines('2*.jsonl', call)), timed(lines('board-*.jsonl', call))
    said = {e['step']: e['at'] for e in log if e['type'] == 'said'}
    order = [step for step in ['l1', 'last', 'l2', 'hm', 'l3', 'mid'] if step in said]
    # A step runs from the end of its words to the end of the next lesson's words (hm and mid are inside theirs).
    bounds = {'l1': ('l1', 'last'), 'last': ('last', 'l2'), 'l2': ('l2', 'l3'), 'l3': ('l3', None)}
    out = {'result': pathlib.Path(path).name, 'model': run['model'], 'echo': run['echoGain'], 'call': call[:8], 'steps': {}}
    for step, (start, stop) in bounds.items():
        if start not in said:
            continue
        begin, end = said[start], said.get(stop, float('inf')) if stop else float('inf')
        inside = lambda rows: [r for r in rows if begin - 1500 <= r['ms'] < end]
        events, drawn = inside(audit), inside(board)
        v = [r['text'] for r in events if r.get('type') == 'transcript' and r.get('role') == 'assistant' and r.get('final') and r.get('text')]
        calls = [r for r in events if r.get('type') == 'tool.call' and r.get('name') == 'explain_on_board']
        lessons = [r for r in drawn if r.get('type') == 'board.lesson']
        script = ''.join(lessons[0].get('say') or []) if lessons else ''
        spoken = ''.join(v)
        match = difflib.SequenceMatcher(None, letters(script), letters(spoken), autojunk=False) if script else None
        covered = sum(block.size for block in match.get_matching_blocks()) / max(1, len(letters(script))) if match else None
        starts = [e['at'] for e in log if e['type'] == 'audio.start' and begin < e['at'] < end]
        content = [at for at in starts if lessons and at >= lessons[0]['ms']]
        scenes = sum(1 for r in drawn if r.get('type') == 'board.run' for op in r.get('drawn') or [] if isinstance(op, dict) and op.get('op') == 'scene')
        # What of the lesson reached the phone. The text of a script is shown whole whatever happens, so it is measured
        # in audio: the answer that begins when the script is handed over (the service's own reading, or the model's),
        # heard = the audio generated for it, cut where an audio.clear retired it (playing starts with its first
        # packet and runs in real time). Against the script's length at about five characters a second.
        spans = {}
        for r in events:
            rid = r.get('responseId')
            if r.get('type') == 'audio.delivery' and rid:
                span = spans.setdefault(rid, {'id': rid, 'first': None, 'audioMs': 0, 'elapsedMs': None})
                if r.get('phase') == 'first' and span['first'] is None: span['first'] = r['ms']
                if r.get('phase') != 'first': span['audioMs'] = max(span['audioMs'], r.get('audioMs') or 0)
                if r.get('phase') in ('summary',): span['elapsedMs'] = r.get('elapsedMs')
        cleared = {r.get('retiredResponseId'): r for r in audit if r.get('type') == 'audio.clear' and r.get('retiredResponseId')}
        # (The reading is the longest answer begun between the lesson's call and a few seconds after its script was handed
        # over: the service's reading after a short "好，我讲讲", or the model's own answer, which may have begun with that
        # line before the call. Without a lesson call, V's first answer after the caller's words.)
        called = next((r['ms'] for r in events if r.get('type') == 'tool.call' and r.get('name') == 'explain_on_board'), None)
        handed = next((r['ms'] for r in events if r.get('type') == 'tool.delivered' and r.get('name') == 'explain_on_board' and r.get('status') == 'ok'), None)
        started = [v for v in spans.values() if v['first'] is not None]
        if called is not None and handed is not None:
            reading = max((v for v in started if called - 1500 <= v['first'] <= handed + 4000), key=lambda v: v['audioMs'], default=None)
        else:
            reading = min((v for v in started if v['first'] >= begin - 300), key=lambda v: v['first'], default=None)
        heard = cut = None
        if reading:
            clear = cleared.get(reading['id'])
            heard = reading['audioMs'] if not clear else min(reading['audioMs'], clear['ms'] - reading['first'])
            if clear and clear['ms'] - reading['first'] < reading['audioMs'] - 500:
                before = [(at, name) for name, at in said.items() if at <= clear['ms'] + 300]
                cut = {'reason': clear.get('reason'), 'afterStep': max(before)[1] if before else None,
                       'msAfterWords': round(clear['ms'] - max(before)[0]) if before else None}
        expected = len(letters(script)) / 5.0 * 1000 if script else None
        entry = {
            'lessonCalls': len(calls), 'duplicates': sum(1 for r in events if r.get('type') == 'lesson.duplicate'),
            'scripts': len(lessons), 'scriptChars': len(letters(script)),
            'shortLinesBeforeScript': sum(1 for r in events if r.get('type') == 'transcript' and r.get('role') == 'assistant' and r.get('final')
                                          and len(letters(r.get('text'))) <= 12 and (not lessons or r['ms'] <= lessons[0]['ms'] + 2500)),
            'spokenChars': len(letters(spoken)), 'scriptCovered': round(covered, 2) if covered is not None else None,
            'similarity': round(match.ratio(), 2) if match else None,
            'firstAudioMs': starts[0] - begin if starts else None, 'lessonAudioMs': content[0] - begin if content else None,
            'newScenes': scenes, 'boardOps': sum(r.get('ops') or 0 for r in drawn if r.get('type') == 'board.run'),
            'clears': sum(1 for e in log if e['type'] == 'audio.clear' and begin < e['at'] < end),
            'provider': sorted({r.get('stage') for r in events if r.get('type') == 'call.provider-status' and r.get('stage') in
                                ('script-read', 'host-resumed', 'caller-interrupted', 'cancel-unconfirmed', 'playback-echo', 'echo-reply-dropped', 'turn-unanswered')}),
            'floor': [r.get('outcome') or r.get('toV') for r in events if r.get('type') == 'floor.judged'],
            'readingAudioSec': round(reading['audioMs'] / 1000, 1) if reading else None,
            'generatedInSec': round(reading['elapsedMs'] / 1000, 1) if reading and reading['elapsedMs'] is not None else None,
            'heardSec': round(heard / 1000, 1) if heard is not None else None,
            'heardShare': round(min(1.0, heard / expected), 2) if heard is not None and expected else None, 'cut': cut,
            'v': [text[:60] for text in v][:8],
        }
        for inner in ('hm', 'mid'):
            if inner in said and begin < said[inner] < end:
                after = [r for r in events if r['ms'] >= said[inner] - 500]
                entry[inner] = {'callsAfter': sum(1 for r in after if r.get('type') == 'tool.call' and r.get('name') == 'explain_on_board'),
                                'audioAfterMs': [at - said[inner] for at in starts if at > said[inner]][:3],
                                'vAfter': [r['text'][:60] for r in after if r.get('type') == 'transcript' and r.get('role') == 'assistant' and r.get('final') and r.get('text')][:4]}
        out['steps'][step] = entry
    print(json.dumps(out, ensure_ascii=False))
