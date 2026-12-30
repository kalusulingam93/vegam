# Vegam

**வேகம்:** Android, Windows, Mac சாதனங்களுக்கு இடையே Wi-Fi அல்லது hotspot மூலம் கோப்புகளை அனுப்பும் இலவச, திறந்த மூல செயலி.
இணையம் தேவையில்லை. கணக்கு தேவையில்லை. கோப்புகள் வேறு எந்த server-க்கும் செல்லாது.

Free, open-source file sharing between Android, Windows and Mac over local Wi-Fi or a hotspot. No internet, no
account and no server: files go straight from one device to the other, encrypted. The first time two devices meet, both
people compare a 6-digit code. The app is in English; this guide is in Tamil written with English letters.

> **Beta.** It uses standard encryption but has not had an independent security review. Report problems in
> [Issues](https://github.com/kalusulingam93/vegam/issues), in Tamil or English.
> இது சோதனைப் பதிப்பு. பிழை இருந்தால் Issues பக்கத்தில் தமிழிலேயே எழுதலாம்.

## 1. Download / பதிவிறக்கம்

**Version 1.5.0**

| Device | File |
|---|---|
| Android 10+ | [Vegam-Android.apk](https://github.com/kalusulingam93/vegam/raw/main/app/Vegam-Android.apk) |
| Windows 10/11 | [Vegam-Windows-Setup.exe](https://github.com/kalusulingam93/vegam/releases/download/build-20/Vegam-Windows-Setup.exe) |
| Mac, M1 or newer | [Vegam-Mac-arm64.dmg](https://github.com/kalusulingam93/vegam/releases/download/build-20/Vegam-Mac-arm64.dmg) |
| Mac, older Intel | [Vegam-Mac-x64.dmg](https://github.com/kalusulingam93/vegam/releases/download/build-20/Vegam-Mac-x64.dmg) |

Releases-la irukkura `Vegam-Android-testkey.apk`-a install pannaadheenga; mela irukkura Android link-a use pannunga.

## 2. Install

| Device | File | Warning vandha |
|---|---|---|
| Android 10+ | `Vegam-Android.apk` | Browser-ku "Install unknown apps" allow pannunga |
| Windows 10/11 | `Vegam-Windows-Setup.exe` | "More info" > "Run anyway" |
| Mac M1 illa pudhusu | `Vegam-Mac-arm64.dmg` | App-a Applications-ku drag panni open pannunga. Block aana System Settings > Privacy & Security > **Open Anyway** |
| Pazhaya Intel Mac | `Vegam-Mac-x64.dmg` | Mela maadhiri |

Windows, Mac file-la innum paid signature illa, adhanaala dhaan warning varudhu. Mela irukkura link-la irundhu download panna file-ku mattum adha thaandunga.

**Mukkiyam:**
- **Windows firewall** kekkumbodhu **Private, Public rendaiyum** allow pannunga. Illana Windows-ku file vara mudiyaadhu.
- **Mac** "find devices on your local network" kekkumbodhu **Allow** kudunga.
- **Android:** 1.2 illa adhukku munnaadi version irundha, adha oru thadavai uninstall pannittu 1.3 podunga. 1.3-la irundhu pudhu version nera mela install aagum. Vaangina files Download-laye irukkum.

## 3. Use

1. Rendu device-layum Vegam open pannunga. File irukkura device-la **Send**, matha device-la **Receive**.
2. Rendum ore Wi-Fi illa hotspot-la irundha thaanaave **Connected** aagum. Illana edhai on pannanum-nu Vegam kaattum:
   - **Phone-la irundhu phone-ku:** Receive phone-la **Turn on hotspot**. Send phone-la **Scan to connect** panni andha QR-a scan pannunga.
   - **Phone, computer:** phone-la **Turn on hotspot**. Computer-la andha 8 ezhuthu code-a type pannunga. (Phone-la Send-na mudhalla **Computer** choose pannunga.)
   - Hotspot-ku phone settings-ku poga vendaam. Mudhal thadavai phone permission kekkum. Indha hotspot-la internet irukkaadhu; **Change device > Disconnect** pannina pazhayapadi varum.
   - Apparam file choose panni **Send** tap pannunga.
3. **Mudhal murai mattum:** rendu screen-layum **ore 6-digit code** irukkaa paarunga. Vaangura device-la **Accept**, anuppura device-la **Yes, same code**. Code vera-na Cancel pannunga.
   Adhukku apparam andha device **trusted**; code varaadhu, Accept mattum podhum.
4. Files **Downloads > Vegam** folder-la irukkum.

**Device theriyalana:** VPN off pannunga. Office, college, hotel Wi-Fi-la device-to-device block irukkalaam; hotspot use pannunga. Illana matha device-la theriyura address-a **Not in the list?**-la type pannunga.

**Pala device:** ore network-la Vegam open-a irukkura ella device-um list-la varum. Oruthar-ku pogumbodhe aduthavar pakkathula **Send** tap pannalaam. Adhe file choose aagiyirukkum; vera file venum-na **Change files**. Yaarukku pochu-nu list-laye theriyum.

**Vera device-ku maara:** mela **Change device**. Mela irukkura Back ambu Send / Receive page-ku pogum.

**Max speed:** dial-la pachai kuri. Oru muzhu second-la pona adhigapatcha vegam.

**Trusted device-a eduka:** mela unga device peru-a tap panni **Forget** pannunga.

**Version:** rendu device-layum ore pudhu version (1.2+) irukkanum. Pazhaya version-oda pudhusu pesaadhu.

**Connection cut aana:** Vegam hotspot-la irundha app thaanaave marupadi serum. 2 nimishathukku thaanaave marupadi connect aagi, vitta edathula irundhu thodarum. Adhukku apparam-na **Send again** tap pannunga.

**Mac app, neraiya files irukkura folder:** Mac/Windows-la Vegam-ey ZIP panni anuppum. Phone-la **Choose folder** folder-a appadiye anuppum. (Android `Download` folder-a muzhusaa choose panna vidaadhu; ulla irukkura folder choose pannalaam.)

**Speed-ku:** 5 GHz Wi-Fi illa 5 GHz hotspot use pannunga.

## 4. Ippo illaadhadhu

- iPhone, iPad.

## Developers

Build steps and signing are in [docs/BUILD.md](docs/BUILD.md). Changes are welcome: open an issue first for anything
large, and run the tests listed there before a pull request.

`desktop/engine.js` and `android/.../core/` implement the same protocol: UDP 47800 discovery, TCP 47801 transfer, P-256 ECDH with a commit-then-reveal 6-digit code, AES-256-GCM frames. The hotspot is a Wi-Fi Direct group (`Net.java`); `desktop/wifi.js` joins it. The network name is derived from the code. `ui/qr.js` is qrcode-generator (MIT), QR reading uses ZXing (Apache 2.0). After both people confirm the code once, each side keeps a shared key and proves it on every later connection. Icons are generated from `brand/icon.svg` by `tools/icon.py`. It uses standard primitives but has not had an independent security review.

## License

[MIT](LICENSE). Included work by others: qrcode-generator (MIT), ZXing (Apache 2.0) and the fonts in `ui/fonts` (SIL Open
Font License, see `ui/fonts/OFL.txt`).
