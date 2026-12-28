const { store, needsZip, zip, cleanZips } = require('../desktop/zip.js');
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), { execFileSync } = require('child_process');
(async () => {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'vz-')), win = process.platform === 'win32';
  const app = path.join(t, 'My App.app'); fs.mkdirSync(path.join(app, 'Contents/v1'), { recursive: true }); fs.writeFileSync(path.join(app, 'Contents/v1/run'), 'hi', { mode: 0o755 });
  if (!win) fs.symlinkSync('v1', path.join(app, 'Contents/Current'));
  const many = path.join(t, 'பல'); fs.mkdirSync(many); for (let i = 0; i < 250; i++) fs.writeFileSync(path.join(many, `${i}.txt`), 'x' + i);
  const few = path.join(t, 'few'); fs.mkdirSync(few); fs.writeFileSync(path.join(few, 'a'), 'a');
  assert(await needsZip(app)); assert(await needsZip(many)); assert(!await needsZip(few)); assert(!await needsZip(path.join(few, 'a')));
  const z = await zip(app); assert.equal(path.basename(z), 'My App.app.zip'); const o = path.join(t, 'out'); fs.mkdirSync(o);
  const un = (f) => win ? execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:F, $env:O)'], { env: { ...process.env, F: f, O: o } }) : process.platform === 'darwin' ? execFileSync('ditto', ['-x', '-k', f, o]) : execFileSync('unzip', ['-q', f, '-d', o]);
  un(z); assert.equal(fs.readFileSync(path.join(o, 'My App.app/Contents/v1/run'), 'utf8'), 'hi');
  if (!win) { assert.equal(fs.readlinkSync(path.join(o, 'My App.app/Contents/Current')), 'v1'); assert(fs.statSync(path.join(o, 'My App.app/Contents/v1/run')).mode & 0o100); }
  un(await zip(many)); assert.equal(fs.readdirSync(path.join(o, 'பல')).length, 250);
  assert.equal(fs.readFileSync(path.join(o, 'பல/249.txt'), 'utf8'), 'x249');
  const own = path.join(t, 'own.zip'); await store(many, own); fs.rmSync(path.join(o, 'பல'), { recursive: true }); un(own); assert.equal(fs.readdirSync(path.join(o, 'பல')).length, 250); assert.equal(fs.readFileSync(path.join(o, 'பல/77.txt'), 'utf8'), 'x77');
  cleanZips(); assert(!fs.existsSync(z)); fs.rmSync(t, { recursive: true }); console.log('ok zip keeps links, permissions and Tamil names');
})().catch((e) => { console.error(e); process.exit(1); });
