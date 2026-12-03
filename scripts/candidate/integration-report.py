#!/usr/bin/env python3
"""Summarize synthetic Candidate evidence without crossing out of its directory."""
from collections import defaultdict
import datetime as dt
import html
import json
from pathlib import Path
import re
import sys
import wave

root = Path(sys.argv[1])
eval_dir = root / 'eval'
runs = {}
for file in sorted(eval_dir.glob('*.json')):
    value = json.loads(file.read_text())
    if 'cases' in value:
        runs[value['tag']] = value

sessions = {sid for run in runs.values() for sid in run['sessions']}
events_by_session = defaultdict(list)
audit_types = {
    'call.entry', 'call.closed', 'call.media', 'call.audio', 'call.resumed', 'call.proactive',
    'call.provider-status', 'tool.call', 'tool.delivered', 'tool.search-metrics', 'tool.media-cli',
    'audio.delivery', 'audio.clear', 'response.done', 'board.asset', 'board.asset-shown',
    'call.live-frame', 'input.playback-echo', 'input.playback-echo-reply', 'provider.event',
}
audit_keys = {
    'at', 'type', 'sequence', 'voiceSessionId', 'provider', 'model', 'stage', 'phase',
    'terminal', 'name', 'callId', 'status', 'reason', 'why', 'kind', 'state', 'on',
    'exitCode', 'ms', 'gatewayMs', 'toolMs', 'ackMs', 'shown', 'shownMs', 'bytes',
    'responseId', 'audioMs', 'packets', 'use', 'sharp', 'lapsed', 'elapsedMs',
    'providerEventType', 'retiredResponseId', 'heldMs', 'code',
}
for file in sorted((root/'transcripts').glob('*.jsonl')):
    for index, line in enumerate(file.open(), 1):
        event = json.loads(line)
        if event.get('voiceSessionId') in sessions and event.get('type') in audit_types:
            record = {k:event[k] for k in audit_keys if k in event}
            record['file'] = 'transcripts/'+file.name
            record['line'] = index
            events_by_session[event['voiceSessionId']].append(record)
(eval_dir/'integration-audit.json').write_text(json.dumps(events_by_session, ensure_ascii=False, indent=2))

def timestamp(value):
    if isinstance(value, (int, float)):
        return round(value if value>=1_000_000_000_000 else value*1000)
    return round(dt.datetime.fromisoformat(value.replace('Z','+00:00')).timestamp()*1000)

def pcm_ms(file):
    with wave.open(str(file), 'rb') as clip:
        return round(clip.getnframes()*1000/clip.getframerate())

def text(row):
    return ' '.join(row['answers'])

clips = []
summary = {}
for tag, run in runs.items():
    calls = [e for sid in run['sessions'] for e in events_by_session[sid]]
    audit = sorted((e for e in calls if e.get('at')), key=lambda e: timestamp(e['at']))
    case_rows = []
    for index, case in enumerate(run['cases']):
        start, stop = case['start'], run['cases'][index+1]['start'] if index+1<len(run['cases']) else 240000
        zero = case['end'] if case['end'] is not None else start
        case_audit = [e for e in audit if start<=timestamp(e['at'])-run['startedWall']<stop]
        tools = []
        for event in (e for e in case_audit if e['type']=='tool.call'):
            sent = timestamp(event['at'])-run['startedWall']
            matching = [e for e in audit if e.get('callId')==event.get('callId') and e['voiceSessionId']==event['voiceSessionId']]
            delivered = next((e for e in matching if e['type']=='tool.delivered'),None)
            received = timestamp(delivered['at'])-run['startedWall'] if delivered else None
            first = next((c['at'] for c in case['chunks'] if received is not None and c['at']>=received),None)
            before_reply = [r for r in case['rows'] if r['role']=='assistant' and r['complete']
                            and (received is None or r['at']<received)]
            tools.append(dict(name=event.get('name'),callMs=sent-zero,executionMs=received-sent if received is not None else None,
                              resultToAudioMs=first-received if first is not None else None, status=delivered.get('status') if delivered else None,
                              callLine=event['line'],deliveredLine=delivered['line'] if delivered else None, transcript=event['file'],
                              preResultRows=len({r['id'] for r in before_reply}),
                              media=[dict(phase=m.get('phase'),line=m['line'],ms=m.get('ms'),shown=m.get('shown'))
                                     for m in matching if m['type']=='tool.media-cli']))
        first_pcm = case['firstAudioMs']
        row = dict(name=case['name'],firstMs=first_pcm-zero if first_pcm is not None else None,
                   audioMs=round(case['audioMs']),captionRows=len({r['id'] for r in case['rows'] if r['complete'] and r['role']=='assistant'}),
                   stopToClearMs=[ms-zero for ms in case['clears']],startToClearMs=[ms-start for ms in case['clears']],tools=tools)
        # The memory query is synthetic, but its storage may include unrelated actual facts. Only timing and status enter summaries.
        if case['name']!='memory':
            row['answers'] = case['answers']
            row['user'] = [r['text'] for r in case['rows'] if r['complete'] and r['role']=='user']
        if case.get('clip'):
            row['clip']=case['clip']
            row['clipMs']=pcm_ms(eval_dir/case['clip'])
            if run['suite']=='language':
                clips.append((run['model'],case['name'],case['clip'],row['clipMs'],text(case)))
        case_rows.append(row)
    summary[tag] = dict(cases=case_rows,reservations=len(run['sessions']),peakQueue=run['peakQueue'],shedFrames=run['shedFrames'],failure=run.get('failure'),
                        events=[e for e in run['events'] if e['type'] in {
                            'dial','ready','socket.closed','link.cut','switch.playback-before','switch.request','switch.result',
                            'asset.state','asset.bytes','video.skipped','interrupt.target','audio.clear','playback.release',
                            'frame','heartbeat','revision-gap'}],
                        provider=[e for e in audit if e['type'] in {'call.closed','call.proactive','call.resumed'} or
                                  e['type']=='call.provider-status' and e.get('stage') in {
                                      'session-resumed','resume-rejected','proactive-switch','proactive-switched',
                                      'proactivity-switch-failed','context-dropped','frame-yield'}])
(eval_dir/'integration-metrics.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2))

sections = []
for language, label in [('zh','中文'),('en','英语'),('fr','法语')]:
    snippets = []
    for model, lang, clip, duration, response in clips:
        if lang==language:
            snippets.append(f'<td><strong>{html.escape(model)}</strong> · {duration} ms<br>'
                            f'<audio controls preload="none" src="{html.escape(clip)}"></audio>'
                            f'<p>{html.escape(response)}</p></td>')
    if snippets:
        sections.append(f'<h2>{label}</h2><table><tr>{"".join(snippets)}</tr></table>')
(eval_dir/'listen.html').write_text('''<!doctype html><html lang="zh"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>候选通话三语试听</title><style>
body{max-width:880px;margin:2rem auto;padding:0 1rem;font:1rem system-ui}table{width:100%}td{width:50%;vertical-align:top;padding:.75rem}audio{width:100%}
</style><h1>候选通话三语试听</h1><p>两列使用同一编造问题，片段来自候选 App Opus 回包。口音请试听判断。</p>'''
+ '\n'.join(sections) + '</html>\n')
print(json.dumps({'runs':len(runs),'reservations':sum(len(r['sessions']) for r in runs.values()),'languageClips':len(clips)}))
