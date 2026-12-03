#!/usr/bin/env python3
"""Build invented hand silhouettes and a moving portrait camera clip (no written digits)."""
from pathlib import Path
from random import Random
from io import BytesIO
import json
import subprocess
import sys
import tempfile

from PIL import Image, ImageDraw, ImageFilter

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)

def compact_variants(stem, im, item):
    for maximum in (1800, 2000, 2400, 4800, 9600, 19200, 38400, 76800, 81920):
        edge = min(640,round(256*(max(2400,maximum)/2400)**.5))
        while edge >= 64:
            for quality in (55, 42):
                image = BytesIO()
                im.resize((edge*3//4,edge),Image.Resampling.BILINEAR).save(image,format="JPEG",quality=quality)
                if image.tell() <= maximum:
                    break
            else:
                edge = int(edge*.75)
                continue
            file = f"{stem}-live-{maximum}.jpg"
            (out/file).write_bytes(image.getvalue())
            item[f"live-{maximum}"] = file
            break

manifest = out/"fixtures.json"
if "--variants-only" in sys.argv[2:]:
    fixtures = json.loads(manifest.read_text())
    for stem, item in fixtures["frames"].items():
        with Image.open(out/item["live"]) as im:
            compact_variants(stem, im, item)
    manifest.write_text(json.dumps(fixtures,separators=(",",":")))
    sys.exit()

rng = Random(20261204)
width, height = 480, 640
backdrop = Image.effect_noise((width, height), 34).convert("RGB")
wall = Image.new("RGB", backdrop.size, (150, 150, 131))
backdrop = Image.blend(wall, backdrop, .42)
draw = ImageDraw.Draw(backdrop)
for left in range(12, 480, 47):
    draw.line((left, 0, left + 16, height), fill=(104, 109, 96), width=4)
for i in range(55):
    left, top = rng.randrange(width), rng.randrange(height)
    draw.rectangle((left, top, left + 18, top + 9), fill=(123, 124, 111))

def draw_hand(count, x, y):
    im = backdrop.copy()
    fg = Image.new("RGBA", im.size)
    hand = ImageDraw.Draw(fg)
    skin = (236, 169, 124)
    border = (108, 60, 48)
    for pos, length in enumerate([178, 221, 193, 146]):
        left = 156 + pos * 39 + x
        if count > pos:
            box = (left, y + 320-length, left+36, y+385)
        else:
            box = (left, y + 300, left+36, y+351)
        hand.rounded_rectangle(box, radius=18, fill=skin, outline=border, width=3)
    if count == 5:
        hand.line([(x+161,y+391),(x+111,y+349),(x+89,y+286)], fill=border, width=39, joint="curve")
        hand.line([(x+161,y+391),(x+111,y+349),(x+89,y+286)], fill=skin, width=33, joint="curve")
        hand.ellipse((x+72,y+270,x+106,y+306), fill=skin)
    hand.rounded_rectangle((x+182,y+449,x+273,y+657),radius=34,fill=skin,outline=border,width=3)
    hand.rounded_rectangle((x+150,y+316,x+318,y+498),radius=49,fill=skin,outline=border,width=3)
    for left in (172, 216, 255):
        hand.arc((x+left,y+353,x+left+27,y+398),40,115, fill=(152,90,62), width=2)
    if count < 5:
        hand.rounded_rectangle((x+155,y+359,x+237,y+394),radius=17,fill=(226,150,109),outline=border,width=2)
    alpha = fg.getchannel("A").filter(ImageFilter.GaussianBlur(9))
    im.paste((74,65,51),(0,0,width,height),alpha)
    im.paste(fg,(0,0),fg)
    return im

for count in range(1, 6):
    draw_hand(count, 0, 0).save(out/f"hand-{count}.png")
backdrop.save(out/"empty.png")
for i in range(32):
    draw_hand(i//4%5+1, (i%8-4)*8, (i%4-2)*9).save(out/f"motion-{i:02d}.png")
subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-framerate", "4", "-i", str(out/"motion-%02d.png"),
                "-pix_fmt", "yuv420p", str(out/"motion.mp4")], check=True)
frames = {}
for path in sorted(out.glob("*.png")):
    im = Image.open(path)
    frames[path.stem] = item = {"signature": list(im.resize((16,16)).convert("L").get_flattened_data())}
    for name, edge, quality in (("live",640,55), ("detail",640,75), ("same",96,50)):
        file = f"{path.stem}-{name}.jpg"
        im.resize((edge*3//4,edge),Image.Resampling.BILINEAR).save(out/file,quality=quality)
        item[name] = file
    compact_variants(path.stem, im, item)
manifest.write_text(json.dumps({"frames":frames},separators=(",",":")))
with tempfile.TemporaryDirectory() as temp:
    fixtures = {
        "camera-conversation": "你好 V，我们在试镜头。请简单讲讲今天可以做什么，然后等我继续说话。",
        "camera-rule": "接下来我给你看手势。每次看到手势变化，数一下伸出来的手指，只读一个数字。没有新的手势就安静。",
    }
    for name, words in fixtures.items():
        wav = Path(temp)/f"{name}.aiff"
        subprocess.run(["say", "-v", "Tingting", "-r", "172", "-o", str(wav), words], check=True)
        subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(wav), "-f", "s16le",
                        "-ar", "24000", "-ac", "1", str(out/f"{name}.pcm")], check=True)
