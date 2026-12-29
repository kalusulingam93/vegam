"""Walks through Vegam on a connected (virtual) phone. Usage: phone.py APK PICTURE_PREFIX"""
import os, re, subprocess, sys, time
apk, out = sys.argv[1:]
os.makedirs(os.path.dirname(out), exist_ok=True)
def adb(*a): return subprocess.run(['adb', *a], capture_output=True, timeout=90).stdout
def sh(c): return adb('shell', c).decode('utf8', 'replace')
def shot(n): open(f'{out}-{n}.png', 'wb').write(adb('exec-out', 'screencap', '-p'))
def screen(): sh('uiautomator dump /sdcard/u.xml'); return sh('cat /sdcard/u.xml')
def find(text, wait=25):
    end = time.time() + wait
    while time.time() < end:
        for n in re.findall(r'<node [^>]*>', screen()):
            if re.search(r'(?:text|content-desc)="(?:' + text + ')"', n):
                x, y, z, w = map(int, re.search(r'bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"', n).groups())
                if z > x and w > y: return (x + z) // 2, (y + w) // 2
        time.sleep(1)
def tap(text, wait=25):
    p = find(text, wait); print('tap', text, p, flush=True)
    if p: sh(f'input tap {p[0]} {p[1]}'); time.sleep(2)
    return p
def alive(step):
    pid = sh('pidof app.vegam').strip(); crash = sh('logcat -d -b crash')
    print(step, 'pid', pid or 'NONE', flush=True)
    if not pid or 'app.vegam' in crash: print(crash[-4000:]); shot('crash'); sys.exit('CRASHED at ' + step)
print(subprocess.run(['adb', 'install', '-r', '-g', apk], capture_output=True, text=True).stdout)
sh('logcat -c'); sh('am start -W -n app.vegam/.MainActivity'); time.sleep(6)
print(sh('logcat -d | grep -iE "chromium|console|cr_|font|vegam" | tail -40'))
alive('open'); assert find('Receive.*'), 'no start page'; shot('1-start')
tap('Receive.*'); shot('2-receive'); alive('receive')
tap('Turn on hotspot'); time.sleep(20); shot('3-hotspot'); alive('hotspot')
print('hotspot on' if find('Hotspot is on', 3) else 'hotspot not on (a virtual phone may not have one)')
s = screen(); print([t for t in re.findall(r'text="([^"]+)"', s)][:40])
print(sh('dumpsys wifip2p | grep -iE "networkName|passphrase|frequency|isGroupOwner|mGroup" | head -12'))
for t in ('Turn off hotspot', 'Back'): tap(t, 4)
tap('Send'); shot('4-send'); tap('Scan to connect'); time.sleep(4); shot('5-scan'); alive('scan')
tap('[Bb]ack|BACK', 8); tap('Type the code instead', 8); shot('6-code'); alive('code')
sh('input text K4TM7Q2P'); tap('Connect', 6); time.sleep(12); shot('7-joining'); alive('join')
print('PHONE OK')
