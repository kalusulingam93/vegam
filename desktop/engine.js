'use strict';
// Vegam transfer engine (desktop). The Android twin is android/.../core/Engine.java.
// Any change to the wire format must be made in both files.
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const UDP_PORT = 47800;
const TCP_PORT = 47801;
const CHUNK = 1024 * 1024;
const MAX_FRAME = 8 * 1024 * 1024;
const MAX_FILES = 20000;
const HANDSHAKE_MS = 10000;
const DECISION_MS = 150000;
const IDLE_MS = 15000;
const RETRY_MS = 120000; // how long a cut transfer keeps trying to reconnect by itself
const KEEP_MS = 3 * 24 * 3600 * 1000; // how long unfinished files are kept for a later try
const PEER_TTL = 10000;

const sha256 = (...parts) => {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest();
};
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

// A dropped connection, as opposed to a problem with a file: worth trying again.
const netErr = (m) => Object.assign(new Error(m), { net: true });
const b64 = (b) => b.toString('base64');
// Proof that this side knows a key, tied to this one connection.
const tag = (key, label, th) => b64(hmac(key, Buffer.concat([Buffer.from(label), th])));
const same = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const PROTO = 2;
const SPARE = 50e6; // free space always left on this computer
const JUNK = /^(\.DS_Store|Thumbs\.db|desktop\.ini|\._.*)$/i;
const size = (n) => { const u = ['bytes', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 999.5 && i < 4) { n /= 1000; i++; } return (i ? n.toFixed(n < 9.95 ? 1 : 0) : n) + ' ' + u[i]; };

function deriveKeys(shared, commit, pubR, nonceR, pubS, nonceS) {
  const th = sha256(commit, pubR, nonceR, pubS, nonceS);
  const prk = hmac(th, shared);
  const n = hmac(prk, 'sas').readUInt32BE(0) % 1000000;
  return { th, resume: hmac(prk, 'resume'), pair: hmac(prk, 'pair'), s2r: hmac(prk, 's2r'), r2s: hmac(prk, 'r2s'), code: String(n).padStart(6, '0') };
}

class Link {
  constructor(sock) {
    this.sock = sock;
    this.dead = null;
    this.waiters = new Set();
    sock.setNoDelay(true);
    const wake = () => { for (const w of [...this.waiters]) w(); };
    const die = (e) => { if (!this.dead) this.dead = e || netErr('Connection lost'); wake(); };
    sock.on('error', () => die(netErr('Connection lost')));
    sock.on('close', () => die());
    sock.on('end', () => { this.ended = true; wake(); });
    sock.on('readable', wake);
    sock.on('drain', wake);
    this.txN = 0; this.rxN = 0;
  }
  event(ms) {
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(t); this.waiters.delete(done); resolve(); };
      const t = setTimeout(() => {
        this.waiters.delete(done);
        reject(netErr('The other device stopped responding'));
      }, ms);
      this.waiters.add(done);
    });
  }
  async readN(n, ms) {
    if (n === 0) return Buffer.alloc(0);
    for (;;) {
      const b = this.sock.read(n);
      if (b && b.length === n) return b;
      if (b || this.ended || this.dead) throw this.dead || netErr('Connection lost');
      await this.event(ms);
    }
  }
  async readRaw(ms, max = MAX_FRAME) {
    const len = (await this.readN(4, ms)).readUInt32BE(0);
    if (len > max) throw new Error('Unexpected data from the other device');
    return this.readN(len, ms);
  }
  async writeAll(buf) {
    if (this.dead) throw this.dead;
    if (this.sock.write(buf)) return;
    while (this.sock.writableNeedDrain) {
      if (this.dead) throw this.dead;
      await this.event(IDLE_MS);
    }
    if (this.dead) throw this.dead;
  }
  writeRaw(buf) {
    const h = Buffer.alloc(4);
    h.writeUInt32BE(buf.length);
    return this.writeAll(Buffer.concat([h, buf]));
  }
  secure(txKey, rxKey) { this.txKey = txKey; this.rxKey = rxKey; }
  static nonce(n) {
    const b = Buffer.alloc(12);
    b.writeBigUInt64BE(BigInt(n), 4);
    return b;
  }
  send(type, body) {
    const c = crypto.createCipheriv('aes-256-gcm', this.txKey, Link.nonce(this.txN++));
    const head = Buffer.alloc(4);
    head.writeUInt32BE(1 + body.length + 16);
    const parts = [head, c.update(Buffer.from([type])), c.update(body), c.final()];
    parts.push(c.getAuthTag());
    return this.writeAll(Buffer.concat(parts));
  }
  sendJson(o) { return this.send(0, Buffer.from(JSON.stringify(o))); }
  async recv(ms) {
    const f = await this.readRaw(ms);
    if (f.length < 17) throw new Error('Unexpected data from the other device');
    const d = crypto.createDecipheriv('aes-256-gcm', this.rxKey, Link.nonce(this.rxN++));
    d.setAuthTag(f.subarray(f.length - 16));
    const p = d.update(f.subarray(0, f.length - 16));
    try { d.final(); } catch { throw new Error('Security check failed'); }
    return { type: p[0], body: p.subarray(1) };
  }
  async recvJson(ms) {
    const m = await this.recv(ms);
    if (m.type !== 0) throw new Error('Unexpected data from the other device');
    return JSON.parse(m.body.toString('utf8'));
  }
  close() { this.sock.destroy(); }
  // Lets the last message leave before hanging up.
  finish() { this.sock.end(); setTimeout(() => this.close(), 1500).unref(); }
}

