# Mutarea Coji de pe Vercel

Poți rula aplicația pe un singur server Linux. Generezi un secret nou pe
serverul de destinație, așa că nu ai nevoie de valoarea salvată în Vercel.
Păstrează vechea instalare până când ai verificat noul site prin HTTPS.

| Componentă | Unde rulează | Acces |
| --- | --- | --- |
| Playerul și service worker-ul | Fișierele din `dist/` | Public, la rădăcina site-ului |
| [Metadate și SSE](../api/now-playing.ts) | Node pe `127.0.0.1:3211` | Public prin `/api/now-playing` |
| [Recunoaștere](../api/identify.py) | Python pe `127.0.0.1:8765` | Numai din Node, cu autentificare |

Pentru a păstra doar redarea și titlurile furnizate de posturi, poți omite
serviciul Python și variabila `COJI_IDENTIFY_SECRET`. Fără Node pierzi și
actualizările prin SSE.

## 1. Pregătește aplicația

Exemplul folosește Node.js 24 LTS sau mai nou și Python 3.12 sau mai nou.
Rulează comenzile din rădăcina proiectului. Păstrează acolo `package.json`,
`node_modules/`, `api/` și `src/stations.json`. Expune public doar `dist/`.

```sh
npm ci
npm run build
node_modules/.bin/tsc --ignoreConfig --module NodeNext --target ES2022 \
  --types node --resolveJsonModule --skipLibCheck --strict \
  --rootDir . --outDir build-node api/now-playing.ts

python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt gunicorn
```

Repetă ambele compilări când schimbi codul sau catalogul posturilor.
`npm start` pornește Vite Preview pentru verificări locale.

## 2. Configurează secretul comun

Generează o valoare aleatorie cu `openssl rand -hex 32`. Salveaz-o în
managerul de secrete al noii gazde sub numele **`COJI_IDENTIFY_SECRET`**.
Injectează aceeași valoare în procesele Node și Python la pornire. Folosește
valori independente pentru producție și test. Evită prefixul `VITE_`, fișierele
publice, argumentele din linia de comandă și logarea antetului `Authorization`.

Lasă variabila `VERCEL` **nedefinită**. Chiar și valoarea `0` este un șir
nevid în JavaScript. Nu copia variabilele de sistem Vercel sau datele de
acces la cache. Poți dezactiva telemetria SDK-ului Python cu
`VERCEL_TELEMETRY_DISABLED=1`. Pentru un test temporar în același shell,
înainte de pornire, poți folosi următoarele comenzi.

```sh
unset VERCEL RUNTIME_CACHE_ENDPOINT RUNTIME_CACHE_HEADERS
export VERCEL_TELEMETRY_DISABLED=1
export COJI_IDENTIFY_SECRET="$(openssl rand -hex 32)"
```

[Node](../server/liveTrack.ts) trimite secretul ca token Bearer. Python
îl verifică înainte de orice acces la cache sau la fluxul audio. Dacă rotești
secretul, schimbă-l în ambele servicii și repornește-le împreună. Cât timp
valorile diferă, recunoașterea poate răspunde cu `403`.

Pentru [bufferul audio](../server/streamAudio.ts), conexiunea internă Node →
Python trebuie să accepte un POST cu cel mult 480.000 de octeți, cu antetele
`Content-Type` și `Content-Length` intacte. Evită logarea corpului cererii.
Un POST fără corp folosește captura directă în Python. Verifică sursa în
loguri prin `sample=buffer` sau `sample=direct`. Audio rămâne în memoria
proceselor și se eliberează la deconectare, fără stocare în Redis.

