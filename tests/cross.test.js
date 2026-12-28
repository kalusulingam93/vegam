// Desktop engine <-> Android engine, over a real socket. Usage: node cross.test.js CLASSPATH
const { Engine, collect } = require('../desktop/engine.js');
const { spawn } = require('child_process'); const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), assert = require('assert');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vegamx-')); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 15000) => { const e = Date.now() + ms; while (!f()) { if (Date.now() > e) throw new Error('timeout ' + f); await sleep(20); } };
const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
// Makes the desktop's disk slow on demand, so there is time to cut the connection mid-way.
let slow = false; const realOpen = fs.promises.open;
fs.promises.open = async (...a) => { const h = await realOpen.apply(fs.promises, a); for (const m of ['read', 'write']) { const f = h[m].bind(h); h[m] = async (...x) => { if (slow) await sleep(6); return f(...x); }; } return h; };
(async () => {
  const D = new Engine({ id: 'd', name: 'PC', os: 'windows', saveDir: path.join(tmp, 'd') }); await D.start();
  let J = {};
  const start = (x = []) => {
    const c = spawn('java', [...x, '-Dfile.encoding=UTF-8', '-cp', process.argv[2], 'app.vegam.core.Peer', path.join(tmp, 'j')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, LC_ALL: 'C.UTF-8', JAVA_TOOL_OPTIONS: '' } });
    let buf = ''; c.stdout.setEncoding('utf8'); c.stdout.on('data', (d) => { buf += d; const l = buf.split('\n'); buf = l.pop(); for (const x of l) if (x[0] === '{') J = JSON.parse(x); });
    global.child = c; return c;
  };
  const j = start();
  const cmd = (...c) => j.stdin.write(c.join('\t') + '\n');
  await until(() => D.peers.has('j') && J.peers && J.peers.some((p) => p.id === 'd')); console.log('ok discovery both ways');
  const dir = path.join(tmp, 'Album'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'படம்.jpg'), 'x'.repeat(1234)); fs.writeFileSync(path.join(dir, 'empty'), '');
  const big = path.join(tmp, 'video.mp4'); const fd = fs.openSync(big, 'w'); const b = crypto.randomBytes(8 << 20); for (let i = 0; i < 64; i++) fs.writeSync(fd, b); fs.writeSync(fd, 'odd'); fs.closeSync(fd);
  const files = await collect([dir, big]);
  let p = D.sendToPeer('j', files); await until(() => J.offer); const c1 = J.offer.code; assert(!J.offer.trusted && !J.offer.names.length); cmd('yes'); await sleep(400); assert.equal(D.transfers[0].bytes, 0); assert.equal(D.transfers[0].code, c1); D.confirm(D.transfers[0].id); let t = await p;
  assert.equal(t.status, 'done', t.error); assert.equal(t.code, c1); assert.equal(hash(path.join(tmp, 'j/video.mp4')), hash(big));
  assert.equal(fs.statSync(path.join(tmp, 'j/Album/படம்.jpg')).size, 1234); assert(fs.existsSync(path.join(tmp, 'j/Album/empty')));
  console.log('ok desktop -> android', (t.speed / 1e6).toFixed(0), 'MB/s on one machine, codes match', c1);
  cmd('send', 'd', big); await until(() => D.offers[0]); assert(D.offers[0].view.trusted && D.offers[0].view.names[0] === 'video.mp4' && !D.offers[0].view.code);
  D.answer(D.offers[0].view.id, true); await until(() => J.transfers[0].status === 'done'); assert.equal(hash(path.join(D.saveDir, 'video.mp4')), hash(big));
  console.log('ok android -> desktop', (J.transfers[0].speed / 1e6).toFixed(0), 'MB/s');
  p = D.sendToPeer('j', files); await until(() => J.offer); cmd('no'); assert.equal((await p).status, 'declined');
  cmd('send', 'd', big); await until(() => D.offers[0]); D.answer(D.offers[0].view.id, false); await until(() => J.transfers[0].dir === 'send' && J.transfers[0].status === 'declined'); console.log('ok decline both ways');
  p = D.sendToPeer('j', files); await until(() => J.offer); D.cancel(D.transfers[0].id); await p; await until(() => !J.offer);
  cmd('send', 'd', big); await until(() => D.offers[0]); cmd('cancel'); await until(() => !D.offers[0]); console.log('ok cancel while waiting both ways');
  p = D.sendToPeer('j', files); await until(() => J.offer); cmd('yes'); await until(() => J.transfers[0].dir === 'receive' && J.transfers[0].status === 'active'); await until(() => J.transfers[0].bytes > 3e6); cmd('cancel'); assert.equal((await p).status, 'cancelled'); await sleep(300);
  assert(!fs.readdirSync(path.join(tmp, 'j')).some((f) => f.endsWith('.part'))); console.log('ok cancel mid-way');
  cmd('send', 'd', big); await until(() => D.offers[0]); D.answer(D.offers[0].view.id, true); await until(() => J.transfers[0].status === 'active' && J.transfers[0].bytes > 3e6); cmd('cancel'); await until(() => D.transfers[0].status === 'cancelled'); await sleep(200);
  assert(!fs.readdirSync(D.saveDir).some((f) => f.endsWith('.part'))); console.log('ok android cancels its own send');

  // The connection drops in each direction; both must finish without a second question.
  slow = true; let asked = 0; const mp3 = path.join(tmp, 'resume.bin'); fs.copyFileSync(big, mp3); const rf = await collect([dir, mp3]);
  p = D.sendToPeer('j', rf); await until(() => J.offer); cmd('yes');
  for (const at of [60e6, 250e6]) { await until(() => J.transfers[0].status === 'active' && J.transfers[0].bytes > at); D.transfers[0].link.sock.destroy(); await until(() => D.transfers[0].status === 'paused'); assert(!J.offer); }
  t = await p; assert.equal(t.status, 'done', t.error); assert.equal(hash(path.join(tmp, 'j/resume.bin')), hash(big)); assert(t._moved < t.total + 40e6); console.log('ok desktop -> android continues by itself, extra', ((t._moved - t.total) / 1e6).toFixed(1), 'MB');
  D.on('offer', () => asked++); cmd('send', 'd', mp3); await until(() => D.offers[0]); D.answer(D.offers[0].view.id, true);
  for (const at of [60e6, 250e6]) { await until(() => D.transfers[0].status === 'active' && D.transfers[0].bytes > at); D.transfers[0].link.sock.destroy(); await until(() => D.transfers[0].status === 'paused'); }
  await until(() => J.transfers[0].dir === 'send' && J.transfers[0].status === 'done', 30000); assert.equal(asked, 1); assert.equal(hash(path.join(D.saveDir, 'resume.bin')), hash(big)); console.log('ok android -> desktop continues by itself');

  slow = false;
  // One-way block: direct connections fail, so each side must ask the other to connect instead.
  const pj = D.peers.get('j').port, real = D.dial.bind(D); D.dial = (a, port, ms, t) => (port === pj ? Promise.resolve({ code: 'EHOSTUNREACH' }) : real(a, port, ms, t));
  p = D.sendToPeer('j', files); await until(() => J.offer); assert(J.offer.trusted); cmd('yes'); t = await p; assert.equal(t.status, 'done', t.error); D.dial = real; console.log('ok desktop -> android when desktop cannot connect out');
 
  const dead = require('net').createServer((s) => {}); await new Promise((r) => dead.listen(0, r)); const deadPort = dead.address().port; await new Promise((r) => dead.close(r));
  // On one machine only the newest listener gets direct UDP messages, hence a second desktop engine here.
  const E = new Engine({ id: 'e', name: 'PC2', os: 'windows', saveDir: path.join(tmp, 'e') }); await E.start(); E.port = deadPort; E.tick();
  await until(() => J.peers.some((x) => x.id === 'e')); await sleep(3000);
  // First time with PC2: the phone must say yes to the code before anything leaves it.
  cmd('send', 'e', big); await until(() => E.offers[0], 20000); await until(() => J.transfers[0].confirm); assert.equal(J.transfers[0].code, E.offers[0].view.code); E.answer(E.offers[0].view.id, true); await sleep(500); assert.equal(J.transfers[0].bytes, 0); assert.equal(E.transfers[0].status, 'checking'); cmd('confirm'); await until(() => J.transfers[0].peer === 'PC2' && J.transfers[0].status === 'done', 20000);
  assert.equal(hash(path.join(E.saveDir, 'video.mp4')), hash(big)); await E.stop(); console.log('ok android -> desktop when android cannot connect out');
  // Trust is by key: a device that was forgotten on one side is asked about again, with a warning on the other.
  D.forget('j'); cmd('send', 'd', big); await until(() => D.offers[0]); assert(!D.offers[0].view.trusted && !D.offers[0].view.names.length); await until(() => J.transfers[0].confirm && J.transfers[0].warn); D.answer(D.offers[0].view.id, true); await sleep(300); cmd('cancel'); await until(() => D.transfers[0].status === 'cancelled'); assert(!D.pairs.j);
  cmd('send', 'd', big); await until(() => D.offers[0]); D.answer(D.offers[0].view.id, true); await until(() => J.transfers[0].confirm); cmd('confirm'); await until(() => J.transfers[0].status === 'done'); assert(D.pairs.j); console.log('ok forgotten device must be confirmed again');
  D.freeSpace = async () => 51e6; cmd('send', 'd', big); await until(() => J.transfers[0].status === 'failed'); assert.match(J.transfers[0].error, /Not enough free space on PC. It has 1.0 MB free and this needs 537 MB/); delete D.freeSpace; console.log('ok space check:', J.transfers[0].error);
  D.dial = async () => ({ code: 'EHOSTUNREACH' }); D.udpSend = () => {}; t = await D.sendToPeer('j', files); assert.equal(t.status, 'failed'); console.log('ok clear error:', t.error); delete D.udpSend; D.dial = real;
  // Phone app closed mid-way, then opened again.
  slow = true; const f5 = path.join(tmp, 'again.bin'); fs.copyFileSync(big, f5); p = D.sendToPeer('j', await collect([f5])); await until(() => J.offer); cmd('yes'); await until(() => J.transfers[0].status === 'active' && J.transfers[0].bytes > 100e6); cmd('quit'); await until(() => !D.peers.has('j') || j.exitCode !== null); await until(() => j.exitCode !== null); J = {};
  const j2 = start(['-Dfree=60000000000']); await until(() => J.offer, 30000); assert(J.offer.have > 90e6, 'have ' + J.offer.have); j2.stdin.write('yes\n'); t = await p; assert.equal(t.status, 'done', t.error); assert.equal(hash(path.join(tmp, 'j/again.bin')), hash(big)); console.log('ok continues after the phone app restarts, already had', (J.transfers[0].total / 1e6).toFixed(0), 'MB file');
  j2.stdin.write('quit\n'); await until(() => !D.peers.has('j')); J = {};
  const j3 = start(['-Dfree=60000000']); await until(() => D.peers.has('j') && J.peers); t = await D.sendToPeer('j', files); assert.equal(t.status, 'failed'); assert.match(t.error, /Not enough free space on Phone. It has 10 MB free/); console.log('ok space check on the phone');
  j3.stdin.write('quit\n'); await until(() => !D.peers.has('j')); console.log('ok bye'); await D.stop(); fs.rmSync(tmp, { recursive: true }); console.log('ALL OK'); process.exit(0);
})().catch((e) => { console.error(e); if (global.child) global.child.kill('SIGKILL'); process.exit(1); });