// The sender commits to its key before seeing the receiver's, so an attacker in the
// middle cannot search for keys that make both 6-digit codes match.
async function handshakeSender(link, id) {
  const ec = crypto.createECDH('prime256v1');
  const pub = ec.generateKeys();
  const nonce = crypto.randomBytes(32);
  const commit = sha256(pub, nonce);
  await link.writeRaw(Buffer.from(JSON.stringify({ app: 'vegam', v: PROTO, id, commit: commit.toString('base64') })));
  const r = JSON.parse((await link.readRaw(HANDSHAKE_MS, 4096)).toString('utf8'));
  const rp = Buffer.from(r.pub, 'base64'), rn = Buffer.from(r.nonce, 'base64');
  if (rp.length !== 65 || rn.length !== 32) throw new Error('Unexpected data from the other device');
  await link.writeRaw(Buffer.from(JSON.stringify({ pub: pub.toString('base64'), nonce: nonce.toString('base64') })));
  const k = deriveKeys(ec.computeSecret(rp), commit, rp, rn, pub, nonce);
  link.secure(k.s2r, k.r2s);
  Object.assign(link, { th: k.th, resumeKey: k.resume, pairKey: k.pair });
  return k.code;
}

const readHello = async (link) => JSON.parse((await link.readRaw(HANDSHAKE_MS, 4096)).toString('utf8'));

async function handshakeReceiver(link, h) {
  if (h.app !== 'vegam' || h.v !== PROTO || typeof h.id !== 'string') throw new Error('The other device has a different version of Vegam');
  const commit = Buffer.from(h.commit, 'base64');
  const ec = crypto.createECDH('prime256v1');
  const pub = ec.generateKeys();
  const nonce = crypto.randomBytes(32);
  await link.writeRaw(Buffer.from(JSON.stringify({ pub: pub.toString('base64'), nonce: nonce.toString('base64') })));
  const s = JSON.parse((await link.readRaw(HANDSHAKE_MS, 4096)).toString('utf8'));
  const sp = Buffer.from(s.pub, 'base64'), sn = Buffer.from(s.nonce, 'base64');
  if (sp.length !== 65 || sn.length !== 32 || !sha256(sp, sn).equals(commit)) throw new Error('Security check failed');
  const k = deriveKeys(ec.computeSecret(sp), commit, pub, nonce, sp, sn);
  link.secure(k.r2s, k.s2r);
  Object.assign(link, { th: k.th, resumeKey: k.resume, pairKey: k.pair });
  return k.code;
}

// Turns a name sent by another device into a path that cannot leave the save folder.
function safeParts(name) {
  const parts = String(name).split(/[\\/]+/).map((p) => {
    let s = p.normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, '_').replace(/[. ]+$/, '').trim();
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = '_' + s;
    if (Buffer.byteLength(s) > 200) {
      const ext = path.extname(s).slice(0, 20);
      s = [...s].slice(0, 60).join('') + ext;
    }
    return s;
  }).filter((s) => s && s !== '.' && s !== '..');
  return parts.length ? parts.slice(-20) : ['file'];
}

const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
function uniquePath(p, taken) {
  const { dir, name, ext } = path.parse(p);
  let q = p;
  for (let i = 1; exists(q) || (taken && taken.has(q)); i++) q = path.join(dir, `${name} (${i})${ext}`);
  return q;
}

function interfaces() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address.split('.').map(Number), m = a.netmask.split('.').map(Number);
      out.push({ ip: a.address, net: ip.map((x, i) => x & m[i]).join('.'), mask: m, bcast: ip.map((x, i) => (x & m[i]) | (~m[i] & 255)).join('.') });
    }
  }
  return out;
}

const onNet = (ip, i) => ip.split('.').map((x, k) => x & i.mask[k]).join('.') === i.net;
const isIp = (s) => typeof s === 'string' && net.isIPv4(s);

class Engine extends EventEmitter {
  constructor({ id, name, os: osName, saveDir, stateFile, pairsFile }) {
    super();
    Object.assign(this, { id, name, osName, saveDir, stateFile, pairsFile });
    this.askWhenShort = process.platform === 'darwin';
    this.pairs = {}; // trusted devices: id -> { key, name, os }
    this.open = 0; // connections that have not finished the opening steps
    this.sessions = []; // recent incoming transfers, so a cut one can continue without asking again
    this.journal = {}; // unfinished incoming transfers, kept across restarts
    this.peers = new Map();
    this.transfers = [];
    this.offers = []; // waiting for the person here, first one shown
    this.notice = '';
    this.seq = 0;
    this.calls = new Map(); // token -> function that takes the connection we asked for
    this.answered = new Set();
  }

