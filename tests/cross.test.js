// Desktop engine <-> Android engine, over a real socket. Usage: node cross.test.js CLASSPATH
const { Engine, collect } = require('../desktop/engine.js');
const { spawn } = require('child_process'); const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), assert = require('assert');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vegamx-')); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 15000) => { const e = Date.now() + ms; while (!f()) { if (Date.now() > e) throw new Error('timeout ' + f); await sleep(20); } };
const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
(async () => {
  const D = new Engine({ id: 'd', name: 'PC', os: 'windows', saveDir: path.join(tmp, 'd') }); await D.start();
  const j = spawn('java', ['-Dfile.encoding=UTF-8', '-cp', process.argv[2], 'app.vegam.core.Peer', path.join(tmp, 'j')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, LC_ALL: 'C.UTF-8', JAVA_TOOL_OPTIONS: '' } });
  global.child = j;
  let J = {}, buf = ''; j.stdout.setEncoding('utf8'); j.stdout.on('data', (d) => { buf += d; const l = buf.split('\n'); buf = l.pop(); for (const x of l) if (x[0] === '{') J = JSON.parse(x); });
  const cmd = (...c) => j.stdin.write(c.join('\t') + '\n');
  await until(() => D.peers.has('j') && J.peers && J.peers.some((p) => p.id === 'd')); console.log('ok discovery both ways');
  const dir = path.join(tmp, 'Album'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'படம்.jpg'), 'x'.repeat(1234)); fs.writeFileSync(path.join(dir, 'empty'), '');
  const big = path.join(tmp, 'video.mp4'); const fd = fs.openSync(big, 'w'); const b = crypto.randomBytes(8 << 20); for (let i = 0; i < 64; i++) fs.writeSync(fd, b); fs.writeSync(fd, 'odd'); fs.closeSync(fd);
  const files = await collect([dir, big]);
  let p = D.sendToPeer('j', files); await until(() => J.offer); const c1 = J.offer.code; cmd('yes'); let t = await p;
  assert.equal(t.status, 'done', t.error); assert.equal(t.code, c1); assert.equal(hash(path.join(tmp, 'j/video.mp4')), hash(big));
  assert.equal(fs.statSync(path.join(tmp, 'j/Album/படம்.jpg')).size, 1234); assert(fs.existsSync(path.join(tmp, 'j/Album/empty')));
  console.log('ok desktop -> android', (t.speed / 1e6).toFixed(0), 'MB/s on one machine, codes match', c1);
  cmd('send', 'd', big); await until(() => D.offer); const c2 = D.offer.view.code; await until(() => J.transfers[0].dir === 'send' && J.transfers[0].code); assert.equal(J.transfers[0].code, c2);
  D.answer(D.offer.view.id, true); await until(() => J.transfers[0].status === 'done'); assert.equal(hash(path.join(D.saveDir, 'video.mp4')), hash(big));
  console.log('ok android -> desktop', (J.transfers[0].speed / 1e6).toFixed(0), 'MB/s');
  p = D.sendToPeer('j', files); await until(() => J.offer); cmd('no'); assert.equal((await p).status, 'declined');
  cmd('send', 'd', big); await until(() => D.offer); D.answer(D.offer.view.id, false); await until(() => J.transfers[0].dir === 'send' && J.transfers[0].status === 'declined'); console.log('ok decline both ways');
  p = D.sendToPeer('j', files); await until(() => J.offer); D.cancel(D.transfers[0].id); await p; await until(() => !J.offer);
  cmd('send', 'd', big); await until(() => D.offer); cmd('cancel'); await until(() => !D.offer); console.log('ok cancel while waiting both ways');
  p = D.sendToPeer('j', files); await until(() => J.offer); cmd('yes'); await until(() => J.transfers[0].dir === 'receive' && J.transfers[0].status === 'active'); cmd('cancel'); assert.equal((await p).status, 'failed'); await sleep(300);
  assert(!fs.readdirSync(path.join(tmp, 'j')).some((f) => f.endsWith('.part'))); console.log('ok cancel mid-way');
  // One-way block: direct connections fail, so each side must ask the other to connect instead.
  const pj = D.peers.get('j').port, real = D.dial.bind(D); D.dial = (a, port, ms, t) => (port === pj ? Promise.resolve({ code: 'EHOSTUNREACH' }) : real(a, port, ms, t));
  p = D.sendToPeer('j', files); await until(() => J.offer); const c3 = J.offer.code; cmd('yes'); t = await p; assert.equal(t.status, 'done', t.error); assert.equal(t.code, c3); D.dial = real; console.log('ok desktop -> android when desktop cannot connect out');
 
  const dead = require('net').createServer((s) => {}); await new Promise((r) => dead.listen(0, r)); const deadPort = dead.address().port; await new Promise((r) => dead.close(r));
  // On one machine only the newest listener gets direct UDP messages, hence a second desktop engine here.
  const E = new Engine({ id: 'e', name: 'PC2', os: 'windows', saveDir: path.join(tmp, 'e') }); await E.start(); E.port = deadPort; E.tick();
  await until(() => J.peers.some((x) => x.id === 'e')); await sleep(3000);
  cmd('send', 'e', big); await until(() => E.offer, 20000); E.answer(E.offer.view.id, true); await until(() => J.transfers[0].peer === 'PC2' && J.transfers[0].status === 'done', 20000);
  assert.equal(hash(path.join(E.saveDir, 'video.mp4')), hash(big)); await E.stop(); console.log('ok android -> desktop when android cannot connect out');
  D.dial = async () => ({ code: 'EHOSTUNREACH' }); D.udpSend = () => {}; t = await D.sendToPeer('j', files); assert.equal(t.status, 'failed'); console.log('ok clear error:', t.error); delete D.udpSend; D.dial = real;
  cmd('quit'); await until(() => !D.peers.has('j')); console.log('ok bye'); await D.stop(); fs.rmSync(tmp, { recursive: true }); console.log('ALL OK'); process.exit(0);
})().catch((e) => { console.error(e); if (global.child) global.child.kill('SIGKILL'); process.exit(1); });
