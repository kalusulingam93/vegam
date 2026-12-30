// Settings for the 32-bit Windows installer. Electron 43 is the last version made for 32-bit Windows.
const { build } = require('./package.json');
module.exports = {
  ...build,
  electronVersion: '43.10.1',
  directories: { output: 'dist32' },
  win: { ...build.win, artifactName: 'Vegam-Windows-32bit-Setup.${ext}' },
};
