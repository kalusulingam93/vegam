const { Wifi, nameFor, isCode, clean, profile } = require('../desktop/wifi.js'), assert = require('assert');
(async () => {
  assert.equal(nameFor('K4TM7Q2P'), nameFor(clean('k4tm 7q2p'))); assert.match(nameFor('K4TM7Q2P'), /^DIRECT-[A-Z0-9]{2}-Vegam$/); assert(isCode('K4TM7Q2P') && !isCode('K4TM7Q2') && !isCode('K4TM7Q2O')); assert(profile('a', 'b').includes('<keyMaterial>b<'));
  for (const platform of ['darwin', 'win32']) {
    let ip = ['192.168.1.9'], miss = 2, busy = true, moved = 0; const log = [];
    const exec = async (cmd, a) => {
      log.push(a.join(' '));
      if (a[0] === '-listallhardwareports') return { failed: false, text: 'Hardware Port: Ethernet\nDevice: en1\n\nHardware Port: Wi-Fi\nDevice: en0\nEthernet Address: x' };
      if (a[0] === '-setairportnetwork' || a[1] === 'connect') { if (miss-- > 0) return platform === 'darwin' ? { failed: false, text: 'Could not find network X.' } : { failed: true, text: '' }; ip = ['192.168.49.20']; }
      return { failed: false, text: '' };
    };
    const w = new Wifi({ changed() {}, moved: () => moved++, active: () => busy, exec, list: () => ip, platform, pause: () => new Promise((r) => setTimeout(r, 5)) });
    await w.start('nope'); assert.match(w.msg, /8 letters/); assert.equal(w.join, 'off');
    await w.start('k4tm 7q2p'); assert.equal(w.join, 'on'); assert.equal(moved, 1);
    ip = []; miss = 1; await new Promise((r) => setTimeout(r, 200)); assert.equal(w.join, 'on'); assert(moved >= 2); // dropped mid-transfer: joined again
    await w.leave(); assert.equal(w.join, 'off'); assert(log.some((x) => x.includes(platform === 'darwin' ? '-setairportpower en0 off' : 'wlan delete profile')));
    ip = []; miss = 99; await w.start('K4TM7Q2P'); assert.equal(w.join, 'off'); assert.match(w.msg, /Could not join by itself.*DIRECT-/);
    miss = 0; await w.start('K4TM7Q2P'); assert.equal(w.join, 'on'); busy = false; ip = []; await new Promise((r) => setTimeout(r, 100)); assert.equal(w.join, 'off'); // idle: lets go
  }
  console.log('ok joins, rejoins and leaves a hotspot', nameFor('K4TM7Q2P'));
})().catch((e) => { console.error(e); process.exit(1); });
