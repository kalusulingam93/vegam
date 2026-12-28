"""Makes every icon file from brand/icon.svg. Needs: pip install cairosvg"""
import re, cairosvg
svg = open('brand/icon.svg').read()
P = []
for tag in re.findall(r'<path ([^>]*)/>', svg):
    a = dict(re.findall(r'([\w-]+)="([^"]*)"', tag)); ty = re.search(r'translate\(0 (-?[\d.]+)\)', a.get('transform', 'translate(0 0)'))
    P.append((a['d'], a.get('fill', 'none'), a.get('stroke', 'none'), float(a.get('stroke-width', 0)), float(a.get('opacity', 1)), float(ty[1])))
white = next(i for i, p in enumerate(P) if '#ffffff' in p[1:3])
base = re.search(r'<rect width="512" height="512" fill="(#\w+)"', svg)[1]
first = next(i for i in range(white - 1, -1, -1) if P[i][1] != '#000000' and P[i][2] != '#000000') + 1
def vec(paths, rect=None, one=None, vp=768, off=128, dp=108):
    o = [f'<vector xmlns:android="http://schemas.android.com/apk/res/android" android:width="{dp}dp" android:height="{dp}dp" android:viewportWidth="{vp}" android:viewportHeight="{vp}">']
    if rect: o.append(f'<path android:pathData="M0 0H{vp}V{vp}H0z" android:fillColor="{rect}"/>')
    for d, f, s, w, op, ty in paths:
        f, s = (one if one and f != 'none' else f), (one if one and s != 'none' else s)
        x = f'<path android:pathData="{d}"'
        if f != 'none': x += f' android:fillColor="{f}"' + (f' android:fillAlpha="{op:g}"' if op < 1 else '')
        if s != 'none' and w: x += f' android:strokeColor="{s}"' + (f' android:strokeAlpha="{op:g}"' if op < 1 else '') + f' android:strokeWidth="{w:g}" android:strokeLineCap="round" android:strokeLineJoin="round"'
        o.append(f'<group android:translateX="{off:g}" android:translateY="{off + ty:g}">{x}/></group>')
    return '\n'.join(o) + '\n</vector>\n'
res = 'android/app/src/main/res/'
open(res + 'drawable/ic_bg.xml', 'w').write(vec(P[:first], base))
open(res + 'drawable/ic_fg.xml', 'w').write(vec(P[first:]))
# One-colour version: open ring, ticks and needle, for themed icons and the status bar.
import math
pt = lambda r, a: f'{256 + r * math.cos(math.radians(a)):.1f} {262 + r * math.sin(math.radians(a)):.1f}'
mono = [(f'M{pt(132, 135)}A132 132 0 1 1 {pt(132, 405)}', 'none', '#fff', 34, 1, 0), (f'M{pt(0, 0)}L{pt(84, -52)}', 'none', '#fff', 26, 1, 0), ('M228 262a28 28 0 1 1 56 0a28 28 0 1 1 -56 0z', '#fff', 'none', 0, 1, 0)]
open(res + 'drawable/ic_mono.xml', 'w').write(vec(mono, one='#FFFFFFFF'))
open(res + 'drawable/ic_note.xml', 'w').write(vec(mono, one='#FFFFFFFF', vp=360, off=-76, dp=24))
open(res + 'mipmap-anydpi-v26/ic_launcher.xml', 'w').write('''<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_bg"/>
    <foreground android:drawable="@drawable/ic_fg"/>
    <monochrome android:drawable="@drawable/ic_mono"/>
</adaptive-icon>
''')
# Mac icons sit inside a transparent margin (824 of 1024).
inner = svg.replace('<svg ', '<svg x="100" y="100" ', 1).replace('width="512" height="512">', 'width="824" height="824">', 1)
cairosvg.svg2png(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">{inner}</svg>'.encode(), write_to='desktop/build/icon.png')
cairosvg.svg2png(svg.encode(), write_to='ui/logo.png', output_width=256, output_height=256)
