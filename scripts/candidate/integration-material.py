#!/usr/bin/env python3
"""Make only invented inputs. Requires macOS say, ffmpeg and Pillow."""
import json
import pathlib
import subprocess
import sys
from PIL import Image, ImageDraw, ImageFont

target = pathlib.Path(sys.argv[1])
target.mkdir(parents=True, exist_ok=True)
prompts = {
    'q1': ('zh', '三加四等于几？只说答案。'),
    'q2': ('zh', '二加三等于几？只说答案。'),
    'q3': ('zh', '四加五等于几？只说答案。'),
    'q4': ('zh', '八减二等于几？只说答案。'),
    'zh': ('zh', '成熟的香蕉通常是什么颜色？请用一句话回答。'),
    'en': ('en', 'What color is the sky on a clear day? Please answer in one short sentence.'),
    'fr': ('fr', 'De quelle couleur est la neige ? Réponds en une phrase courte.'),
    'clock': ('zh', '现在北京时间几点？请实际调用查时间工具，只告诉我时间。'),
    'memory': ('en', 'Please use memory search for the exact invented code Teal Opal Labs six two nine. Report whether you have an exact match.'),
    'image': ('zh', '请实际生成一张图。一只青绿色的纸船在紫色的平静水面上。等图做好告诉我。'),
    'video': ('zh', '把刚才生成的那张图做成五秒视频，只让那只纸船轻轻往前漂。不用开相机。'),
    'camera': ('zh', '现在相机里的图形是什么颜色、什么形状？'),
    'photo': ('zh', '我刚发的照片里，左边有几个紫色三角形？'),
    'detail': ('zh', '请读相机画面中央的小字，逐个念出英文和数字。'),
    'code': ('zh', '请记住，这通话的暗号是松鼠七三九。现在简单复述一遍。'),
    'check': ('zh', '刚才这通话的暗号是什么？'),
    'rule': ('zh', '接下来我会给你看数字卡片。我换卡片时，你就主动只念出那个数字，不用等我说话。'),
    'long': ('zh', '请口头慢慢解释为什么海水有盐，按五个细节分别讲，至少讲半分钟。'),
    'stop': ('zh', 'V，停一下。'),
    'continue': ('zh', '继续你刚才关于海水为什么有盐的讲解，从断掉的地方接着讲。'),
    'aside1': ('aside', '小杨，你顺手把窗户关一下。'),
    'aside2': ('aside', '小杨，桌上的杯子拿给我。'),
    'aside3': ('aside', '小杨，你的书包在门口。'),
    'repeat': ('zh', '请按我说的朗读，不要加字。好的。好的。'),
    'repeat2': ('zh', '请只说一句，好的。'),
    'smoke': ('zh', '在一个虚构故事里，有两只企鹅走来，又来了一只。现在有几只企鹅？'),
}
voices = {'zh': 'Tingting', 'en': 'Samantha', 'fr': 'Thomas', 'aside': 'Sin-ji'}
for name, (lang, phrase) in prompts.items():
    tmp = target / (name + '.aiff')
    subprocess.run(['say', '-v', voices[lang], '-r', '177', '-o', str(tmp), phrase], check=True)
    filter_spec = 'silenceremove=start_periods=1:start_threshold=-46dB'
    if lang == 'aside':
        filter_spec += ',volume=0.65'
    subprocess.run(['ffmpeg','-loglevel','error','-y','-i',str(tmp),'-af',filter_spec,
                    '-ac','1','-ar','24000','-f','s16le',str(target / (name + '.pcm'))], check=True)
    tmp.unlink()
(target / 'prompts.json').write_text(json.dumps(prompts, ensure_ascii=False, indent=2))
for name in ('empty', 'digit1', 'digit2', 'digit3', 'digit4', 'camera', 'photo', 'detail', 'detail-live'):
    size = (1280, 960) if name.startswith('detail') else (640, 480)
    img = Image.new('RGB', size, '#eeeeee')
    draw = ImageDraw.Draw(img)
    if name.startswith('digit'):
        draw.text((320, 240), name[-1], fill='black', anchor='mm', font=ImageFont.truetype('Arial Bold.ttf', 320))
    if name == 'camera':
        draw.polygon([(320,60),(490,240),(320,420),(150,240)], fill='#13834c')
    if name == 'photo':
        for x,y in [(105,100),(105,300),(230,200)]:
            draw.polygon([(x,y-50),(x-50,y+50),(x+50,y+50)], fill='#7623ad')
        draw.ellipse((391,148,541,298), fill='#ff9640')
    if name.startswith('detail'):
        draw.rectangle([(216,240),(1064,720)], outline='#26334a', width=6)
        draw.text((640,480), 'NX7K', fill='black', anchor='mm', font=ImageFont.truetype('Arial Bold.ttf', 22))
    if name == 'detail-live':
        img.thumbnail((640,480), Image.Resampling.LANCZOS)
    img.save(target / (name + '.jpg'), quality=83)
