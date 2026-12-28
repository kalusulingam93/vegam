const { Engine, collect, safeParts } = require('../desktop/engine.js');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), assert = require('assert'), net = require('net');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vegam-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const until = async (f, ms = 8000) => { const e = Date.now() + ms; while (!f()) { if (Date.now() > e) throw new Error('timeout ' + f); await sleep(20); } };
(async () => {
  const A = new Engine({ id: 'a', name: 'PC', os: 'windows', saveDir: path.join(tmp, 'a') });
  const B = new Engine({ id: 'b', name: 'Mac', os: 'mac', saveDir: path.join(tmp, 'b') });
  await A.start(); await B.start();
  await until(() => A.peers.has('b') && B.peers.has('a')); console.log('ok discovery');

  const src = path.join(tmp, 'My Folder'); fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(src, 'empty.txt'), ''); fs.writeFileSync(path.join(src, 'sub', 'தமிழ்.txt'), 'வணக்கம்');
  const big = path.join(tmp, 'big.bin'); const fd = fs.openSync(big, 'w');
  const blk = crypto.randomBytes(8 << 20); for (let i = 0; i < 64; i++) fs.writeSync(fd, blk); fs.writeSync(fd, 'tail'); fs.closeSync(fd);
  const files = await collect([src, big]);

  let codeB; B.once('offer', (o) => { codeB = o.code; setTimeout(() => B.answer(o.id, true), 50); });
  let t = await A.sendToPeer('b', files);
  assert.equal(t.status, 'done', t.error); assert.equal(t.code, codeB); assert.match(codeB, /^\d{6}$/);
  assert.equal(hash(path.join(B.saveDir, 'big.bin')), hash(big));
  assert.equal(fs.readFileSync(path.join(B.saveDir, 'My Folder/sub/தமிழ்.txt'), 'utf8'), 'வணக்கம்');
  assert.equal(fs.statSync(path.join(B.saveDir, 'My Folder/empty.txt')).size, 0);
  console.log('ok transfer', (t.speed / 1e6).toFixed(0), 'MB/s on one machine');

  B.once('offer', (o) => B.answer(o.id, true)); t = await A.sendToPeer('b', files);
  assert.equal(t.status, 'done', t.error); assert(fs.existsSync(path.join(B.saveDir, 'big (1).bin')) && fs.existsSync(path.join(B.saveDir, 'My Folder (1)/sub/தமிழ்.txt'))); console.log('ok no overwrite');

  B.once('offer', (o) => B.answer(o.id, false)); t = await A.sendToPeer('b', files); assert.equal(t.status, 'declined'); console.log('ok decline');

  let p = A.sendToPeer('b', files); await until(() => B.offer); A.cancel(A.transfers[0].id); await p; await until(() => !B.offer); console.log('ok cancel while waiting');

  B.once('offer', (o) => B.answer(o.id, true)); p = A.sendToPeer('b', files);
  await until(() => B.transfers[0].status === 'active' && B.transfers[0].bytes > 5e6); B.cancel(B.transfers[0].id); t = await p;
  assert.equal(t.status, 'cancelled'); await sleep(200);
  assert(!fs.readdirSync(B.saveDir).some((f) => f.endsWith('.part'))); console.log('ok cancel mid-way, no leftovers');

  p = A.sendToPeer('b', files); await until(() => B.offer); const t2 = await A.sendToPeer('b', files);
  assert.equal(t2.status, 'failed'); assert.match(t2.error, /busy/); B.answer(B.offer.view.id, false); await p; console.log('ok busy');

  // Sender cancels mid-way: the receiver hears about it and cleans up.
  B.once('offer', (o) => B.answer(o.id, true)); p = A.sendToPeer('b', files);
  await until(() => B.transfers[0].status === 'active' && B.transfers[0].bytes > 5e6); A.cancel(A.transfers[0].id); await p; await until(() => B.transfers[0].status === 'cancelled'); await sleep(200);
  assert(!fs.readdirSync(B.saveDir).some((f) => f.endsWith('.part'))); console.log('ok sender cancel');

  // Wi-Fi drops twice: both sides carry on without asking again, and nothing already sent is repeated.
  let asked = 0; const count = (o) => { asked++; B.answer(o.id, true); }; B.on('offer', count);
  const fresh = path.join(tmp, 'fresh.bin'); fs.copyFileSync(big, fresh); const ff = await collect([src, fresh]);
  p = A.sendToPeer('b', ff);
  for (const at of [100e6, 300e6]) { await until(() => B.transfers[0].status === 'active' && B.transfers[0].bytes > at); (at === 100e6 ? A : B).transfers[0].link.sock.destroy(); await until(() => A.transfers[0].status === 'paused' || B.transfers[0].status === 'paused'); }
  t = await p; assert.equal(t.status, 'done', t.error); assert.equal(asked, 1); assert.equal(hash(path.join(B.saveDir, 'fresh.bin')), hash(big));
  assert(t._moved < t.total + 40e6, 'resent too much'); console.log('ok resume by itself, extra sent', ((t._moved - t.total) / 1e6).toFixed(1), 'MB');

  // Receiver app closed mid-way and opened again: asks once more, then continues.
  const C1 = new Engine({ id: 'c', name: 'C', os: 'mac', saveDir: path.join(tmp, 'c'), stateFile: path.join(tmp, 'c.json') }); await C1.start();
  C1.once('offer', (o) => C1.answer(o.id, true)); await until(() => A.peers.has('c')); p = A.sendToPeer('c', ff);
  await until(() => C1.transfers[0] && C1.transfers[0].bytes > 200e6); await C1.stop(); await sleep(100);
  const C2 = new Engine({ id: 'c', name: 'C', os: 'mac', saveDir: path.join(tmp, 'c'), stateFile: path.join(tmp, 'c.json') }); let have = 0; C2.once('offer', (o) => { have = o.have; C2.answer(o.id, true); }); await C2.start();
  t = await p; assert.equal(t.status, 'done', t.error); assert(have > 199e6, 'have ' + have); assert.equal(hash(path.join(C2.saveDir, 'fresh.bin')), hash(big)); assert.equal(fs.readdirSync(C2.saveDir).length, 2); await C2.stop(); console.log('ok resume after app restart, already had', (have / 1e6).toFixed(0), 'MB');

  // A stranger who knows the file list but not the key must still be asked about.
  B.off('offer', count); const A2 = new Engine({ id: 'a', name: 'PC', os: 'windows', saveDir: tmp }); const fake = { ...A2.newTransfer('send', 'x', null), _files: ff, _addrs: ['127.0.0.1'], _port: B.port, _key: crypto.randomBytes(32) };
  const at = A2.attempt(fake).catch(() => {}); await until(() => B.offer); B.answer(B.offer.view.id, false); await at; assert.equal(fake.status, 'declined'); console.log('ok wrong key is not trusted');

  for (const [i, o] of [['../../etc/passwd', 'etc/passwd'], ['C:\\Windows\\x.dll', 'C_/Windows/x.dll'], ['..', 'file'], ['CON.txt', '_CON.txt'], ['a/../b', 'a/b']]) assert.equal(safeParts(i).join('/'), o);
  B.once('offer', (o) => B.answer(o.id, true)); t = await A.sendToPeer('b', [{ name: '../../evil.txt', size: 4, path: path.join(src, 'x') }].map((f) => (fs.writeFileSync(f.path, 'evil'), f)));
  assert.equal(t.status, 'done'); assert(fs.existsSync(path.join(B.saveDir, 'evil.txt')) && !fs.existsSync(path.join(tmp, '..', 'evil.txt'))); console.log('ok hostile names');

  await new Promise((r) => { const s = net.connect(B.port, '127.0.0.1', () => s.write(crypto.randomBytes(5000))); s.on('error', r); s.on('close', r); }); console.log('ok garbage input');
  t = await A.sendTo('127.0.0.1', 1, 'nobody', files); assert.equal(t.status, 'failed'); console.log('ok connect error:', t.error.slice(0, 20));
  await A.stop(); await B.stop(); fs.rmSync(tmp, { recursive: true }); console.log('ALL OK'); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
