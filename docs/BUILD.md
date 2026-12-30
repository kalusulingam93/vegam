# Build and sign

Every push to `main` builds the Android and Mac apps and publishes them as a release, unless the commit message has
`[skip ci]`. The Windows installer is built only when started by hand: **Actions > Build Vegam > Run workflow**.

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
npm run mac      # disk images, on a Mac
```

## Android signing key

Without a key the workflow makes `Vegam-Android-testkey.apk`, which is only for testing. For a build that updates the
published app, the owner adds a repository secret named `VEGAM_KEY`
(Settings > Secrets and variables > Actions). Its value is the password, a colon, then the PKCS12 file in base64.
Never commit the key.
