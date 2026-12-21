NBA PREDICT – NEUSTARTPAKET

Enthalten:
- worker.js: Cloudflare Worker mit BigBallsData-Anbindung
- public/index.html: Weboberfläche
- wrangler.jsonc: Cloudflare-Konfiguration

WICHTIG – API-KEY
Der API-Key gehört NICHT in eine Datei und NICHT in GitHub.
In Cloudflare beim Worker/Projekt als Secret hinterlegen:
Name: BIGBALLSDATA_API_KEY
Wert: dein persönlicher BigBallsData-Key

Benötigte Key-Scopes:
read:matches, read:players, read:standings, read:injuries

API-Routen:
GET /api/health
GET /api/nba-data

Die Daten werden über BigBallsData geladen. Nicht verfügbare Felder bleiben leer/null.
Siegwahrscheinlichkeiten und Spielerprojektionen sind in diesem Startpaket bewusst deaktiviert,
bis die konkreten API-Antwortfelder gegen den echten Account verifiziert wurden.
Keine Demo- oder Fantasiedaten werden angezeigt.

Deployment:
1. Dateien mit dieser Ordnerstruktur in ein neues GitHub-Repository laden.
2. Cloudflare Pages mit dem Repository verbinden.
3. Build command leer lassen; Output directory: public (Pages-Setup ggf. auf Worker-Assets umstellen).
4. Secret BIGBALLSDATA_API_KEY setzen.
5. Nach Deployment /api/health öffnen. keyConfigured muss true sein.
6. Danach /api/nba-data prüfen.

Hinweis: Dieses Paket ist ein sauberer Integrationsstart, kein bereits live getestetes Deployment.
