#!/usr/bin/env python3
"""Build synthetic camera JPEGs for the App-media harness from the small-print card fixtures."""
from io import BytesIO
import json
from pathlib import Path
import shutil
import sys

from PIL import Image

source, target, generation = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
if generation not in ('vga', 'hd'):
    raise SystemExit('Usage: app-camera-readability.py <frame-readability-material dir> <out> vga|hd')
target.mkdir(parents=True, exist_ok=True, mode=0o700)
cases = json.loads((source/'manifest.json').read_text())
frames, cards = {}, []

def encode(image, edge, quality):
    data = BytesIO()
    output = image.copy()
    output.thumbnail((edge,edge), Image.Resampling.BICUBIC)
    output.save(data, 'JPEG', quality=quality)
    return data.getvalue()

def make(name, path):
    with Image.open(path) as master:
        with Image.open(BytesIO(encode(master, 640 if generation=='vga' else 1440, 80))) as native:
            capture=native.copy()
    files={'signature': list(capture.resize((16,16),Image.Resampling.BILINEAR).convert('L').get_flattened_data())}

    def save(kind,data):
        file=name+'-'+kind+'.jpg'
        (target/file).write_bytes(data)
        files[kind]=file

    save('detail',encode(capture,1280,75) if generation=='hd' else encode(capture,640,80))
    save('mid',encode(capture,960,80))
    save('live',encode(capture,640,55))
    save('same',encode(capture,96,50))
    for cap in (1800,2400,4800,9600,19200,38400,76800,81920):
        edge=min(640,round(256*(max(2400,cap)/2400)**.5))
        while edge>=64:
            output=encode(capture,edge,55)
            if len(output)>cap:
                output=encode(capture,edge,42)
            if len(output)<=cap:
                save('live-'+str(cap),output)
                break
            edge=int(edge*.75)
    frames[name]=files

make('empty',source/'room.jpg')
for case in [item for item in cases if item['variant']=='app-vga-q80' and item['file'].endswith(('-0.jpg','-1.jpg'))][:3]:
    name=case['file'].removeprefix('app-vga-q80-').removesuffix('.jpg')
    make(name,source/('master-'+name+'.jpg'))
    cards.append({'name':name,'code':case['code'],'phrase':case['phrase']})

shutil.copyfile(source/'ask24.pcm',target/'ask24.pcm')
(target/'fixtures.json').write_text(json.dumps({'frames':frames,'cards':cards},ensure_ascii=False)+'\n')
