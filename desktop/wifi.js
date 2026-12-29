'use strict';
// Joins the hotspot of a phone from inside Vegam, using the code that the phone shows.
const { execFile } = require('child_process');
const crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path');

const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const clean = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]/g, '');
const isCode = (s) => s.length === 8 && [...s].every((c) => LETTERS.includes(c));
// The network name that belongs to a code. The same rule is in Net.java.
const nameFor = (code) => { const h = crypto.createHash('sha256').update('vegam:' + code).digest(); return `DIRECT-${LETTERS[h[0] % 31]}${LETTERS[h[1] % 31]}-Vegam`; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args) => new Promise((ok) => execFile(cmd, args, { timeout: 30000, windowsHide: true }, (e, out, err) => ok({ failed: !!e, text: `${out || ''}${err || ''}` })));
const ips = () => Object.values(os.networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')).map((a) => a.address);

function profile(ssid, code) {
  return `<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">
  <name>${ssid}</name>
  <SSIDConfig><SSID><name>${ssid}</name></SSID><nonBroadcast>true</nonBroadcast></SSIDConfig>
  <connectionType>ESS</connectionType>
  <connectionMode>manual</connectionMode>
  <autoSwitch>false</autoSwitch>
  <MSM><security>
    <authEncryption><authentication>WPA2PSK</authentication><encryption>AES</encryption><useOneX>false</useOneX></authEncryption>
    <sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>${code}</keyMaterial></sharedKey>
  </security></MSM>
</WLANProfile>
`;
}

class Wifi {
  constructor({ changed, moved, active, exec = run, list = ips, platform = process.platform, pause = sleep }) {
    Object.assign(this, { changed, moved, active, exec, list, platform, pause, join: 'off', msg: '', code: '', turn: 0, own: '' });
  }
  state() { return { host: 'off', join: this.join, code: '', ssid: '', pass: '', msg: this.msg, wifi: true, tether: false }; }
  // The address this computer has on the phone's hotspot, or nothing.
  here(before) { return this.list().find((a) => a.startsWith('192.168.49.')) || this.list().find((a) => !before.has(a)); }

  async port() {
    const m = /Hardware Port: (?:Wi-Fi|AirPort)\s+Device: (\S+)/.exec((await this.exec('/usr/sbin/networksetup', ['-listallhardwareports'])).text);
    return m ? m[1] : null;
  }
  async connect(ssid, code) {
    if (this.platform === 'darwin') {
      const p = await this.port();
      if (!p) return false;
      await this.exec('/usr/sbin/networksetup', ['-setairportpower', p, 'on']);
      // This tool reports problems in words, not with an error number.
      const r = await this.exec('/usr/sbin/networksetup', ['-setairportnetwork', p, ssid, code]);
      return !r.failed && !/could not|failed|error|not a wi-fi/i.test(r.text);
    }
    if (this.platform === 'win32') {
      const f = path.join(os.tmpdir(), `vegam-${process.pid}.xml`);
      fs.writeFileSync(f, profile(ssid, code), { mode: 0o600 });
      try {
        if ((await this.exec('netsh', ['wlan', 'add', 'profile', `filename=${f}`, 'user=current'])).failed) return false;
      } finally { fs.rmSync(f, { force: true }); }
      return !(await this.exec('netsh', ['wlan', 'connect', `name=${ssid}`, `ssid=${ssid}`])).failed;
    }
    return false;
  }
  async start(text) {
    const code = clean(text);
    if (!isCode(code)) { this.msg = 'That code is not right. It has 8 letters and numbers. Look at the phone again.'; this.changed(); return; }
    if (this.join !== 'off') await this.leave();
    const mine = ++this.turn;
    this.code = code; this.join = 'joining'; this.msg = '';
    this.changed();
    if (await this.reach(mine, 6)) return;
    if (mine !== this.turn) return;
    const ssid = nameFor(code);
    this.join = 'off';
    this.msg = `Could not join by itself. Check that the phone shows this code. Or choose ${ssid} in the Wi-Fi list of this computer, with the password ${code}.`;
    this.changed();
  }
  async reach(mine, times) {
    const ssid = nameFor(this.code), before = new Set(this.list());
    for (let n = 0; n < times && mine === this.turn; n++) {
      if (n) await this.pause(3000);
      if (mine !== this.turn) return false;
      if (!await this.connect(ssid, this.code)) continue;
      for (let i = 0; i < 24 && mine === this.turn; i++) {
        const a = this.here(before);
        if (a) { this.own = a; this.join = 'on'; this.msg = ''; this.moved(); this.changed(); this.watch(mine); return true; }
        await this.pause(500);
      }
    }
    return false;
  }
  // If the connection drops while files move, join the same hotspot again. The transfer waits and goes on.
  async watch(mine) {
    for (let gone = 0; mine === this.turn;) {
      await this.pause(1500);
      if (mine !== this.turn) return;
      gone = this.list().includes(this.own) ? 0 : gone + 1;
      if (gone < 2) continue;
      if (!this.active()) { this.join = 'off'; this.moved(); this.changed(); return; }
      this.join = 'joining'; this.changed();
      if (!await this.reach(mine, 6) && mine === this.turn) { this.join = 'off'; this.msg = 'The phone’s hotspot is gone. Connect again and send again. It continues from there.'; this.changed(); }
      return;
    }
  }
  // Goes back to the usual Wi-Fi.
  async leave() {
    const was = this.join;
    this.turn++; this.join = 'off'; this.msg = '';
    if (was === 'off') return;
    this.changed();
    const ssid = nameFor(this.code);
    if (this.platform === 'darwin') {
      const p = await this.port();
      if (p) {
        await this.exec('/usr/sbin/networksetup', ['-removepreferredwirelessnetwork', p, ssid]);
        await this.exec('/usr/sbin/networksetup', ['-setairportpower', p, 'off']);
        await this.exec('/usr/sbin/networksetup', ['-setairportpower', p, 'on']);
      }
    }
    if (this.platform === 'win32') await this.exec('netsh', ['wlan', 'delete', 'profile', `name=${ssid}`]);
    this.moved(); this.changed();
  }
}
module.exports = { Wifi, nameFor, isCode, clean, profile };