  async start() {
    this.loadJournal();
    try { this.pairs = JSON.parse(fs.readFileSync(this.pairsFile, 'utf8')) || {}; } catch {}
    this.server = net.createServer({ highWaterMark: CHUNK }, (s) => this.incoming(s));
    const listen = (port) => new Promise((ok, bad) => {
      this.server.once('error', bad);
      this.server.listen(port, '0.0.0.0', () => { this.server.off('error', bad); ok(); });
    });
    try { await listen(TCP_PORT); } catch { await listen(0); }
    this.server.on('error', () => {});
    this.port = this.server.address().port;

    this.udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.udp.on('message', (m, r) => this.onPacket(m, r));
    this.udp.on('error', () => { this.notice = 'Automatic search is blocked on this computer. Use “Add by address”.'; this.changed(); });
    await new Promise((ok) => {
      this.udp.once('error', ok);
      this.udp.bind(UDP_PORT, () => { try { this.udp.setBroadcast(true); } catch {} ok(); });
    });
    this.timer = setInterval(() => this.tick(), 2500);
    this.tick();
  }

  loadJournal() {
    try { this.journal = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) || {}; } catch { this.journal = {}; }
    for (const [k, j] of Object.entries(this.journal)) if (!(Date.now() - j.ts < KEEP_MS)) this.discard(k);
  }
  savePairs() {
    if (this.pairsFile) try { fs.writeFileSync(this.pairsFile, JSON.stringify(this.pairs), { mode: 0o600 }); } catch {}
    this.changed();
  }
  trust(id, key, name, os) { this.pairs[id] = { key: b64(key), name, os }; this.savePairs(); }
  forget(id) { delete this.pairs[id]; this.savePairs(); }
  pairKey(id) { return Object.hasOwn(this.pairs, id) ? Buffer.from(this.pairs[id].key, 'base64') : null; }
  async freeSpace() {
    await fs.promises.mkdir(this.saveDir, { recursive: true });
    const f = await fs.promises.statfs(this.saveDir);
    return f.bavail * f.bsize;
  }

  saveJournal(now) {
    if (!this.stateFile) return;
    const write = () => { this.saving = null; try { fs.writeFileSync(this.stateFile, JSON.stringify(this.journal)); } catch {} };
    if (now) { clearTimeout(this.saving); write(); } else if (!this.saving) this.saving = setTimeout(write, 1000);
  }
  discard(key) {
    const j = this.journal[key];
    if (!j) return;
    delete this.journal[key];
    if (j.part) fs.promises.unlink(j.part).catch(() => {});
    this.saveJournal(true);
  }

  packet(kind, extra) {
    return Buffer.from(JSON.stringify({ app: 'vegam', v: 1, p: PROTO, kind, id: this.id, name: this.name, os: this.osName, port: this.port, ips: interfaces().map((i) => i.ip).slice(0, 8), ...extra }));
  }
  udpSend(kind, addr, extra) {
    try { this.udp.send(this.packet(kind, extra), UDP_PORT, addr, () => {}); } catch {}
  }
  broadcast(kind) { for (const i of interfaces()) this.udpSend(kind, i.bcast); }
  // This computer moved to another network: forget who was there and search again.
  moved() { this.peers.clear(); if (this.udp) this.tick(); }
  tick() {
    this.broadcast('here');
    const now = Date.now();
    for (const [k, p] of this.peers) if (now - p.seen > PEER_TTL) this.peers.delete(k);
    this.changed();
  }
  onPacket(buf, r) {
    let m;
    try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (!m || m.app !== 'vegam' || m.v !== 1 || typeof m.id !== 'string' || m.id === this.id) return;
    if (!Number.isInteger(m.port) || m.port < 1 || m.port > 65535) return;
    const id = m.id.slice(0, 64);
    if (m.kind === 'bye') { this.peers.delete(id); this.changed(); return; }
    if (!this.peers.has(id) && this.peers.size >= 200) return;
    // A phone sharing its hotspot can send from its mobile-data address, which cannot be
    // reached from here, so prefer an address it reports that is on one of our networks.
    const mine = interfaces();
    const near = [r.address, ...(Array.isArray(m.ips) ? m.ips.slice(0, 8) : [])].filter((a) => isIp(a) && mine.some((i) => onNet(a, i)));
    const addrs = [...new Set([...near, r.address])];
    this.peers.set(id, { id, name: String(m.name || 'Device').slice(0, 40), os: String(m.os || '').slice(0, 12), addr: addrs[0], addrs, old: m.p !== PROTO, port: m.port, seen: Date.now() });
    if (m.kind === 'call' && m.to === this.id && typeof m.token === 'string') this.callBack(addrs, m.port, m.token.slice(0, 64));
    // Answer directly: some routers drop broadcasts in one direction.
    if (m.kind === 'here') this.udpSend('reply', r.address);
    this.changed();
  }

  changed() { this.emit('state'); }
  state() {
    return {
      self: { name: this.name, os: this.osName, ips: interfaces().map((i) => i.ip), port: this.port, saveDir: this.saveDir },
      peers: [...this.peers.values()].map(({ id, name, os: o, addr, old }) => ({ id, name, os: o, addr, old, trusted: Object.hasOwn(this.pairs, id) })).sort((a, b) => a.name.localeCompare(b.name)),
      transfers: this.transfers.map((t) => ({ ...Object.fromEntries(Object.entries(t).filter(([k]) => k !== 'link' && k[0] !== '_')), peerId: t._peerId || '', again: !!t._files && ['failed', 'declined', 'cancelled'].includes(t.status) })),
      offer: this.offers.length ? this.offers[0].view : null,
      trusted: Object.entries(this.pairs).map(([id, p]) => ({ id, name: p.name, os: p.os })),
      notice: this.notice,
    };
  }

  newTransfer(dir, peer, link) {
    const t = { id: String(++this.seq), dir, peer, status: 'connecting', code: '', bytes: 0, total: 0, files: 0, fileIndex: 0, current: '', trusted: false, confirm: false, warn: false, speed: 0, max: 0, secs: 0, error: '', link };
    this.transfers.unshift(t);
    this.transfers = this.transfers.filter((x, i) => i < 30 || !Engine.finished(x));
    return t;
  }
  static finished(t) { return ['done', 'failed', 'declined', 'cancelled'].includes(t.status); }
  progress(t, n) {
    t.bytes += n;
    t._moved = (t._moved || 0) + n;
    const now = Date.now();
    if (!t._start) t._start = now;
    if (!t._t) { t._t = now; t._b = t.bytes; t._w = now + 800; t._wb = -1; }
    // The highest speed over a full second. The first moments only fill the computer's own buffers, so they do not count.
    if (now >= t._w && t._wb < 0) { t._w = now; t._wb = t.bytes; }
    if (t._wb >= 0 && now - t._w >= 1000) { t.max = Math.max(t.max, (t.bytes - t._wb) * 1000 / (now - t._w)); t._w = now; t._wb = t.bytes; }
    if (now - t._t >= 400) {
      const inst = (t.bytes - t._b) * 1000 / (now - t._t);
      t.speed = t.speed ? t.speed * 0.6 + inst * 0.4 : inst;
      t._t = now; t._b = t.bytes;
      this.changed();
    }
  }
  finish(t, status, error = '') {
    if (Engine.finished(t)) return;
    if (status === 'done' && t._start) {
      t.secs = Math.max(1, Date.now() - t._start) / 1000;
      t.speed = t._moved / t.secs;
      t.max = Math.max(t.max, t.speed);
    }
    t.status = status; t.error = error; t.confirm = false;
    if (t.dir === 'receive' && status !== 'cancelled') this.emit('finished', t);
    this.changed();
  }
  active() { return this.transfers.some((t) => !Engine.finished(t)); }
  cancel(id) {
    const t = this.transfers.find((x) => x.id === id);
    if (!t || Engine.finished(t)) return;
    const was = t.status;
    this.finish(t, 'cancelled');
    if (t._session) { t._session.status = 'cancelled'; this.discard(t._session.batch); }
    if (t._wake) t._wake();
    const link = t.link;
    if (!link) return;
    // Mid-send, the send loop first tells the other side; this is the fallback if it is stuck.
    if (t._wakeYes) t._wakeYes();
    if (t.dir === 'send' && (was === 'active' || t._talk)) setTimeout(() => link.close(), 1500).unref();
    else link.close();
  }
  // The person sending has compared the codes.
  confirm(id) {
    const t = this.transfers.find((x) => x.id === id);
    if (t && t.confirm) { t.confirm = false; t._yes = true; if (t._wakeYes) t._wakeYes(); this.changed(); }
  }
  again(id) {
    const t = this.transfers.find((x) => x.id === id);
    if (!t || !t._files || !Engine.finished(t)) return;
    this.transfers = this.transfers.filter((x) => x !== t);
    const p = this.peers.get(t._peerId);
    return this.sendTo(p ? p.addrs : t._addrs, p ? p.port : t._port, t.peer, t._files, t._peerId);
  }
  clearFinished() { this.transfers = this.transfers.filter((t) => !Engine.finished(t)); this.changed(); }

  // files: [{ name: 'relative/name', size, path }]
  sendToPeer(peerId, files) {
    const p = this.peers.get(peerId);
    if (p) return this.sendTo(p.addrs, p.port, p.name, files, p.id);
  }

  async dial(addr, port, ms, t) {
    const sock = new net.Socket({ highWaterMark: CHUNK });
    const link = new Link(sock);
    if (t) t.link = link;
    let code = 'ETIMEDOUT';
    const ok = await new Promise((done) => {
      const timer = setTimeout(() => done(false), ms);
      const end = (v) => { clearTimeout(timer); done(v); };
      sock.once('connect', () => end(true));
      sock.once('error', (e) => { code = e.code || code; end(false); });
      sock.once('close', () => end(false));
      sock.connect(port, addr);
    });
    if (ok) return { link };
    link.close();
    return { code };
  }

  // The other device could not connect to us, so we connect to it and it sends over that.
  async callBack(addrs, port, token) {
    if (this.answered.has(token)) return;
    this.answered.add(token);
    if (this.answered.size > 500) this.answered.clear();
    for (const a of addrs) {
      const { link } = await this.dial(a, port, 3000);
      if (!link) continue;
      try { await link.writeRaw(Buffer.from(JSON.stringify({ app: 'vegam', v: PROTO, call: token }))); } catch { link.close(); return; }
      return this.receive(link);
    }
  }

  async connectTo(addrs, port, peerId, t) {
    const tried = [];
    for (const a of addrs) {
      const r = await this.dial(a, port, 4000, t);
      if (r.link) return r.link;
      if (Engine.finished(t)) throw new Error('Cancelled');
      tried.push(`${r.code} ${a}:${port}`);
    }
    if (peerId) {
      const token = crypto.randomBytes(16).toString('hex');
      let link = null, wake;
      this.calls.set(token, (l) => { link = l; wake(); });
      try {
        for (let i = 0; i < 10 && !link && !Engine.finished(t); i++) {
          for (const a of addrs) this.udpSend('call', a, { to: peerId, token });
          await new Promise((r) => { wake = r; if (link) r(); setTimeout(r, 800); });
        }
      } finally { this.calls.delete(token); }
      if (link) {
        t.link = link;
        if (Engine.finished(t)) { link.close(); throw new Error('Cancelled'); }
        return link;
      }
    }
    if (process.platform === 'darwin' && tried.some((x) => /EHOSTUNREACH|EPERM|EACCES/.test(x))) {
      throw netErr(`This Mac is blocking Vegam. In System Settings > Privacy & Security > Local Network, turn Vegam off and on again, then quit and reopen Vegam. (${tried.join(', ')})`);
    }
    throw netErr(`Could not connect. Check that Vegam is open on the other device, both are on the same Wi-Fi, and no VPN is on. (${tried.join(', ')})`);
  }

  async sendTo(addrs, port, peerName, files, peerId) {
    const t = this.newTransfer('send', peerName, null);
    Object.assign(t, { _files: files, _peerId: peerId, _addrs: [].concat(addrs), _port: port });
    t._batch = sha256(JSON.stringify(files.map((f) => [f.name, f.size, f.mtime || 0]))).toString('hex');
    t.files = files.length;
    t.total = files.reduce((a, f) => a + f.size, 0);
    this.changed();
    let giveUp = 0;
    while (!Engine.finished(t)) {
      const before = t._moved || 0;
      try {
        await this.attempt(t);
      } catch (e) {
        if (Engine.finished(t)) break;
        if ((t._moved || 0) > before || !giveUp) giveUp = Date.now() + RETRY_MS;
        if (!e.net || !t._key || Date.now() > giveUp) { this.finish(t, 'failed', friendly(e)); break; }
        t.status = 'paused'; t.speed = 0; t._t = 0;
        this.changed();
        await new Promise((r) => { t._wake = r; setTimeout(r, 2000); });
      }
    }
    return t;
  }

  // One connection's worth of sending. t._key proves to the receiver that this continues an accepted transfer.
  async attempt(t) {
    const files = t._files, p = this.peers.get(t._peerId);
    let link = null, ask = null;
    t._talk = false;
    try {
      link = await this.connectTo(p ? p.addrs : t._addrs, p ? p.port : t._port, t._peerId, t);
      const code = await handshakeSender(link, this.id);
      const who = await link.recvJson(HANDSHAKE_MS);
      const whoId = String(who.id).slice(0, 64), key = this.pairKey(whoId);
      if (t._peerId && whoId !== t._peerId) throw new Error('A different device answered. Try again.');
      const trusted = !!key && same(who.rp, tag(key, 'r', link.th));
      await link.sendJson({
        id: this.id, name: this.name, os: this.osName, count: files.length, total: t.total, batch: t._batch,
        sp: key ? tag(key, 's', link.th) : '', proof: t._key ? tag(t._key, 'resume', link.th) : '',
        // A device that is not trusted yet learns the file names only after the codes were compared.
        names: trusted ? files.slice(0, 5).map((f) => f.name) : [],
      });
      const show = () => {
        if (Engine.finished(t)) return;
        Object.assign(t, { code: trusted ? '' : code, trusted, confirm: !trusted, status: 'waiting', warn: !trusted && (!!key || !!this.pairKey(t._peerId)) });
        t._yes = trusted;
        this.changed();
      };
      if (t._key && trusted) ask = setTimeout(show, 2500); else show();
      const a = await link.recvJson(DECISION_MS);
      clearTimeout(ask);
      if (!a.accept) {
        const why = {
          busy: ['failed', 'The other device is busy. Try again.'], cancelled: ['cancelled', 'Cancelled on the other device'], failed: ['failed', 'The other device could not save the files'],
          space: ['failed', `Not enough free space on ${t.peer}.${a.free >= 0 ? ` It has ${size(a.free)} free and this needs ${size(a.need)}.` : ''}`],
        }[a.reason] || ['declined', ''];
        this.finish(t, ...why);
        return;
      }
      t._talk = true;
      if (a.complete) { t.bytes = t.total; this.finish(t, 'done'); return; }
      if (!trusted) {
        // Both sides must agree: the other person accepted, now this one has to have compared the codes.
        for (const end = Date.now() + DECISION_MS; !t._yes;) {
          if (Engine.finished(t)) throw new Error('Cancelled');
          if (link.dead || link.ended) throw new Error('The other device closed the connection');
          if (Date.now() > end) throw new Error('The codes were not confirmed in time');
          await Promise.race([new Promise((r) => { t._wakeYes = r; }), link.event(500).catch(() => {})]);
        }
        this.trust(whoId, link.pairKey, String(who.name || t.peer).slice(0, 40), String(who.os || '').slice(0, 12));
        t.trusted = true;
      }
      if (Engine.finished(t)) throw new Error('Cancelled');
      await link.sendJson({ files: files.map((f) => ({ name: f.name, size: f.size })) });
      const start = await link.recvJson(60000);
      t._key = link.resumeKey;
      let { i, off } = start.from || {};
      if (!Number.isInteger(i) || i < 0 || i > files.length || !Number.isSafeInteger(off) || off < 0 || off > (i < files.length ? files[i].size : 0)) throw new Error('Unexpected data from the other device');
      t.bytes = files.slice(0, i).reduce((x, f) => x + f.size, 0) + off;
      if (!Engine.finished(t)) t.status = 'active';
      t._t = 0;
      this.changed();
      const buf = Buffer.allocUnsafe(CHUNK);
      for (; i < files.length; i++, off = 0) {
        t.fileIndex = i + 1; t.current = files[i].name;
        let left = files[i].size - off;
        if (!left) continue;
        const fh = await fs.promises.open(files[i].path, 'r');
        try {
          // A file edited since it was chosen would arrive cut short, or as a mix of old and new.
          const st = await fh.stat();
          if (st.size !== files[i].size || (files[i].mtime && Math.floor(st.mtimeMs) !== files[i].mtime)) throw new Error(`“${files[i].name}” changed after you chose it. Choose it again.`);
          for (let pos = off; left > 0;) {
            if (Engine.finished(t)) throw new Error('Cancelled');
            const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, left), pos);
            if (!bytesRead) throw new Error(`“${files[i].name}” changed while sending`);
            await link.send(1, buf.subarray(0, bytesRead));
            left -= bytesRead; pos += bytesRead;
            this.progress(t, bytesRead);
          }
        } finally { await fh.close(); }
      }
      const d = await link.recvJson(60000);
      if (!d.done) throw new Error('The other device could not save the files');
      this.finish(t, 'done');
    } catch (e) {
      if (link && !link.dead && !e.net && link.txKey) await link.sendJson({ cancel: true }).catch(() => {});
      throw e;
    } finally {
      clearTimeout(ask);
      if (link) link.finish();
    }
  }

  async incoming(sock) {
    if (this.open >= 30) { sock.destroy(); return; }
    const link = new Link(sock);
    let h;
    this.open++;
    try { h = await readHello(link); } catch { link.close(); return; } finally { this.open--; }
    if (h && typeof h.call === 'string') {
      const take = this.calls.get(h.call);
      this.calls.delete(h.call);
      if (take) take(link); else link.close();
      return;
    }
    return this.receive(link, h);
  }

  async receive(link, hello) {
    let t = null, ses = null, fh = null, batch = '', release = () => {};
    try {
      const h = hello || await readHello(link);
      const code = await handshakeReceiver(link, h);
      const from = h.id.slice(0, 64), key = this.pairKey(from);
      await link.sendJson({ id: this.id, name: this.name, os: this.osName, rp: key ? tag(key, 'r', link.th) : '' });
      const o = await link.recvJson(HANDSHAKE_MS);
      const trusted = !!key && same(o.sp, tag(key, 's', link.th));
      const { count, total } = o;
      if (o.id !== h.id || !Number.isInteger(count) || count < 1 || count > MAX_FILES || !Number.isSafeInteger(total) || total < 0) throw new Error('Unexpected data from the other device');
      const refuse = async (reason, more) => { await link.sendJson({ accept: false, reason, ...more }); link.finish(); };
      batch = sha256(from, '|', String(o.batch)).toString('hex');
      const peer = String(o.name || 'Device').slice(0, 40), os = String(o.os || '').slice(0, 12);

      // Same transfer, new connection: proven with a key only the accepted sender has.
      if (o.proof) ses = this.sessions.find((x) => x.batch === batch && x.key && same(o.proof, tag(x.key, 'resume', link.th))) || null;
      if (ses && ses.status === 'done') { await link.sendJson({ accept: true, complete: true }); link.finish(); return; }
      if (ses && ses.status !== 'live') { await refuse(ses.status); return; }
      if (ses) {
        if (ses.link) ses.link.close();
        await ses.idle;
        clearTimeout(ses.timer);
        if (ses.status !== 'live') { await refuse(ses.status); return; }
        t = ses.t;
      } else {
        if (this.offers.length >= 5 || this.sessions.some((x) => x.batch === batch && x.busy)) { await refuse('busy'); return; }
        const have = Math.min(total, await this.stored(batch));
        const coming = this.transfers.filter((x) => x.dir === 'receive' && !Engine.finished(x)).reduce((a, x) => a + x.total - x.bytes, 0);
        const free = await this.freeSpace().catch(() => Infinity) - coming;
        const short = total - have > free - SPARE;
        // A Mac frees more space by itself when needed, so there the person decides.
        if (short && !this.askWhenShort) {
          await refuse('space', trusted ? { need: total - have, free: Math.max(0, free - SPARE) } : {});
          const f = this.newTransfer('receive', peer, null);
          Object.assign(f, { total, files: count });
          this.finish(f, 'failed', `Not enough free space here. This needs ${size(total - have)} and ${size(Math.max(0, free - SPARE))} is free.`);
          return;
        }
        const names = Array.isArray(o.names) ? o.names.slice(0, 5).map((n) => safeParts(n).join('/')) : [];
        const ok = await this.ask(link, { peer, os, code: trusted ? '' : code, trusted, warn: !trusted && !!key, files: count, total, have, names, low: short ? Math.max(0, free) : -1 });
        if (link.dead || link.ended) return;
        if (!ok) { await refuse(); return; }
        for (const x of this.sessions.filter((y) => y.batch === batch)) { clearTimeout(x.timer); if (x.status === 'live') this.finish(x.t, 'cancelled'); }
        this.sessions = this.sessions.filter((x) => x.batch !== batch);
        t = this.newTransfer('receive', peer, link);
        Object.assign(t, { code: trusted ? '' : code, trusted, total, files: count, status: 'checking' });
        ses = { batch, t, status: 'live' };
        this.sessions.unshift(ses);
        this.sessions = this.sessions.filter((x, i) => i < 30 || x.busy);
      }
      t.link = ses.link = link;
      t._session = ses;
      ses.busy = true;
      ses.idle = new Promise((r) => { release = r; });
      this.changed();

      await link.sendJson({ accept: true });
      const list = await link.recvJson(DECISION_MS);
      if (list.cancel) { this.finish(t, 'cancelled', 'Cancelled on the other device'); throw new Error('Cancelled'); }
      const files = list.files;
      // What arrives must be what was agreed to.
      if (!Array.isArray(files) || files.length !== count || !files.every((f) => f && typeof f.name === 'string' && Number.isSafeInteger(f.size) && f.size >= 0) || files.reduce((a, f) => a + f.size, 0) !== total) {
        throw new Error('Unexpected data from the other device');
      }
      if (!trusted) { this.trust(from, link.pairKey, peer, os); t.trusted = true; }
      ses.key = link.resumeKey;
      await fs.promises.mkdir(this.saveDir, { recursive: true });
      const j = this.journal[batch] || (this.journal[batch] = { i: 0, part: null, tops: {}, ts: 0 });
      j.ts = Date.now();
      let { i, off, have } = await this.position(j, files);
      t.bytes = have; t.status = 'active'; t._t = 0; t.speed = 0;
      await link.sendJson({ from: { i, off } });
      this.saveJournal(true);
      this.changed();
      for (; i < files.length; i++, off = 0) {
        const parts = safeParts(files[i].name);
        if (parts.length > 1) {
          if (!Object.hasOwn(j.tops, parts[0])) j.tops[parts[0]] = path.basename(uniquePath(path.join(this.saveDir, parts[0])));
          parts[0] = j.tops[parts[0]];
        }
        const want = path.join(this.saveDir, ...parts);
        t.fileIndex = i + 1; t.current = parts.join('/');
        await fs.promises.mkdir(path.dirname(want), { recursive: true });
        if (!j.part) j.part = path.join(path.dirname(want), `.vegam-${crypto.randomBytes(6).toString('hex')}.part`);
        this.saveJournal();
        fh = await fs.promises.open(j.part, 'a');
        let left = files[i].size - off;
        while (left > 0) {
          const m = await link.recv(IDLE_MS);
          if (m.type === 0) { this.finish(t, 'cancelled', 'Cancelled on the other device'); throw new Error('Cancelled'); }
          if (m.type !== 1 || !m.body.length || m.body.length > left) throw new Error('Unexpected data from the other device');
          for (let w = 0; w < m.body.length;) w += (await fh.write(m.body, w)).bytesWritten;
          left -= m.body.length;
          this.progress(t, m.body.length);
        }
        const saved = (await fh.stat()).size;
        await fh.close(); fh = null;
        if (saved !== files[i].size) throw new Error(`Could not save “${t.current}”`);
        fs.renameSync(j.part, uniquePath(want)); // in one step, so two transfers cannot pick the same name
        j.part = null; j.i = i + 1; j.done = (j.done || 0) + files[i].size;
      }
      ses.status = 'done';
      delete this.journal[batch];
      this.saveJournal(true);
      this.finish(t, 'done');
      await link.sendJson({ done: true }).catch(() => {});
      link.finish();
    } catch (e) {
      if (fh) { await fh.close().catch(() => {}); fh = null; }
      link.close();
      if (!t || !ses || ses.link !== link) return;
      if (this.stopping) this.saveJournal(true);
      else if (e.net && ses.key && ses.status === 'live' && !Engine.finished(t)) {
        t.status = 'paused'; t.speed = 0; t._t = 0;
        this.saveJournal(true);
        ses.timer = setTimeout(() => this.finish(t, 'failed', 'Connection lost. Send it again and it continues from here.'), RETRY_MS + 30000);
        this.changed();
      } else {
        if (ses.status === 'live') ses.status = Engine.finished(t) ? 'cancelled' : 'failed';
        this.finish(t, 'failed', friendly(e));
        this.discard(batch);
      }
    } finally {
      if (ses && ses.link === link) ses.busy = false;
      release();
    }
  }

  // Where an unfinished transfer stopped, judged by what is really on disk.
  async position(j, files) {
    let i = Math.min(j.i, files.length), off = 0;
    if (j.part) {
      const st = await fs.promises.stat(j.part).catch(() => null);
      if (st && i < files.length && st.size <= files[i].size) off = st.size;
      else { if (st) await fs.promises.unlink(j.part).catch(() => {}); j.part = null; }
    }
    j.done = files.slice(0, i).reduce((a, f) => a + f.size, 0);
    return { i, off, have: j.done + off };
  }
  // Bytes of this batch already here from an earlier try.
  async stored(batch) {
    const j = this.journal[batch];
    if (!j) return 0;
    const st = j.part ? await fs.promises.stat(j.part).catch(() => null) : null;
    return (j.done || 0) + (st ? st.size : 0);
  }

  ask(link, info) {
    return new Promise((resolve) => {
      const id = 'o' + (++this.seq), offer = { view: { id, ...info } };
      const settle = offer.settle = (v) => {
        if (!this.offers.includes(offer)) return;
        clearTimeout(timer);
        link.waiters.delete(gone);
        this.offers = this.offers.filter((x) => x !== offer);
        this.changed();
        resolve(v);
      };
      const gone = () => { if (link.dead || link.ended) settle(false); };
      const timer = setTimeout(() => settle(false), DECISION_MS - 20000);
      link.waiters.add(gone);
      link.sock.read(0);
      this.offers.push(offer);
      this.emit('offer', offer.view);
      this.changed();
      gone();
    });
  }
  answer(id, yes) { const o = this.offers.find((x) => x.view.id === id); if (o) o.settle(!!yes); }

  async stop() {
    clearInterval(this.timer);
    this.stopping = true; // unfinished incoming files stay, to continue next time
    for (const t of this.transfers) if (t.dir === 'send') this.cancel(t.id); else if (t.link) t.link.close();
    for (const x of this.sessions) clearTimeout(x.timer);
    for (const o of [...this.offers]) o.settle(false);
    this.broadcast('bye');
    await new Promise((r) => setTimeout(r, 80));
    try { this.udp.close(); } catch {}
    this.server.close();
  }
}

function friendly(e) {
  if (e && e.code === 'ENOSPC') return 'Not enough free space';
  if (e && (e.code === 'EACCES' || e.code === 'EPERM')) return 'No permission to read or save a file';
  if (e && e.code === 'ENOENT') return 'A file was moved or deleted';
  return (e && e.message) || 'Something went wrong';
}

// Expands files and folders into the flat list the engine sends. Links are skipped.
async function collect(paths) {
  const out = [];
  const walk = async (p, name) => {
    const st = await fs.promises.lstat(p);
    if (st.isFile()) out.push({ name, size: st.size, mtime: Math.floor(st.mtimeMs), path: p });
    else if (st.isDirectory()) for (const n of (await fs.promises.readdir(p)).sort()) if (!JUNK.test(n)) await walk(path.join(p, n), name + '/' + n);
    if (out.length > MAX_FILES) throw new Error(`That is more than ${MAX_FILES} files. Zip the folder and send the zip.`);
  };
  for (const p of paths) await walk(p, path.basename(p));
  return out;
}

module.exports = { Engine, collect, safeParts, TCP_PORT };
