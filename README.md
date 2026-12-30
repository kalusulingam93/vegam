# Vegam

**வேகம்:** Android, Windows, Mac சாதனங்களுக்கு இடையே Wi-Fi அல்லது hotspot மூலம் கோப்புகளை அனுப்பும் இலவச, திறந்த மூல செயலி.
இணையம் தேவையில்லை. கணக்கு தேவையில்லை. கோப்புகள் வேறு எந்த server-க்கும் செல்லாது.

[![Download for Android](https://img.shields.io/badge/Download-Android-2E7D32?style=for-the-badge&logo=android&logoColor=white)](https://github.com/kalusulingam93/vegam/releases/latest/download/Vegam-Android.apk)
[![Download for Windows](https://img.shields.io/badge/Download-Windows-1565C0?style=for-the-badge)](https://github.com/kalusulingam93/vegam/releases/latest/download/Vegam-Windows-Setup.exe)
[![Download for Mac (M1 or newer)](https://img.shields.io/badge/Download-Mac_(M1_or_newer)-424242?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/kalusulingam93/vegam/releases/latest/download/Vegam-Mac-arm64.dmg)

Older computers: see [all downloads](#1-download).

Free, open-source file sharing between Android, Windows and Mac over local Wi-Fi or a hotspot. No internet, no
account and no server: files go straight from one device to the other, encrypted. The first time two devices meet, both
people compare a 6-digit code.

> **Beta.** It uses standard encryption but has not had an independent security review. Please report problems in
> [Issues](https://github.com/kalusulingam93/vegam/issues).

## 1. Download

**Version 1.5.0**

| Device | File |
|---|---|
| Android 10 or later | [Vegam-Android.apk](https://github.com/kalusulingam93/vegam/releases/latest/download/Vegam-Android.apk) |
| Windows 10 or 11, 64-bit (most computers) | [Vegam-Windows-Setup.exe](https://github.com/kalusulingam93/vegam/releases/latest/download/Vegam-Windows-Setup.exe) |
| Windows 10, 32-bit (old computers) | [Vegam-Windows-32bit-Setup.exe](https://github.com/kalusulingam93/vegam/releases/latest/download/Vegam-Windows-32bit-Setup.exe) |
| Mac, M1 or newer | [Vegam-Mac-arm64.dmg](https://github.com/kalusulingam93/vegam/releases/latest/download/Vegam-Mac-arm64.dmg) |
| Mac, older Intel | [Vegam-Mac-x64.dmg](https://github.com/kalusulingam93/vegam/releases/latest/download/Vegam-Mac-x64.dmg) |

Not sure which Windows file? Open Settings > System > About and look at "System type".

The 32-bit file uses Electron 43, the last version made for 32-bit Windows, so it will stop getting security updates. It has
been checked on a 64-bit computer, not yet on a real 32-bit one.

Do not install `Vegam-Android-testkey.apk` from older releases. Use the Android link above.

## 2. Install

| Device | If you see a warning |
|---|---|
| Android | Allow your browser to "Install unknown apps" |
| Windows | Choose "More info", then "Run anyway" |
| Mac | Drag the app to Applications and open it. If it is blocked, go to System Settings > Privacy & Security > **Open Anyway** |

The Windows and Mac files do not have a paid signature yet, which is why the warning appears. Continue past it only for
files downloaded from the links above.

**Important:**
- **Windows firewall:** when asked, allow both **Private** and **Public** networks. Otherwise files cannot reach the computer.
- **Mac:** when asked to "find devices on your local network", choose **Allow**.
- **Android:** if you have version 1.2 or older, uninstall it once before installing this one. From 1.3 onwards, new versions
  install over the old one. Files you have received stay in Downloads.

## 3. Use

1. Open Vegam on both devices. Choose **Send** on the device that has the files and **Receive** on the other.
2. If both are on the same Wi-Fi or hotspot, they show **Connected** by themselves. If not, Vegam tells you what to turn on:
   - **Phone to phone:** on the receiving phone, tap **Turn on hotspot**. On the sending phone, tap **Scan to connect** and scan
     the QR code.
   - **Phone and computer:** on the phone, tap **Turn on hotspot**. On the computer, type the 8-character code. (If the phone is
     sending, choose **Computer** on it first.)
   - There is no need to open the phone's hotspot settings. The phone asks for permission the first time. This hotspot has no
     internet; **Change device > Disconnect** puts everything back.
   - Then choose the files and tap **Send**.
3. **The first time only:** check that both screens show the **same 6-digit code**. Tap **Accept** on the receiving device and
   **Yes, same code** on the sending device. If the codes differ, cancel. After that the device is **trusted**: no code is
   shown and only Accept is needed.
4. The files are in the **Downloads > Vegam** folder.

**The other device does not appear:** turn off any VPN. Office, college and hotel Wi-Fi may block devices from reaching each
other; use a hotspot instead. You can also type the address shown on the other device under **Not in the list?**

**Several devices:** every device on the network with Vegam open appears in the list. While one transfer is running you can tap
**Send** next to another device. The same files stay selected; use **Change files** for different ones. The list shows who has
received them.

**Switching devices:** tap **Change device** at the top. The Back arrow returns to the Send / Receive page.

**Highest speed:** the green mark on the dial is the best speed held for a full second.

**Removing a trusted device:** tap your device's name at the top, then **Forget**.

**Versions:** use the same recent version (1.2 or later) on both devices. Older versions cannot talk to newer ones.

**If the connection drops:** on Vegam's hotspot the app rejoins by itself. It keeps trying for 2 minutes and continues from where
it stopped. After that, tap **Send again**.

**Mac apps and folders with many files:** Vegam on Mac and Windows zips them before sending. On a phone, **Choose folder** sends
the folder as it is. Android does not allow choosing the whole `Download` folder, but folders inside it are fine.

**For the best speed:** use 5 GHz Wi-Fi or a 5 GHz hotspot.

## 4. Not available yet

- iPhone and iPad.

## Developers

Build steps and signing are in [docs/BUILD.md](docs/BUILD.md). Changes are welcome: open an issue first for anything
large, and run the tests listed there before a pull request.

`desktop/engine.js` and `android/.../core/` implement the same protocol: UDP 47800 discovery, TCP 47801 transfer, P-256 ECDH with a commit-then-reveal 6-digit code, AES-256-GCM frames. The hotspot is a Wi-Fi Direct group (`Net.java`); `desktop/wifi.js` joins it. The network name is derived from the code. `ui/qr.js` is qrcode-generator (MIT), QR reading uses ZXing (Apache 2.0). After both people confirm the code once, each side keeps a shared key and proves it on every later connection. Icons are generated from `brand/icon.svg` by `tools/icon.py`. It uses standard primitives but has not had an independent security review.

## License

[MIT](LICENSE). Included work by others: qrcode-generator (MIT), ZXing (Apache 2.0) and the fonts in `ui/fonts` (SIL Open
Font License, see `ui/fonts/OFL.txt`).
