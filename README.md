# Filamentkassen

En personlig filamentkasse: hold styr på dine **kasser** (bokse) og **ruller**
(spools), scan en stregkode med telefonen, og rullen lander tilbage på lageret.
Kataloger til **Bambu Lab** og **Polyterra** er forudindlægst, appen kan
installeres på telefonens startskærm (PWA), og login er en kodeord med
valgfrit **app-pass (passkey)** som anden faktor.

Én Node-kontainer, SQLite-database i `/data`. Ingen ekstern database, ingen
yderligere services.

## Indhold

- `app/` — hele appen (server, database, webfrontend, PWA)
- `Dockerfile` — bygger det anonymt pullbare image
- `runes/filamentkassen.yaml` — Yggdrasil-runen (lim den ind i panelet)
- `README.md` — denne fil

## Sæt den op i Yggdrasil

1. Lim `runes/filamentkassen.yaml` ind i panelet som en ny rune
   (eller link den til dit eget rune-repo).
2. Udfyld variablerne:

   | Variabel | Krævet? | Beskrivelse |
   |---|---|---|
   | `PASSWORD` | **ja** | Det kodeord, der åbner appen. Ændres ved genstart. |
   | `PUBLIC_URL` | nej | F.eks. `https://print.example.com`. Kun nødvendigt hvis du vil registrere et app-pass — appen ellers bruger browserens egen adresse. |
   | `BAMBU_HOST` | nej | Dit Bambu-printers IP/hostname, hvis du vil have dens filament-forbrug med. |
   | `BAMBU_ACCESS_CODE` | nej | Printers access code (Indstillinger → Netværk → Access code). |

3. Start serveren. Færdig — panelet annoncerer URL'en.

## Brug

- **Kasser**: opret en kasse (bokse, hylder, skuffer) og læg ruller i den.
  En kasse kan flyttes; en kasse med ruller i kan ikke slettes.
- **Ruller**: opret en ny, vælg et materiale fra kataloget (Bambu/Polyterra
  eller tilføj dit eget), sæt vægt. `Anvend` trækker gram af — vægten falder,
  og rullen forsvinder ved 0. `Top op` sætter den tilbage til fuld vægt.
- **Stregkode**: skanningsknappen i appen læser rullens stregkode. Kender den
  rullen, oprettes/åbnes den direkte; kender den den ikke, foreslås nærmeste
  katalogmateriale med stregkoden indfyldt, så den næste gang er genkendt.
- **App-pass (2FA)**: under *Sikkerhed* i appen registrerer du et passkey
  (Touch ID / Windows Hello). Fra den gang kræves det ved login. Registrering
  kræver `PUBLIC_URL` eller https.
- **PWA**: i mobilbrowseren *Del → Tilføje til startskærm*. Appen kan køre
  offline og synkroniserer, når der igen er net.

## Manuelt med Docker (uden panel)

```sh
docker build -t filamentkassen .
docker run --rm -it \
  -p 8080:8080 \
  -v "$PWD/fk-data:/data" \
  -e PASSWORD='dit-kodeord' \
  -e PUBLIC_URL='http://localhost:8080' \
  filamentkassen
```

Åbn `http://localhost:8080`. Data ligger i `fk-data/` — kopiér den for backup,
og slet den for en frisk start.

## Backup

Alt tilstand er i data-mappen (`/data` i kontaineren): én SQLite-fil
(`filamentkassen.db`) plus evt. kachefiler. Panelets backup (`backup.include`)
dækker hele mappen.

## Teknisk

- Node 26 (alpine) + Hono + `node:sqlite` (indbygget — ingen native build).
- WebAuthn via `@simplewebauthn/server` v13; ES256/RS256.
- Frontend er bundlet med esbuild (zxing-stregkode-scanner — Safari har ingen
  `BarcodeDetector`).
- Port: kontaineren lytter altid på 8080 (runens `default`); panelet
  publicerer til en allokeret vært-port. Lokalt kan man sætte `PORT`.
- Signaling: `exec node server.js` → node er PID 1, `SIGTERM` → ren lukning,
  exit 0 inden for 5 s (stop_timeout: 30).
- Kataloget (184 rækker) seedes idempotent ved første start; barcodede er
  tomme — udfyld dem med dine reelle stregkoder, så scanning genkender dem.

## Version

`version: 1` i runen — bump tallet ved hver ændring af image eller rune, så
panelet og andre kan se, at der er nyt.