Pentru [diagnosticul audio](../README.md#nivelul-audio-și-densitatea-amprentei),
instalează și versiunea PyAV din `requirements.txt`. Distribuțiile binare
folosite în teste includ bibliotecile FFmpeg. Verifică în logul Python linia
`shazam=metrics` după prima identificare. Dacă `rms_dbfs` și `quiet_pct`
apar mereu ca `na`, verifică instalarea cu `.venv/bin/python -m unittest
server.test_audio_metrics`. Nu e nevoie de un serviciu suplimentar.

## 3. Pornește serviciile

Rulează fiecare proces sub supravegherea managerului de servicii al gazdei,
cu același director de lucru. Pentru Python folosește un server WSGI, de
exemplu [Gunicorn](https://gunicorn.org/).

```sh
.venv/bin/gunicorn --bind 127.0.0.1:8765 --workers 1 --threads 8 --timeout 40 api.identify:app
```

Pentru Node, salvează acest exemplu ca `serve-metadata.mjs` în rădăcina
instalării și pornește-l cu `node serve-metadata.mjs`.

```js
import { createServer } from 'node:http';
import nowPlaying from './build-node/api/now-playing.js';

createServer((req, res) => {
  if (req.url?.split('?')[0] !== '/api/now-playing') {
    res.writeHead(404).end();
    return;
  }
  nowPlaying(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
}).listen(3211, '127.0.0.1');
```

Ambele servicii trebuie să vadă aceeași interfață locală în acest exemplu.
În containere cu rețele separate, `127.0.0.1` indică propriul container.
Folosește o rețea comună de tip pod sau adaptează adresa din `recognizer()`
în [liveTrack.ts](../server/liveTrack.ts) la o destinație internă fixă,
protejată prin TLS între gazde. Nu lua destinația din cererile browserului.

## 4. Configurează HTTPS și proxy-ul

Servește `dist/` la rădăcina domeniului. Reaplică anteturile din
[vercel.json](../vercel.json), inclusiv politica pentru `/sw.js`.

Păstrează `Content-Security-Policy-Report-Only` pe pagină și pe service worker
în timpul verificărilor. În Chromium, deschide consola din DevTools și caută
mesajele CSP în timp ce schimbi posturile, deschizi coperțile și testezi
modul offline. Politica este de observație, fără blocare sau colectare de
rapoarte pe server. Bara Vercel din Preview poate adăuga propriile mesaje.
La adăugarea unui post, verifică originea și portul în `media-src` și
`connect-src`. Dacă modifici scriptul inline pentru Analytics, actualizează
hash-ul din `script-src` și rulează `npm test -- src/csp.test.js`.

În Nginx, adaugă aceste reguli în blocul `server` al site-ului.

```nginx
location = /api/now-playing {
    proxy_pass http://127.0.0.1:3211;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 310s;
}
location ^~ /api/ {
    return 404;
}
```

Dezactivează [buffering-ul](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_buffering)
și cache-ul SSE și în orice CDN din față. Păstrează porturile interne închise
din internet. Nu publica o rută pentru `/api/identify`.

## 5. Verifică înainte de schimbarea DNS

- Rulează `npm test` și `.venv/bin/python -m unittest discover -s server`.
- Verifică în browser redarea, titlurile furnizate de posturi și identificarea
  pe un post fără metadate. În Network trebuie să vezi doar abonarea la
  `/api/now-playing` pentru identificare. Verifică și reconectarea după 285 s.
- Verifică dacă proxy-ul public răspunde cu `404` pentru `/api/identify`
  și dacă serviciul Python intern respinge cu `403` un POST fără secret.
- Mută DNS după verificări. Păstrează configurația veche pentru revenire
  până când confirmi redarea și actualizarea service worker-ului pe domeniul final.

**Cache și scalare.** În afara Vercel, [Node](../server/recognitionCache.ts)
sare peste cache-ul regional, iar Python folosește memorie locală.
Păstrează pachetele `@vercel/functions` și `vercel-cache` cât timp codul le
importă. Nu ai nevoie de un cont Vercel pentru acest mod de rulare.
Firele aceluiași proces Python folosesc același cache. Pentru mai multe
procese sau replici, conectează-le la același Redis 8.4 sau mai nou. Poți
folosi un Redis propriu, fără cont Upstash. Pachetul Python `redis` este
clientul. Serverul Redis trebuie pornit separat.

Pe o singură gazdă de test poți porni Redis într-un terminal dedicat.

```sh
redis-server --bind 127.0.0.1 --port 6379 --save "" --appendonly no
```

Configurează conexiunea în mediul serverelor Python și Node înainte de
pornire. Pentru dezvoltare locală, rulează în ambele terminale

```sh
export COJI_REDIS_URL=redis://127.0.0.1:6379/0
```

Numai Python se conectează la Redis. Node detectează prezența variabilei
și poate cere prin ruta internă autentificată ultima piesă confirmată,
chiar în timp ce alt proces face o captură. Dacă variabila este setată
doar în Python, rezervările rămân comune, dar un proces Node nou va
aștepta verificarea obișnuită. Un titlu expiră la 90 s de la confirmare
sau după două capturi distincte fără potrivire. Pentru verificare,
deschide același post în alt browser la peste 15 s de la confirmare.
La următoarea piesă, ambele ferestre trebuie să se actualizeze.

Pe gazde diferite, folosește un singur server Redis accesibil printr-o
rețea privată, autentificare și TLS (`rediss://`). Păstrează conexiunea în
managerul de secrete al gazdei. Separă bazele pentru test și producție.
Pentru o mutare poți porni cu o bază goală. Rezervările și rezultatele
se refac automat și expiră. Nu e nevoie să imporți date din Upstash.
