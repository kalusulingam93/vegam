# Build and sign

Every push to `main` builds the apps as a check, unless the commit message has `[skip ci]`.
To publish, use **Actions > Build Vegam > Run workflow**: it builds everything and makes a release. The download links in the
README always open the newest release. Before publishing a new version, put its signed Android app in `app/` or set `VEGAM_KEY`.

The 32-bit Windows installer uses Electron 43, the last version made for 32-bit Windows.

## Tests

Node.js is enough; run from the repository root:

```
node tests/zip.test.js
node tests/wifi.test.js
node tests/desktop.test.js
```

`tests/cross.test.js` checks the desktop engine against the Android one and `tests/phone.py` walks through the app on an
emulator.

## Desktop

```
cd desktop
npm ci
npm start        # try it
npm run win      # installer, on Windows
npm run win32    # installer for 32-bit Windows
npm run mac      # disk images, on a Mac
```

## Android signing key

Without a key the workflow makes `Vegam-Android-testkey.apk`, which is only for testing. For a build that updates the
published app, the owner adds a repository secret named `VEGAM_KEY`
(Settings > Secrets and variables > Actions). Its value is the password, a colon, then the PKCS12 file in base64.
Never commit the key.
