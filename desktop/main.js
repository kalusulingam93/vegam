'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Notification, powerSaveBlocker, Menu } = require('electron');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { Engine, collect, TCP_PORT } = require('./engine.js');

let win, engine, picked = [], pickedName = '', notice = '', blocker = null, timer = null, quitting = false;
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
    s.picked = { count: picked.length, size: picked.reduce((a, f) => a + f.size, 0), name: pickedName };
    win.webContents.send('state', s);
  }, 60);
}
async function choose(paths) {
  try {
    const files = await collect(paths);
    if (!files.length) throw new Error('There are no files in that folder.');
    picked = files; notice = '';
    pickedName = paths.length === 1 ? path.basename(paths[0]) : `${path.basename(paths[0])} and ${paths.length - 1} more`;
  } catch (e) { notice = e.message; }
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
  clearPicked: () => { picked = []; notice = ''; push(); },
  send: (id) => picked.length && engine.sendToPeer(id, picked),
  sendAddr: (a) => picked.length && engine.sendTo(a, TCP_PORT, a, picked),
  accept: (id) => engine.answer(id, true),
  decline: (id) => engine.answer(id, false),
  cancel: (id) => engine.cancel(id),
  clearFinished: () => engine.clearFinished(),
  open: () => { fs.mkdirSync(engine.saveDir, { recursive: true }); shell.openPath(engine.saveDir); },
  rename: (n) => { engine.name = String(n).slice(0, 40); save({ id: engine.id, name: engine.name }); push(); },
};

function openWindow() {
  win = new BrowserWindow({
    width: 560, height: 760, minWidth: 360, minHeight: 480, title: 'Vegam', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    app.setAppUserModelId('app.vegam');
    const c = config();
    save(c);
    engine = new Engine({ ...c, os: { darwin: 'mac', win32: 'windows' }[process.platform] || 'linux', saveDir: path.join(app.getPath('downloads'), 'Vegam') });
    engine.on('state', push);
    engine.on('offer', (o) => {
      if (!win || win.isFocused()) return;
      win.flashFrame(true);
      const n = new Notification({ title: `${o.peer} wants to send files`, body: 'Open Vegam to accept or decline.' });
      n.on('click', () => { if (win.isMinimized()) win.restore(); win.show(); win.focus(); });
      n.show();
    });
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
    engine.stop().finally(() => app.quit());
  });
}
