'use strict';
// Turns Mac apps and folders with very many files into one zip before sending. One big file
// travels much faster than thousands of small ones, and a zip keeps the links a Mac app needs.
const fs = require('fs'), os = require('os'), path = require('path');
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
  if (process.platform === 'win32') return [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-a', '-c', '-f', out, './' + name], dir];
  return ['zip', ['-q', '-r', '-y', '-1', out, './' + name], dir];
}

async function zip(src) {
  await fs.promises.mkdir(ROOT, { recursive: true });
  const dir = await fs.promises.mkdtemp(path.join(ROOT, 'z-'));
  const out = path.join(dir, path.basename(src) + '.zip');
  const [cmd, args, cwd] = command(src, out);
  await new Promise((ok, bad) => execFile(cmd, args, { cwd }, (e) => {
    if (!e) return ok();
    fs.rmSync(dir, { recursive: true, force: true });
    bad(new Error(`Could not zip “${path.basename(src)}”. Check that there is enough free space.`));
  }));
  return out;
}

const cleanZips = () => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} };
module.exports = { needsZip, zip, cleanZips };
