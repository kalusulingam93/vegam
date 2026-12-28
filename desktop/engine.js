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
const IDLE_MS = 30000;
const PEER_TTL = 10000;

const sha256 = (...parts) => {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest();
};
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

function deriveKeys(shared, commit, pubR, nonceR, pubS, nonceS) {
  const prk = hmac(sha256(commit, pubR, nonceR, pubS, nonceS), shared);
  const n = hmac(prk, 'sas').readUInt32BE(0) % 1000000;
  return { s2r: hmac(prk, 's2r'), r2s: hmac(prk, 'r2s'), code: String(n).padStart(6, '0') };
}

class Link {
  constructor(sock) {
    this.sock = sock;
    this.dead = null;
    this.waiters = new Set();
    sock.setNoDelay(true);
    const wake = () => { for (const w of [...this.waiters]) w(); };
    const die = (e) => { if (!this.dead) this.dead = e || new Error('Connection closed'); wake(); };
    sock.on('error', () => die(new Error('Connection lost')));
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
        reject(new Error('The other device stopped responding'));
      }, ms);
      this.waiters.add(done);
    });
  }
  async readN(n, ms) {
    if (n === 0) return Buffer.alloc(0);
    for (;;) {
      const b = this.sock.read(n);
      if (b && b.length === n) return b;
      if (b || this.ended || this.dead) throw this.dead || new Error('Connection closed');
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
}

// The sender commits to its key before seeing the receiver's, so an attacker in the
// middle cannot search for keys that make both 6-digit codes match.
async function handshakeSender(link) {
  const ec = crypto.createECDH('prime256v1');
  const pub = ec.generateKeys();
  const nonce = crypto.randomBytes(32);
  const commit = sha256(pub, nonce);
  await link.writeRaw(Buffer.from(JSON.stringify({ app: 'vegam', v: 1, commit: commit.toString('base64') })));
  const r = JSON.parse((await link.readRaw(HANDSHAKE_MS, 4096)).toString('utf8'));
  const rp = Buffer.from(r.pub, 'base64'), rn = Buffer.from(r.nonce, 'base64');
  if (rp.length !== 65 || rn.length !== 32) throw new Error('Unexpected data from the other device');
  await link.writeRaw(Buffer.from(JSON.stringify({ pub: pub.toString('base64'), nonce: nonce.toString('base64') })));
  const k = deriveKeys(ec.computeSecret(rp), commit, rp, rn, pub, nonce);
  link.secure(k.s2r, k.r2s);
  return k.code;
}

const readHello = async (link) => JSON.parse((await link.readRaw(HANDSHAKE_MS, 4096)).toString('utf8'));

async function handshakeReceiver(link, h) {
  if (h.app !== 'vegam' || h.v !== 1) throw new Error('The other device has a different app version');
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
  return k.code;
}

// Turns a name sent by another device into a path that cannot leave the save folder.
function safeParts(name) {
  const parts = String(name).split(/[\\/]+/).map((p) => {
    let s = p.replace(/[\u0000-\u001f\u007f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, '_').replace(/[. ]+$/, '').trim();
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
  constructor({ id, name, os: osName, saveDir }) {
    super();
    Object.assign(this, { id, name, osName, saveDir });
    this.peers = new Map();
    this.transfers = [];
    this.offer = null;
    this.notice = '';
    this.seq = 0;
    this.calls = new Map(); // token -> function that takes the connection we asked for
    this.answered = new Set();
  }

  async start() {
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

  packet(kind, extra) {
    return Buffer.from(JSON.stringify({ app: 'vegam', v: 1, kind, id: this.id, name: this.name, os: this.osName, port: this.port, ips: interfaces().map((i) => i.ip).slice(0, 8), ...extra }));
  }
  udpSend(kind, addr, extra) {
    try { this.udp.send(this.packet(kind, extra), UDP_PORT, addr, () => {}); } catch {}
  }
  broadcast(kind) { for (const i of interfaces()) this.udpSend(kind, i.bcast); }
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
    this.peers.set(id, { id, name: String(m.name || 'Device').slice(0, 40), os: String(m.os || '').slice(0, 12), addr: addrs[0], addrs, port: m.port, seen: Date.now() });
    if (m.kind === 'call' && m.to === this.id && typeof m.token === 'string') this.callBack(addrs, m.port, m.token.slice(0, 64));
    // Answer directly: some routers drop broadcasts in one direction.
    if (m.kind === 'here') this.udpSend('reply', r.address);
    this.changed();
  }

  changed() { this.emit('state'); }
  state() {
    return {
      self: { name: this.name, os: this.osName, ips: interfaces().map((i) => i.ip), port: this.port, saveDir: this.saveDir },
      peers: [...this.peers.values()].map(({ id, name, os: o, addr }) => ({ id, name, os: o, addr })).sort((a, b) => a.name.localeCompare(b.name)),
      transfers: this.transfers.map(({ link, ...t }) => t),
      offer: this.offer && this.offer.view,
      notice: this.notice,
    };
  }

  newTransfer(dir, peer, link) {
    const t = { id: String(++this.seq), dir, peer, status: 'connecting', code: '', bytes: 0, total: 0, files: 0, fileIndex: 0, current: '', speed: 0, error: '', link };
    this.transfers.unshift(t);
    this.transfers = this.transfers.filter((x, i) => i < 30 || !Engine.finished(x));
    return t;
  }
  static finished(t) { return ['done', 'failed', 'declined', 'cancelled'].includes(t.status); }
  progress(t, n) {
    t.bytes += n;
    const now = Date.now();
    if (!t._t) { t._t = t._start = now; t._b = t.bytes; }
    if (now - t._t >= 400) {
      const inst = (t.bytes - t._b) * 1000 / (now - t._t);
      t.speed = t.speed ? t.speed * 0.6 + inst * 0.4 : inst;
      t._t = now; t._b = t.bytes;
      this.changed();
    }
  }
  finish(t, status, error = '') {
    if (Engine.finished(t)) return;
    if (status === 'done' && t._start) t.speed = t.total * 1000 / Math.max(1, Date.now() - t._start);
    t.status = status; t.error = error;
    this.changed();
  }
  active() { return this.transfers.some((t) => !Engine.finished(t)); }
  cancel(id) {
    const t = this.transfers.find((x) => x.id === id);
    if (!t || Engine.finished(t)) return;
    this.finish(t, 'cancelled');
    if (t.link) t.link.close();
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
      try { await link.writeRaw(Buffer.from(JSON.stringify({ app: 'vegam', v: 1, call: token }))); } catch { link.close(); return; }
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
      throw new Error(`This Mac is blocking Vegam. In System Settings > Privacy & Security > Local Network, turn Vegam off and on again, then quit and reopen Vegam. (${tried.join(', ')})`);
    }
    throw new Error(`Could not connect. Check that Vegam is open on the other device, both are on the same Wi-Fi, and no VPN is on. (${tried.join(', ')})`);
  }

  async sendTo(addrs, port, peerName, files, peerId) {
    const t = this.newTransfer('send', peerName, null);
    t.files = files.length;
    t.total = files.reduce((a, f) => a + f.size, 0);
    let link = null;
    this.changed();
    try {
      link = await this.connectTo([].concat(addrs), port, peerId, t);
      t.code = await handshakeSender(link);
      await link.sendJson({ id: this.id, name: this.name, os: this.osName, files: files.map((f) => ({ name: f.name, size: f.size })) });
      if (!Engine.finished(t)) t.status = 'waiting';
      this.changed();
      const a = await link.recvJson(DECISION_MS);
      if (!a.accept) {
        this.finish(t, a.reason === 'busy' ? 'failed' : 'declined', a.reason === 'busy' ? 'The other device is busy. Try again.' : '');
        return t;
      }
      if (!Engine.finished(t)) t.status = 'active';
      const buf = Buffer.allocUnsafe(CHUNK);
      for (let i = 0; i < files.length; i++) {
        t.fileIndex = i + 1; t.current = files[i].name;
        let left = files[i].size;
        if (!left) continue;
        const fh = await fs.promises.open(files[i].path, 'r');
        try {
          while (left > 0) {
            const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, left), null);
            if (!bytesRead) throw new Error(`“${files[i].name}” changed while sending`);
            await link.send(1, buf.subarray(0, bytesRead));
            left -= bytesRead;
            this.progress(t, bytesRead);
          }
        } finally { await fh.close(); }
      }
      const d = await link.recvJson(DECISION_MS);
      if (!d.done) throw new Error('The other device could not save the files');
      this.finish(t, 'done');
    } catch (e) {
      this.finish(t, 'failed', friendly(e));
    } finally { if (link) link.close(); }
    return t;
  }

  async incoming(sock) {
    const link = new Link(sock);
    let h;
    try { h = await readHello(link); } catch { link.close(); return; }
    if (h && typeof h.call === 'string') {
      const take = this.calls.get(h.call);
      this.calls.delete(h.call);
      if (take) take(link); else link.close();
      return;
    }
    return this.receive(link, h);
  }

  async receive(link, hello) {
    const sock = link.sock;
    let t = null, part = null, fh = null;
    try {
      const code = await handshakeReceiver(link, hello || await readHello(link));
      const o = await link.recvJson(HANDSHAKE_MS);
      const files = o.files;
      if (!Array.isArray(files) || !files.length || files.length > MAX_FILES ||
          !files.every((f) => f && typeof f.name === 'string' && Number.isSafeInteger(f.size) && f.size >= 0)) {
        throw new Error('Unexpected data from the other device');
      }
      if (this.offer) { await link.sendJson({ accept: false, reason: 'busy' }); sock.end(); return; }
      const peer = String(o.name || 'Device').slice(0, 40);
      const total = files.reduce((a, f) => a + f.size, 0);
      const ok = await this.ask(link, { peer, os: String(o.os || '').slice(0, 12), code, files: files.length, total, names: files.slice(0, 5).map((f) => safeParts(f.name).join('/')) });
      if (link.dead || link.ended) return;
      if (!ok) { await link.sendJson({ accept: false }); sock.end(); return; }
      t = this.newTransfer('receive', peer, link);
      Object.assign(t, { status: 'active', code, total, files: files.length });
      await fs.promises.mkdir(this.saveDir, { recursive: true });
      await link.sendJson({ accept: true });
      this.changed();
      const tops = new Map();
      for (let i = 0; i < files.length; i++) {
        const parts = safeParts(files[i].name);
        if (parts.length > 1) {
          if (!tops.has(parts[0])) tops.set(parts[0], path.basename(uniquePath(path.join(this.saveDir, parts[0]))));
          parts[0] = tops.get(parts[0]);
        }
        const want = path.join(this.saveDir, ...parts);
        t.fileIndex = i + 1; t.current = parts.join('/');
        await fs.promises.mkdir(path.dirname(want), { recursive: true });
        part = uniquePath(path.join(path.dirname(want), `.vegam-${crypto.randomBytes(6).toString('hex')}.part`));
        fh = await fs.promises.open(part, 'wx');
        let left = files[i].size;
        while (left > 0) {
          const m = await link.recv(IDLE_MS);
          if (m.type !== 1 || !m.body.length || m.body.length > left) throw new Error('Unexpected data from the other device');
          let off = 0;
          while (off < m.body.length) off += (await fh.write(m.body, off)).bytesWritten;
          left -= m.body.length;
          this.progress(t, m.body.length);
        }
        await fh.close(); fh = null;
        await fs.promises.rename(part, uniquePath(want)); part = null;
      }
      await link.sendJson({ done: true });
      this.finish(t, 'done');
      sock.end();
      setTimeout(() => link.close(), 3000).unref();
    } catch (e) {
      if (t) this.finish(t, 'failed', friendly(e));
      link.close();
    } finally {
      if (fh) await fh.close().catch(() => {});
      if (part) await fs.promises.unlink(part).catch(() => {});
    }
  }

  ask(link, info) {
    return new Promise((resolve) => {
      const id = 'o' + (++this.seq);
      const settle = (v) => {
        if (!this.offer || this.offer.view.id !== id) return;
        clearTimeout(timer);
        link.waiters.delete(gone);
        this.offer = null;
        this.changed();
        resolve(v);
      };
      const gone = () => { if (link.dead || link.ended) settle(false); };
      const timer = setTimeout(() => settle(false), DECISION_MS - 20000);
      link.waiters.add(gone);
      link.sock.read(0);
      this.offer = { view: { id, ...info }, settle };
      this.emit('offer', this.offer.view);
      this.changed();
      gone();
    });
  }
  answer(id, yes) { if (this.offer && this.offer.view.id === id) this.offer.settle(!!yes); }

  async stop() {
    clearInterval(this.timer);
    for (const t of this.transfers) this.cancel(t.id);
    if (this.offer) this.offer.settle(false);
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
    if (st.isFile()) out.push({ name, size: st.size, path: p });
    else if (st.isDirectory()) for (const n of (await fs.promises.readdir(p)).sort()) await walk(path.join(p, n), name + '/' + n);
    if (out.length > MAX_FILES) throw new Error(`That is more than ${MAX_FILES} files. Zip the folder and send the zip.`);
  };
  for (const p of paths) await walk(p, path.basename(p));
  return out;
}

module.exports = { Engine, collect, safeParts, TCP_PORT };
