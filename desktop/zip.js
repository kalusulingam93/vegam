'use strict';
// Turns Mac apps and folders with very many files into one zip before sending. One big file
// travels much faster than thousands of small ones, and a zip keeps the links a Mac app needs.
const fs = require('fs'), os = require('os'), path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');
const LIMIT = 200;
const ROOT = path.join(os.tmpdir(), 'vegam-zip');

async function needsZip(p) {
  if (!(await fs.promises.lstat(p)).isDirectory()) return false;
  if (/\.app$/i.test(p)) return true;
  let n = 0;
  const walk = async (d) => {
    for (const e of await fs.promises.readdir(d, { withFileTypes: true })) {
      if (e.isSymbolicLink() || ++n > LIMIT) return true;
      if (e.isDirectory() && await walk(path.join(d, e.name))) return true;
    }
    return false;
  };
  return walk(p);
}

function command(src, out) {
  const dir = path.dirname(src), name = path.basename(src);
  if (process.platform === 'darwin') return ['/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', src, out], dir];
  return ['zip', ['-q', '-r', '-y', '-1', out, './' + name], dir];
}

// A plain zip without compression, for Windows, whose own tar cannot read names such as Tamil
// ones. Links are skipped. Sizes over 4 GB use the Zip64 fields.
async function store(src, out) {
  const BIG = 0xffffffff, dir = path.dirname(src), list = [];
  const fh = await fs.promises.open(out, 'wx');
  let at = 0;
  const put = async (b) => { for (let w = 0; w < b.length;) w += (await fh.write(b, w, b.length - w, at + w)).bytesWritten; at += b.length; };
  const wide = (...n) => { const b = Buffer.alloc(4 + 8 * n.length); b.writeUInt16LE(1); b.writeUInt16LE(8 * n.length, 2); n.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), 4 + 8 * i)); return b; };
  const add = async (p) => {
    const st = await fs.promises.lstat(p), folder = st.isDirectory();
    if (!folder && !st.isFile()) return;
    const name = Buffer.from(path.relative(dir, p).split(path.sep).join('/') + (folder ? '/' : '')), n = folder ? 0 : st.size, d = new Date(Math.max(st.mtimeMs, 315619200000));
    const time = d.getHours() << 11 | d.getMinutes() << 5 | d.getSeconds() >> 1, date = (d.getFullYear() - 1980) << 9 | (d.getMonth() + 1) << 5 | d.getDate();
    const e = { name, n, time, date, start: at, crc: 0, folder }, extra = n >= BIG ? wide(n, n) : Buffer.alloc(0), h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50); h.writeUInt16LE(n >= BIG ? 45 : 20, 4); h.writeUInt16LE(0x800, 6); h.writeUInt16LE(time, 10); h.writeUInt16LE(date, 12);
    h.writeUInt32LE(Math.min(n, BIG), 18); h.writeUInt32LE(Math.min(n, BIG), 22); h.writeUInt16LE(name.length, 26); h.writeUInt16LE(extra.length, 28);
    await put(Buffer.concat([h, name, extra]));
    list.push(e);
    if (folder) { for (const x of (await fs.promises.readdir(p)).sort()) await add(path.join(p, x)); return; }
    const from = await fs.promises.open(p, 'r'), buf = Buffer.allocUnsafe(1 << 20);
    try {
      for (let left = n; left > 0;) {
        const { bytesRead } = await from.read(buf, 0, Math.min(buf.length, left), null);
        if (!bytesRead) throw new Error(`“${path.basename(p)}” changed while zipping. Try again.`);
        const b = buf.subarray(0, bytesRead);
        e.crc = zlib.crc32(b, e.crc);
        await put(b);
        left -= bytesRead;
      }
    } finally { await from.close(); }
    const c = Buffer.alloc(4);
    c.writeUInt32LE(e.crc);
    await fh.write(c, 0, 4, e.start + 14);
  };
  try {
    await add(src);
    const cd = at;
    for (const e of list) {
      const extra = e.n >= BIG || e.start >= BIG ? wide(...(e.n >= BIG ? [e.n, e.n] : []), ...(e.start >= BIG ? [e.start] : [])) : Buffer.alloc(0), h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50); h.writeUInt16LE(45, 4); h.writeUInt16LE(extra.length ? 45 : 20, 6); h.writeUInt16LE(0x800, 8); h.writeUInt16LE(e.time, 12); h.writeUInt16LE(e.date, 14); h.writeUInt32LE(e.crc, 16);
      h.writeUInt32LE(Math.min(e.n, BIG), 20); h.writeUInt32LE(Math.min(e.n, BIG), 24); h.writeUInt16LE(e.name.length, 28); h.writeUInt16LE(extra.length, 30); h.writeUInt32LE(e.folder ? 16 : 0, 38); h.writeUInt32LE(Math.min(e.start, BIG), 42);
      await put(Buffer.concat([h, e.name, extra]));
    }
    const len = at - cd, z = at;
    if (list.length >= 0xffff || at >= BIG) {
      const b = Buffer.alloc(76);
      b.writeUInt32LE(0x06064b50); b.writeBigUInt64LE(44n, 4); b.writeUInt16LE(45, 12); b.writeUInt16LE(45, 14);
      b.writeBigUInt64LE(BigInt(list.length), 24); b.writeBigUInt64LE(BigInt(list.length), 32); b.writeBigUInt64LE(BigInt(len), 40); b.writeBigUInt64LE(BigInt(cd), 48);
      b.writeUInt32LE(0x07064b50, 56); b.writeBigUInt64LE(BigInt(z), 64); b.writeUInt32LE(1, 72);
      await put(b);
    }
    const end = Buffer.alloc(22), k = Math.min(list.length, 0xffff);
    end.writeUInt32LE(0x06054b50); end.writeUInt16LE(k, 8); end.writeUInt16LE(k, 10); end.writeUInt32LE(Math.min(len, BIG), 12); end.writeUInt32LE(Math.min(cd, BIG), 16);
    await put(end);
  } catch (e) {
    if (e.code === 'ENOSPC') throw new Error('Not enough free space to zip that folder.');
    throw e;
  } finally { await fh.close(); }
}

async function zip(src) {
  await fs.promises.mkdir(ROOT, { recursive: true });
  const dir = await fs.promises.mkdtemp(path.join(ROOT, 'z-'));
  const out = path.join(dir, path.basename(src) + '.zip');
  if (process.platform === 'win32') {
    try { await store(src, out); } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
    return out;
  }
  const [cmd, args, cwd] = command(src, out);
  await new Promise((ok, bad) => execFile(cmd, args, { cwd }, (e) => {
    if (!e) return ok();
    fs.rmSync(dir, { recursive: true, force: true });
    bad(new Error(`Could not zip “${path.basename(src)}”. Check that there is enough free space.`));
  }));
  return out;
}

const cleanZips = () => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} };
module.exports = { store, needsZip, zip, cleanZips };
