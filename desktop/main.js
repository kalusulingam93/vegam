'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Notification, powerSaveBlocker, Menu, session } = require('electron');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { Engine, collect, TCP_PORT } = require('./engine.js');
const { Wifi } = require('./wifi.js');
const { needsZip, zip, cleanZips } = require('./zip.js');

let win, engine, wifi, picked = [], pickedName = '', pickedNote = '', zipping = '', job = 0, notice = '', blocker = null, timer = null, quitting = false;
const cfgPath = () => path.join(app.getPath('userData'), 'device.json');
function config() {
  try {
    const c = JSON.parse(fs.readFileSync(cfgPath(), 'utf8'));
    if (c.id && c.name) return c;
  } catch {}
  return { id: crypto.randomBytes(8).toString('hex'), name: os.hostname().replace(/\.local$/, '').slice(0, 40) || 'Computer' };
}
const save = (c) => fs.writeFileSync(cfgPath(), JSON.stringify(c));

function push() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    const busy = engine.active();
    if (busy && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
    if (!busy && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
    if (!win || win.isDestroyed()) return;
    const s = engine.state();
    s.notice = notice || s.notice;
    s.version = app.getVersion();
    s.net = wifi.state();
    s.picked = { count: picked.length, size: picked.reduce((a, f) => a + f.size, 0), name: pickedName, note: pickedNote, zipping };
    win.webContents.send('state', s);
  }, 60);
}
async function choose(paths) {
  const mine = ++job;
  const ready = [], zipped = [];
  notice = '';
  try {
    for (const p of paths) {
      if (!await needsZip(p)) { ready.push(p); continue; }
      zipping = path.basename(p);
      push();
      ready.push(await zip(p));
      zipped.push(path.basename(p));
      if (mine !== job) return;
    }
    const files = await collect(ready);
    if (mine !== job) return;
    if (!files.length) throw new Error('There are no files in that folder.');
    picked = files;
    pickedName = ready.length === 1 ? path.basename(ready[0]) : `${path.basename(ready[0])} and ${ready.length - 1} more`;
    pickedNote = zipped.length ? 'zipped to send faster' : '';
  } catch (e) { if (mine === job) notice = e.message; }
  if (mine === job) zipping = '';
  push();
}
async function browse(kind) {
  const r = await dialog.showOpenDialog(win, { properties: [kind, 'multiSelections'] });
  if (!r.canceled) choose(r.filePaths);
}
const commands = {
  ready: push,
  pick: () => browse('openFile'),
  pickDir: () => browse('openDirectory'),
  clearPicked: () => { job++; zipping = ''; picked = []; notice = ''; push(); },
  send: (id) => picked.length && engine.sendToPeer(id, picked),
  sendAddr: (a) => picked.length && engine.sendTo(a, TCP_PORT, a, picked),
  sendAll: () => picked.length && engine.sendToAll(picked),
  confirm: (id) => engine.confirm(id),
  forget: (id) => engine.forget(id),
  mail: () => shell.openExternal('mailto:connect.kalas@gmail.com?subject=Vegam'),
  join: (code) => wifi.start(code),
  leave: () => wifi.leave(),
  accept: (id) => engine.answer(id, true),
  decline: (id) => engine.answer(id, false),
  cancel: (id) => engine.cancel(id),
  again: (id) => engine.again(id),
  clearFinished: () => engine.clearFinished(),
  open: () => { fs.mkdirSync(engine.saveDir, { recursive: true }); shell.openPath(engine.saveDir); },
  rename: (n) => { engine.name = String(n).slice(0, 40); save({ id: engine.id, name: engine.name }); push(); },
};

function openWindow() {
  win = new BrowserWindow({
    width: 980, height: 680, minWidth: 380, minHeight: 520, title: 'Vegam', autoHideMenuBar: true,
    backgroundColor: '#33362f', ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 20 } } : {}),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (quitting || !engine.active()) return;
    const r = dialog.showMessageBoxSync(win, { type: 'question', message: 'Files are still moving', detail: 'If you quit now, the transfer stops. Send it again later and it continues from there.', buttons: ['Keep going', 'Quit'], defaultId: 0, cancelId: 0 });
    if (r === 0) e.preventDefault();
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

// Vegam never talks to the internet, so the browser engine inside it must not either.
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('no-proxy-server');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    app.setAppUserModelId('app.vegam');
    const c = config();
    save(c);
    engine = new Engine({ ...c, os: { darwin: 'mac', win32: 'windows' }[process.platform] || 'linux', saveDir: path.join(app.getPath('downloads'), 'Vegam'), stateFile: path.join(app.getPath('userData'), 'unfinished.json'), pairsFile: path.join(app.getPath('userData'), 'trusted.json') });
    wifi = new Wifi({ changed: push, moved: () => engine.moved(), active: () => engine.active() });
    session.defaultSession.setSpellCheckerEnabled(false);
    cleanZips();
    engine.on('state', push);
    const tell = (title, body) => {
      if (!win || win.isDestroyed() || win.isFocused()) return;
      win.flashFrame(true);
      const n = new Notification({ title, body });
      n.on('click', () => { if (win.isMinimized()) win.restore(); win.show(); win.focus(); });
      n.show();
    };
    engine.on('offer', (o) => tell(`${o.peer} wants to send files`, 'Open Vegam to accept or decline.'));
    engine.on('finished', (t) => tell(t.status === 'done' ? 'Files received' : 'Files not received', t.status === 'done' ? `${t.files === 1 ? '1 file' : `${t.files} files`} from ${t.peer}. Saved in Downloads, Vegam.` : t.error));
    ipcMain.on('cmd', (_e, name, arg) => { if (Object.hasOwn(commands, name)) commands[name](arg); });
    ipcMain.on('drop', (_e, paths) => choose(paths));
    await engine.start();
    openWindow();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (e) => {
    if (quitting || !engine) return;
    e.preventDefault();
    quitting = true;
    engine.stop().then(() => Promise.race([wifi.leave(), new Promise((r) => setTimeout(r, 8000))])).finally(() => { cleanZips(); app.quit(); });
  });
}
