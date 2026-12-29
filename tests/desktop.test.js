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
  // Stands in for a careful sender: says yes only when both screens show the same code.
  let shown = ''; B.on('offer', (o) => { shown = o.code; });
  const careful = (e) => setInterval(() => { for (const x of e.transfers) if (x.confirm && x.code === shown) e.confirm(x.id); }, 20); careful(A);

  const src = path.join(tmp, 'My Folder'); setImmediate(() => fs.writeFileSync(path.join(src, '.DS_Store'), 'junk')); fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(src, 'empty.txt'), ''); fs.writeFileSync(path.join(src, 'sub', 'தமிழ்.txt'), 'வணக்கம்');
  const big = path.join(tmp, 'big.bin'); const fd = fs.openSync(big, 'w');
  const blk = crypto.randomBytes(8 << 20); for (let i = 0; i < 64; i++) fs.writeSync(fd, blk); fs.writeSync(fd, 'tail'); fs.closeSync(fd);
  await sleep(10); const files = await collect([src, big]); assert(!files.some((f) => f.name.includes('DS_Store')));

  let codeB; B.once('offer', (o) => { codeB = o.code; assert(!o.trusted && !o.names.length); setTimeout(() => B.answer(o.id, true), 50); });
  let t = await A.sendToPeer('b', files);
  assert.equal(t.status, 'done', t.error); assert.equal(t.code, codeB); assert.match(codeB, /^\d{6}$/); assert(A.pairs.b && B.pairs.a && A.pairs.b.key === B.pairs.a.key);
  assert.equal(hash(path.join(B.saveDir, 'big.bin')), hash(big));
  assert.equal(fs.readFileSync(path.join(B.saveDir, 'My Folder/sub/தமிழ்.txt'), 'utf8'), 'வணக்கம்');
  assert.equal(fs.statSync(path.join(B.saveDir, 'My Folder/empty.txt')).size, 0);
  console.log('ok transfer', (t.speed / 1e6).toFixed(0), 'MB/s on one machine');

  B.once('offer', (o) => { assert(o.trusted && o.code === '' && o.names.length); B.answer(o.id, true); }); t = await A.sendToPeer('b', files);
  assert.equal(t.status, 'done', t.error); assert(t.trusted); assert(fs.existsSync(path.join(B.saveDir, 'big (1).bin')) && fs.existsSync(path.join(B.saveDir, 'My Folder (1)/sub/தமிழ்.txt'))); console.log('ok no overwrite');

  B.once('offer', (o) => B.answer(o.id, false)); t = await A.sendToPeer('b', files); assert.equal(t.status, 'declined'); console.log('ok decline');

  let p = A.sendToPeer('b', files); await until(() => B.offers[0]); A.cancel(A.transfers[0].id); await p; await until(() => !B.offers[0]); console.log('ok cancel while waiting');

  B.once('offer', (o) => B.answer(o.id, true)); p = A.sendToPeer('b', files);
  await until(() => B.transfers[0].status === 'active' && B.transfers[0].bytes > 5e6); B.cancel(B.transfers[0].id); t = await p;
  assert.equal(t.status, 'cancelled'); await sleep(200);
  assert(!fs.readdirSync(B.saveDir).some((f) => f.endsWith('.part'))); console.log('ok cancel mid-way, no leftovers');

  p = A.sendToPeer('b', files); const p2 = A.sendToPeer('b', files.slice(0, 1)); await until(() => B.offers.length === 2); B.answer(B.offers[0].view.id, false); await until(() => B.offers.length === 1); B.answer(B.offers[0].view.id, false); await p; await p2; console.log('ok two requests wait in line');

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
  const C1 = new Engine({ id: 'c', name: 'C', os: 'mac', saveDir: path.join(tmp, 'c'), stateFile: path.join(tmp, 'c.json'), pairsFile: path.join(tmp, 'c-pairs.json') }); await C1.start();
  C1.once('offer', (o) => { shown = o.code; C1.answer(o.id, true); }); await until(() => A.peers.has('c')); p = A.sendToPeer('c', ff);
  await until(() => C1.transfers[0] && C1.transfers[0].bytes > 200e6); await C1.stop(); await sleep(100);
  const C2 = new Engine({ id: 'c', name: 'C', os: 'mac', saveDir: path.join(tmp, 'c'), stateFile: path.join(tmp, 'c.json'), pairsFile: path.join(tmp, 'c-pairs.json') }); let have = 0; C2.once('offer', (o) => { have = o.have; assert(o.trusted); C2.answer(o.id, true); }); await C2.start();
  t = await p; assert.equal(t.status, 'done', t.error); assert(have > 199e6, 'have ' + have); assert.equal(hash(path.join(C2.saveDir, 'fresh.bin')), hash(big)); assert.equal(fs.readdirSync(C2.saveDir).length, 2); await C2.stop(); console.log('ok resume after app restart, already had', (have / 1e6).toFixed(0), 'MB');

  B.off('offer', count);
  // An impostor using the PC's id and name, with no key: the receiver is warned, and nothing is trusted.
  const fake = new Engine({ id: 'a', name: 'PC', os: 'windows', saveDir: path.join(tmp, 'f') });
  p = fake.sendTo('127.0.0.1', B.port, 'Mac', ff); await until(() => B.offers[0]); assert(B.offers[0].view.warn && !B.offers[0].view.trusted && B.offers[0].view.code); const keep = B.pairs.a.key; B.answer(B.offers[0].view.id, false); assert.equal((await p).status, 'declined'); assert.equal(B.pairs.a.key, keep); console.log('ok impostor sender is flagged');
  // An impostor receiver with the Mac's id that accepts at once: no file leaves, and no file name either.
  const trap = new Engine({ id: 'b', name: 'Mac', os: 'mac', saveDir: path.join(tmp, 'trap') }); await new Promise((ok) => { trap.server = net.createServer({ highWaterMark: 1 << 20 }, (s) => trap.incoming(s)).listen(0, ok); }); let saw; trap.on('offer', (o) => { saw = o; trap.answer(o.id, true); }); shown = 'none';
  p = A.sendTo('127.0.0.1', trap.server.address().port, 'Mac', files); await until(() => A.transfers[0].confirm && saw); await sleep(300); assert(A.transfers[0].warn); assert.deepEqual(saw.names, []); assert.equal(A.transfers[0].bytes, 0);
  A.cancel(A.transfers[0].id); await p; await until(() => trap.transfers[0].status === 'cancelled'); assert(!fs.existsSync(path.join(tmp, 'trap', 'big.bin')) && !trap.pairs.a); trap.server.close(); console.log('ok impostor receiver gets nothing');
  // Forgetting a device brings the code back.
  A.forget('b'); B.once('offer', (o) => { shown = o.code; B.answer(o.id, true); }); t = await A.sendToPeer('b', [files.find((f) => f.size < 100)]); assert.equal(t.status, 'done', t.error); assert(t.code && A.pairs.b.key === B.pairs.a.key); console.log('ok forget and pair again');
  // Not enough room: refused before anything is sent.
  B.freeSpace = async () => 60e6; B.askWhenShort = true; B.once('offer', (o) => { assert.equal(o.low, 60e6); B.answer(o.id, false); }); t = await A.sendToPeer('b', files); assert.equal(t.status, 'declined'); B.askWhenShort = false; t = await A.sendToPeer('b', files); assert.equal(t.status, 'failed'); assert.match(t.error, /Not enough free space on Mac.*10 MB free/); assert.match(B.transfers[0].error, /Not enough/); delete B.freeSpace; assert(await B.freeSpace() > 1e6); console.log('ok space check:', t.error);
  // A file edited after it was chosen is not sent half old, half new.
  const ed = path.join(tmp, 'edit.txt'); fs.writeFileSync(ed, 'one'); const edf = await collect([ed]); fs.writeFileSync(ed, 'one two'); B.once('offer', (o) => B.answer(o.id, true)); t = await A.sendToPeer('b', edf); assert.equal(t.status, 'failed'); assert.match(t.error, /changed after you chose it/); console.log('ok changed file is refused');
  // Two different choices to the same device at the same time, and the highest speed of a transfer.
  B.freeSpace = async () => 1e12; const other = await collect([ed]); const both = (o) => B.answer(o.id, true); B.on('offer', both); const [t5, t6] = await Promise.all([A.sendToPeer('b', files), A.sendToPeer('b', other)]); B.off('offer', both); assert.equal(t5.status + t6.status, 'donedone', t5.error + t6.error); assert(t5.max >= t5.speed && t5.speed > 0); assert.equal(A.state().transfers[0].peerId, 'b'); delete B.freeSpace; console.log('ok two different choices at once, max', Math.round(t5.max / 1e6), 'average', Math.round(t5.speed / 1e6));
  { const x = A.newTransfer('send', 'z', null), real = Date.now; let now = 1e12; Date.now = () => now; for (const [ms, mb] of [[0, 1], [100, 60], [400, 1], [400, 1], ...Array(10).fill([200, 4]), ...Array(5).fill([200, 8]), ...Array(10).fill([200, 2])]) { now += ms; A.progress(x, mb * 1e6); } Date.now = real; assert(x.max > 30e6 && x.max < 42e6, String(x.max)); A.finish(x, 'cancelled'); console.log('ok a first burst does not count as the highest speed'); }
  // Many small files to several devices at once.
  const many = path.join(tmp, 'many'); fs.mkdirSync(many); for (let i = 0; i < 1500; i++) fs.writeFileSync(path.join(many, 'n' + i), 'file ' + i); const mf = await collect([many]);
  const R = []; for (let i = 0; i < 3; i++) { const e = new Engine({ id: 'r' + i, name: 'R' + i, os: 'linux', saveDir: path.join(tmp, 'r' + i) }); e.server = net.createServer({ highWaterMark: 1 << 20 }, (s) => e.incoming(s)); await new Promise((ok) => e.server.listen(0, '127.0.0.1', ok)); e.on('offer', (o) => { e.code = o.code; e.answer(o.id, true); }); R.push(e); }
  const seen = setInterval(() => { for (const x of A.transfers) { const e = R.find((r) => r.name === x.peer); if (e && x.confirm && x.code === e.code) A.confirm(x.id); } }, 20);
  for (const x of await Promise.all(R.map((e) => A.sendTo('127.0.0.1', e.server.address().port, e.name, mf)))) assert.equal(x.status, 'done', x.error); clearInterval(seen);
  for (const e of R) { assert.equal(fs.readdirSync(path.join(e.saveDir, 'many')).length, 1500); assert.equal(fs.readFileSync(path.join(e.saveDir, 'many/n777'), 'utf8'), 'file 777'); e.server.close(); } console.log('ok 1500 small files to 3 devices at once');
  // A sender that changes its mind about the list after it was accepted.
  B.once('offer', (o) => B.answer(o.id, true)); const lie = files.slice(); p = A.sendTo('127.0.0.1', B.port, 'Mac', lie, 'b'); lie.push({ name: 'extra', size: 5, path: big }); t = await p; assert.notEqual(t.status, 'done'); console.log('ok changed list is refused');

  for (const [i, o] of [['../../etc/passwd', 'etc/passwd'], ['C:\\Windows\\x.dll', 'C_/Windows/x.dll'], ['..', 'file'], ['CON.txt', '_CON.txt'], ['a/../b', 'a/b']]) assert.equal(safeParts(i).join('/'), o);
  B.once('offer', (o) => B.answer(o.id, true)); t = await A.sendToPeer('b', [{ name: '../../evil.txt', size: 4, path: path.join(src, 'x') }].map((f) => (fs.writeFileSync(f.path, 'evil'), f)));
  assert.equal(t.status, 'done'); assert(fs.existsSync(path.join(B.saveDir, 'evil.txt')) && !fs.existsSync(path.join(tmp, '..', 'evil.txt'))); console.log('ok hostile names');

  await new Promise((r) => { const s = net.connect(B.port, '127.0.0.1', () => s.write(crypto.randomBytes(5000))); s.on('error', r); s.on('close', r); }); console.log('ok garbage input');
  t = await A.sendTo('127.0.0.1', 1, 'nobody', files); assert.equal(t.status, 'failed'); console.log('ok connect error:', t.error.slice(0, 20));
  await A.stop(); await B.stop(); fs.rmSync(tmp, { recursive: true }); console.log('ALL OK'); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
