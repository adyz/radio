# Coji Radio Player 🔴🇷🇴

PWA de radio românesc, vanilla JS, fără framework.

Deployed la [coji.ro](https://coji.ro).

Pentru alt furnizor de găzduire, vezi [Mutarea de pe Vercel](docs/hosting.md).
Ghidul include configurarea secretului, pornirea serviciilor și verificările înainte de schimbarea DNS.

---

## Arhitectură

TypeScript strict + Vite + XState v5. Stratul DOM e spart în module cu responsabilitate unică; logica trăiește într-o mașină de stări declarativă.

```
index.html               ← UI (butoane, poster, selector)
  └─ main.ts             ← entry point: doar wiring (deps + event listeners)
       ├─ dom.ts              ← referințele DOM partajate (el<T> aruncă la id lipsă)
       ├─ labels.ts           ← textele user-facing (sursă unică)
       ├─ storage.ts          ← persistența ultimului post
       ├─ cloudinary.ts       ← imagini status + pre-cache offline
       ├─ theme.ts            ← theme color pe prefers-color-scheme
       ├─ soundEffects.ts     ← audioInstance: blob preload, warmUp, ensure
       ├─ mediaSession.ts     ← Now Playing + re-înregistrare handlers (iOS)
       ├─ nowPlaying.ts       ← titlul și artistul piesei de pe postul curent
       ├─ serviceWorker.ts    ← înregistrare + reload amânat la idle
       ├─ stationSelector.ts  ← listbox accesibil (focus, keyboard, ARIA)
       └─ radioCore.ts        ← adaptor subțire: API imperativ → events
            └─ radioMachine.ts     ← mașina XState v5 (logică pură, zero DOM)
```

**Principiu:** `radioMachine.ts` nu importă nimic din browser. Toate interacțiunile (audio, DOM, timere de interval) vin prin obiectul `deps` (interfața `RadioDeps`, verificată de compilator) — dependency injection. Asta permite testarea unitară fără browser real, cu un `SimulatedClock` injectat pentru delay-uri.

---

## Cine cântă?

Artistul apare deasupra titlului în timpul redării. Pictograma centrată
deasupra artistului arată sursa piesei. Antena indică datele publicate de post prin ICY
sau prin sursele sale publice. Sigla Shazam indică recunoașterea audio.
La pauză sau la schimbarea postului, playerul șterge piesa.

Titlul filei urmează formatul **Kiss FM | Coldplay – Yellow**. Când lipsesc
datele piesei sau redarea e pe pauză, rămâne numele postului. Titlul se
actualizează și când lucrezi în altă filă, atât prin ICY, cât și prin SSE.

În comenzile media ale sistemului, primul rând păstrează numele postului
(**Kiss FM**), iar al doilea arată piesa și artistul (**Yellow – Coldplay**).
La pauză sau când lipsesc datele piesei, al doilea rând revine la
**Coji Radio Player**.

- **Kiss FM, Magic FM și Rock FM** permit citirea ICY în browser. Când service
  worker-ul controlează pagina, acesta cere metadatele pe conexiunea audio,
  separă blocurile ICY înainte de decodare și trimite titlurile către pagina
  care a pornit fluxul. Dacă după 750 ms de redare lipsește o piesă validă
  sau fluxul transmite doar numele postului, playerul deschide SSE. Primul
  titlu valid din audio închide SSE. Când citirea directă e indisponibilă,
  playerul folosește fluxul audio obișnuit și primește titlurile prin SSE.
- **SSE** folosește un singur `EventSource` pentru postul ascultat pe durata
  redării online. Schimbarea filei păstrează conexiunea, iar pauza, oprirea,
  schimbarea postului sau pierderea rețelei o închid. Timpul de ascultare în
  fundal consumă și el din cota Vercel pentru SSE.
  Browserul se abonează la `/api/now-playing?station=…`.
  Pe același canal primește piesa curentă când e disponibilă, schimbările
  de titlu și confirmările Shazam. Un GET obișnuit, fără
  `Accept: text/event-stream`, returnează un singur JSON sau `null`
  din datele postului și nu pornește recunoașterea.
- **Serverul** acceptă doar ID-uri din [catalog](src/stations.json). Ascultătorii
  aceluiași post pe aceeași instanță împart o singură conexiune la sursă. Ultima
  deconectare oprește citirea. Pentru posturile fără titluri ICY utile și pentru
  FIP (HLS), serverul verifică [sursa publică](server/radioTrack.ts) la 20 de
  secunde. Pentru restul, urmărește schimbările ICY și consultă sursa publică
  doar dacă lipsește titlul. O eroare de metadate lasă redarea să continue.

Vite înregistrează [ruta](api/now-playing.ts) pentru `npm run dev` și `npm start`
după build. Publicarea exclusivă a directorului `dist/` nu include ruta SSE.
Service worker-ul păstrează pentru offline doar URL-urile exacte ale fișierelor
din [lista aplicației](src/sw.js) și ale celor două sunete. API-ul, descărcările
și variantele cu parametri în URL ocolesc aceste cache-uri. Pentru postere,
acceptă doar imaginile Coji de pe `https://res.cloudinary.com` și păstrează
cel mult 30 de intrări la actualizare. O eroare de stocare lasă răspunsul
primit de la server disponibil pentru redare.

La actualizare, noul service worker pregătește fișierele offline și așteaptă
până se închid toate filele și ferestrele Coji controlate de versiunea veche.
Astfel, fluxurile audio cu metadate ICY pot continua pe worker-ul care le-a
deschis. Pentru a folosi imediat noua versiune după instalare, închide toate
filele Coji și aplicația instalată, apoi redeschide playerul.

Pe Vercel, [configurația](vercel.json) activează Fluid Compute și anularea
cererilor. Funcția închide SSE după 285 de secunde, înainte de
[limita de 300 de secunde pe Hobby](https://vercel.com/docs/functions/limitations).
Browserul se reconectează automat, independent de audio. Cât timp o instanță
are cereri în curs, consumă din [cota de memorie](https://vercel.com/docs/functions/usage-and-pricing),
inclusiv între două schimbări de piesă.

### Identificare automată cu Shazam

La abonarea prin SSE, [serverul Node](server/liveTrack.ts) caută imediat
rezultatul sau captura în curs pentru acel post, întâi local și apoi în
cache-ul regional. Dacă ambele lipsesc și Redis este configurat, Node cere
prin Python ultima piesă încă valabilă. Pentru o **captură nouă** așteaptă 5 secunde fără artist și
titlu și, pe Vercel, încă până la 0,8 secunde pentru a decala instanțele.
Verifică din nou cache-ul înainte să apeleze `POST /api/identify?station=…`.
Browserul trimite doar ID-ul postului și primește piesa prin SSE, inclusiv
în fundal. Nu încarcă audio și nu apelează periodic API-ul.

- Pe aceeași instanță Node, toți ascultătorii unui post împart verificarea.
  La ultima deconectare se închide sursa de metadate. O captură începută
  se poate termina, fără să pornească alta în lipsa ascultătorilor. La revenire,
  browserul redeschide SSE și primește rezultatul aceleiași capturi imediat
  ce este disponibil, dacă e încă valabil. Pe Vercel, `waitUntil` lasă
  cererea Python să se termine după închiderea conexiunii.
- Intervalul obișnuit dintre începuturile capturilor este de **18 secunde**.
  După două capturi consecutive cu aceeași piesă sau două fără potrivire,
  intervalul devine **22 de secunde**. Un rezultat diferit îl readuce la 18 s.
  Aceste intervale se aplică după prima identificare. Serverul transmite
  imediat piesa identificată și lasă cel puțin 2 s de la finalizarea capturii
  până la următoarea. Limitările temporare pot mări intervalul.
- Datele postului au prioritate. Când apar, serverul oprește identificarea.
  Playerul șterge potrivirea salvată și schimbă pictograma, chiar dacă piesa
  e aceeași. Un bloc ICY gol nu șterge o piesă recunoscută.
- Un ascultător nou primește ultima piesă confirmată pentru postul respectiv,
  inclusiv pe alt dispozitiv sau în timpul capturii următoare. Dacă Shazam
  a confirmat-o acum 70 s, o mai poate vedea cel mult 20 s fără o reconfirmare.
  Evenimentul SSE conține `artist`, `title`, `captureId`, `source: "shazam"`
  și `displayForMs`, timpul de afișare rămas. `validForMs` indică separat cât
  timp fila o poate restaura din `sessionStorage` la reîncărcare și redare.
  Nici reîncărcarea, nici reconectarea nu reiau numărătoarea.
- Dacă schimbi postul și **revii în 15 secunde**, playerul poate afișa din nou
  piesa imediat ce pornește redarea, înainte de răspunsul serverului.
  Fila păstrează în memorie titlul fiecărui post, termenul inițial
  de 90 de secunde și prima captură fără potrivire, dacă există. Revenirea
  nu confirmă din nou piesa. Reîncărcarea paginii șterge această memorie.
- Pe **toate posturile**, playerul afișează imediat o piesă identificată de
  Shazam, inclusiv când diferă tempoul sau tonalitatea. Fiecare identificare
  nouă reia numărătoarea de la zero, chiar dacă reconfirmă aceeași piesă.
  Retransmiterea aceluiași `captureId` la revenire păstrează termenul inițial.
- La prima captură fără potrivire, playerul păstrează ultima piesă recunoscută.
  După **două capturi consecutive fără potrivire**, șterge piesa din player, titlul filei,
  comenzile media și cache-ul filei. Dacă postul transmite între timp un titlu,
  acesta are prioritate.
- O captură finalizată fără potrivire (HTTP 200 cu rezultat gol) primește un ID unic.
  Python îl salvează în cache și îl transmite prin `X-Recognition-Miss`.
  Node trimite prin SSE `{"source":"shazam","matched":false,"missId":"…"}`.
  Titlul retransmis după prima ratare include `firstMissId`. Același ID
  contează o singură dată. A doua ratare include `cleared: true`, astfel
  încât și un client care a pierdut primul eveniment să șteargă titlul.
- Metadatele goale, capturile în curs (`202`), erorile temporare și limitările
  (`429`) lasă numărătoarea neschimbată. Titlul Shazam expiră oricum după
  **90 de secunde** de la ultima confirmare. Afișarea nu prelungește cache-ul.

#### Captura audio în paralel cu metadatele

Pentru fluxurile ICY compatibile, Node păstrează în memorie ultimele
aproximativ 12 secunde de audio din conexiunea deja deschisă pentru metadate.
[Bufferul circular](server/streamAudio.ts) este comun ascultătorilor unui post
pe aceeași instanță. Parserul elimină blocurile ICY. Bufferul acceptă MP3 și
AAC cu `icy-br` de 32–320 kbit/s și ocupă cel mult 480.000 de octeți.

Colectarea începe în timpul celor 5 s de așteptare. Dacă ultimul ascultător
pleacă înainte să înceapă recunoașterea, Node eliberează bufferul. Un titlu
valid de la post anulează așteptarea. Când e timpul unei identificări, Node
trimite o copie a fragmentului complet către Python prin POST autentificat.
Dacă încă se umple, Node mai așteaptă cel mult 8 s. Reconectarea sau o
pauză de peste 3 s între blocurile audio întrerupe continuitatea fragmentului.
La verificările următoare, un buffer plin poate fi folosit imediat.

[Funcția Python](api/identify.py) acceptă doar ID-uri din [catalog](src/stations.json).
Verifică secretul, tipul și lungimea fragmentului, păstrează doar cadrele AAC
complete și aplică aceleași reguli de cache și rezervare Redis. Dacă Node
nu are un fragment utilizabil, Python citește în continuare audio direct de
la post. Pentru FIP, redarea rămâne pe HLS, iar identificarea
folosește [fluxul MP3 al aceluiași post](https://developers.radiofrance.fr/doc/tutorial-by-example/list-brands).
[ShazamIO](https://github.com/shazamio/ShazamIO) calculează amprenta audio
și o trimite către Shazam. Playerul nu folosește microfonul. Cache-ul nu
păstrează fragmentele audio.

#### Cache comun pe post și consum

- Fiecare instanță Node verifică [rezultatul regional](server/recognitionCache.ts)
  înainte să apeleze Python. Ambele funcții folosesc aceeași cheie în
  [Vercel Runtime Cache](https://vercel.com/docs/runtime-cache), cu spațiul
  de nume `recognition-v1` și ID-ul postului. Doar Python scrie în cache.
- Node trimite prin SSE o piesă încă valabilă. Respectă și un rezultat gol,
  o eroare temporară sau o pauză după un răspuns `429`, fără o nouă invocare Python.
  Dacă înregistrarea lipsește, a expirat sau nu poate fi citită, apelează Python.
- Rezultatul unei capturi este reutilizabil până la `until`, cel mult **15 secunde**
  de la finalizare. Python comunică timpul rămas prin `X-Recognition-Valid-For-Ms`.
  Următoarea captură poate începe la `nextAt`. Între cele două termene,
  Python răspunde cu `202` și timpul rămas până la `nextAt`. În modul intern
  `X-Recognition-Mode: state`, Python include separat câmpul `display` cât
  timp mai există un titlu de afișat sau o ștergere de comunicat. Termenul
  `display.expiresAt` este exprimat în milisecunde de la epoca Unix.
  Instanțele care au preluat o piesă din cache mai
  așteaptă 1,2–2 s pentru ca prima instanță să poată începe următoarea captură.
- O captură în curs are un marcaj `202` timp de cel mult 26 de secunde.
  Node recitește cache-ul după cel mult 2 secunde. În același proces Python,
  capturile unui post se execută pe rând. Între procese, Redis permite
  rezervarea atomică a postului. Fără Redis, două instanțe pot încă porni
  capturi simultane pe un cache regional gol.
- `X-Recognition-Cache` indică `hit` sau `miss`. Python calculează antetul
  `Retry-After` în secunde. ShazamIO face o singură încercare pe captură.
  La răspunsuri `429` consecutive, aplicația așteaptă 30, apoi 60 și cel mult
  120 s. Fiecare `429` ridică și intervalul minim al postului la 25 s,
  apoi cu câte 5 s până la 35 s. Un răspuns acceptat întrerupe seria de
  `429`. După fiecare 10 capturi acceptate, pragul scade cu 5 s până la
  20 s, apoi dispare după încă 10. Se aplică mereu intervalul mai lung
  dintre prag și ritmul de 18/22 s. Capturile fără potrivire contează
  ca răspunsuri acceptate. Erorile și citirile din cache nu se numără.
- Fiecare filă care folosește SSE are propria conexiune. O citire din cache
  în Node consumă din cota de citiri. Apelurile către Python consumă invocări
  Vercel inclusiv când Python găsește o potrivire în cache. Pe Hobby, citirile
  și scrierile au cote lunare.
  Dacă lipsește cache-ul regional, rezultatul se reutilizează local în
  fiecare proces. ShazamIO este un client neoficial, fără cheie API.
  Accesul poate fi limitat sau întrerupt. Vezi
  [termenii Apple, secțiunea F](https://www.apple.com/legal/internet-services/itunes/ro/terms.html).

#### Redis comun pentru mai multe instanțe

Pentru Vercel, conectează [Upstash for Redis](https://vercel.com/marketplace/upstash)
la proiectul `radio` în regiunea funcției Python. Selectează planul **Free**,
dezactivează upgrade-ul automat și alege explicit mediile în care să fie
activ Redis. Fiecare mediu preia variabilele la următorul deploy.
O conexiune configurată doar în Preview lasă producția în modul anterior.

Clientul Python [redis](https://pypi.org/project/redis/) folosește prima
variabilă disponibilă dintre `COJI_REDIS_URL`, `REDIS_URL` și `KV_URL`.
Pe Vercel este necesar un URL Redis cu TLS (`rediss://`). Păstrează-l
în variabilele serverului. Nu îl publica în cod, în jurnale sau în
variabile cu prefixul `VITE_`. [Ghidul de găzduire](docs/hosting.md)
descrie varianta cu Redis local.

- Pe un cache gol, [Python](api/identify.py) folosește o singură cheie
  `coji:recognition:v1:<mediu>:<post>`. Preview și Production folosesc chei
  distincte. [SET NX GET](https://redis.io/docs/latest/commands/set/) rezervă
  atomic o cheie liberă sau întoarce înregistrarea existentă. Celelalte
  instanțe primesc starea capturii, titlul, ratarea sau pauza după o eroare.
  Ultimul rezultat și ritmul postului rămân în Redis și în cache-ul regional
  până la 5 minute. După termenul următoarei capturi, `SET IFEQ` rezervă
  postul numai dacă înregistrarea anterioară este încă aceeași.
- Aceeași cheie păstrează titlul, ID-ul confirmării, termenul de afișare
  și prima ratare inclusiv pe durata rezervării. Termenul de afișare rămâne
  limitat la 90 s, chiar dacă istoricul ritmului rămâne în Redis mai mult.
  Când pornește un canal fără rezultat local sau regional valabil, Node
  poate face un singur apel autentificat cu `X-Recognition-Mode: snapshot`.
  Această citire consumă o invocare Python și un `GET` Redis, chiar și
  dacă ascultătorul schimbă repede postul. Nu rezervă postul și nu apelează
  Shazam. Ascultătorii aceluiași canal împart citirea.
- Rezervarea expiră după 30 de secunde dacă procesul se oprește. Captura
  are o limită de 23 de secunde. La final, `SET IFEQ` înlocuiește rezervarea
  direct cu rezultatul doar dacă aparține încă acelui proces. Astfel, un
  răspuns întârziat nu poate suprascrie o rezervare nouă. Dacă un proces se
  oprește după contactarea Shazam, o captură ulterioară poate repeta apelul.
- Dacă Redis e configurat și inaccesibil, Python răspunde cu `503` și indică
  o reîncercare după 15 secunde. Nu pornește capturi independente. Redarea
  audio și titlurile furnizate de post continuă să funcționeze.
- O captură obișnuită folosește două comenzi Redis. O instanță nouă sau
  concurentă poate avea nevoie de comenzi suplimentare pentru citirea
  istoricului și rezervare. La două comenzi pe captură, un post verificat
  continuu la 18 s consumă 288.000 de comenzi în 30 de zile.
  Urmărește consumul cumulat al posturilor
  și mediilor în raport cu [limita planului Free](https://upstash.com/docs/redis/overall/billing).

#### Verificare în jurnalele Vercel

În Runtime Logs, filtrează după `station=radio-pro-b-romania` pentru Pro-B.
Fiecare proces Node are un identificator aleatoriu `instance`. Pentru acel post
și proces, `listeners` numără conexiunile SSE active după fiecare `sse=join`
și `sse=leave`. Două file ale aceluiași utilizator pot conta de două ori.

| Mesaj | Ce măsoară |
| --- | --- |
| `cache=hit` | Node a găsit rezultatul sau marcajul în cache și a evitat apelul Python. |
| `python=start` | Node a inițiat o cerere de identificare. |
| `recognition=resume` | Primul ascultător revenit pe această instanță a regăsit o captură în curs, un rezultat sau o pauză activă. |
| `python=hit` sau `python=miss` | Python a reutilizat o înregistrare sau a inițiat o captură. |
| `redis=hit` | Redis a returnat o rezervare sau un rezultat existent. |
| `redis=published` | Procesul a publicat rezultatul identificării în Redis. |
| `sample=buffer` sau `sample=direct` | Python folosește fragmentul primit de la Node sau citește fluxul direct. |
| `shazam=start` | Python a obținut fragmentul audio și a pornit recunoașterea. |
| `shazam=metrics` | Măsurătorile fragmentului și rezultatul aceleiași încercări de identificare. |
| `next_in`, `floor`, `accepted` | Secundele până la următoarea captură, intervalul minim impus după o limitare și câte răspunsuri acceptate s-au acumulat la acest prag. |

La un răspuns `status=200`, câmpul `match` arată dacă există o piesă validă.
Pentru Pro-B, `match=true` include în `track` artistul și titlul transmise prin
SSE. Pentru orice post, `match=false` indică o captură fără piesă identificată.
Compară ora și titlul cu `python=miss` pentru o captură nouă și cu `python=hit`
sau `cache=hit` pentru un rezultat reutilizat. Jurnalul nu păstrează audio.

Pentru numărul de conexiuni simultane, însumează ultima valoare `listeners`
pe fiecare instanță la același moment. Pentru a compara invocările Python
cu recunoașterile începute, numără separat `python=start` și `shazam=start`
în același interval. Logurile aplicației nu conțin date despre ascultători.

#### Nivelul audio și densitatea amprentei

În Runtime Logs, caută `shazam=metrics` și ID-ul postului. Fiecare încercare
cu un fragment audio produce o linie, inclusiv la limitare. Citirile din cache
și reconectările care reutilizează o captură nu repetă măsurătorile.

| Câmp | Interpretare |
| --- | --- |
| `source` | `buffer` pentru fragmentul Node sau `direct` pentru captura Python. |
| `outcome` | `match` pentru o piesă identificată, `no_match` pentru zero potriviri, `429` pentru limitare sau `error` pentru altă eroare. |
| `rms_dbfs` | Nivelul RMS în dBFS, cu o valoare minimă raportată de −100 pentru liniște. Valorile mai apropiate de zero indică un semnal mai puternic. |
| `quiet_pct` | Procentul din durata audio aflat în ferestre de 100 ms cu RMS sub −50 dBFS. Pragul este doar pentru diagnostic. |
| `signature_ms` | Durata în milisecunde analizată efectiv de ShazamIO. |
| `peaks`, `peaks_per_s` | Numărul de vârfuri spectrale din amprenta trimisă și media pe secundă, calculată cu `signature_ms`. |

[Măsurătorile](api/_audio_metrics.py) folosesc același fragment MP3 sau AAC.
PyAV îl decodează în memorie, în paralel cu identificarea, la 16 kHz mono.
Pentru fragmente mai lungi se măsoară cele 12 s din centru. Numărătoarea
vârfurilor folosește [formatul shazamio-core 2.0.0](https://github.com/shazamio/shazamio-core/blob/2.0.0/src/fingerprinting/signature_format.rs).
La actualizarea bibliotecii, verifică această numărătoare cu testele audio.
Un câmp `na` indică o măsurătoare indisponibilă. Nu îl considera zero.
După răspuns, Python așteaptă cel mult 50 ms pentru nivelul audio.
Aplicația nu salvează sunetul sau amprenta și nu trimite măsurătorile către player.

Pentru a investiga o pauză, compară `quiet_pct`, `rms_dbfs` și `peaks_per_s`
pentru `429`, `match` și `no_match` pe același post. Dacă apar împreună
liniștea și un `429`, cauza limitării rămâne necunoscută. Măsurătorile nu
filtrează fragmentele și nu schimbă frecvența cererilor.

#### Secretul pentru identificare pe Vercel

Înainte de primul deploy cu autentificare, în proiectul Vercel, deschide
**Settings → Environment Variables** și adaugă `COJI_IDENTIFY_SECRET` de tip
[Secret](https://vercel.com/docs/environment-variables/sensitive-environment-variables)
pentru **Production**. Generează valoarea cu `openssl rand -hex 32`. Pentru
**Preview**, generează o valoare separată dacă vrei recunoaștere și acolo.
Păstrează secretul în afara Git și nu folosi prefixul `VITE_`.
Fă un nou deploy după orice schimbare a valorii.
La [mutarea pe alt server](docs/hosting.md), generează un secret nou direct pe acel server.

Node și Python citesc aceeași variabilă în fiecare mediu. Node trimite secretul
în antetul `Authorization` doar către funcția Python. Python respinge cu
`403` cererile POST neautorizate înainte să consulte cache-ul sau să capteze
audio. Dacă variabila lipsește sau are mai puțin de 32 de caractere ASCII
vizibile fără spații, recunoașterea rămâne oprită. Redarea și metadatele
transmise de posturi funcționează în continuare.

#### Testare locală

Vercel instalează dependențele din [requirements.txt](requirements.txt).
Pentru testele automate ai nevoie de Python 3.12 sau mai nou. Testele
folosesc propriile secrete temporare.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m unittest discover -s server
```

Pentru a include testele de concurență, pornește un Redis 8.4 sau mai nou
dedicat testelor pe interfața locală și indică portul lui. GitHub Actions
pornește propriul serviciu Redis. Cinci procese Python folosesc cache-uri
izolate și aceeași cheie Redis, cu un răspuns Shazam simulat.

```sh
COJI_TEST_REDIS_PORT=6379 .venv/bin/python -m unittest discover -s server
```

Pentru identificări reale în dezvoltare pornește ambele procese din același
terminal, cu un secret temporar generat local. La oprirea Vite se oprește și
serverul Python.

```sh
(
  export COJI_IDENTIFY_SECRET="$(openssl rand -hex 32)"
  .venv/bin/python api/identify.py &
  python_pid=$!
  trap 'kill "$python_pid" 2>/dev/null || true' EXIT
  npm run dev
)
```

Local, serverul SSE apelează Python direct la `127.0.0.1:8765`. Pe Vercel
folosește doar domeniile proiectului din variabilele de sistem. Pentru un
preview protejat poate transmite cookie-ul de acces `_vercel_jwt` doar
către aceeași gazdă. Testele automate simulează răspunsurile serviciului.

### Caută piesa

Apasă pe artist, titlu sau pe rândul **Salvează pe** pentru a deschide
meniul cu **Spotify, YouTube și Apple Music**. Meniul folosește
[același selector](src/js/selector.ts) ca lista de posturi. Navighezi cu
săgețile și îl închizi cu Escape sau apăsând în afară. Piesa aleasă rămâne
în meniu chiar dacă postul trece la următoarea. Fiecare căutare se deschide
într-o filă nouă, fără să întrerupă redarea. Salvezi piesa pe platforma aleasă.

Doar la deschiderea [meniului](src/js/songSearch.ts), browserul caută coperta
direct la sursă, fără să treacă prin API-ul Coji sau Vercel. Pentru Kiss FM,
Magic FM, Rock FM și FIP, consultă datele publice ale postului. Pentru celelalte
posturi și pentru piesele identificate cu Shazam, trimite artistul și titlul
la [iTunes Search API](https://performance-partners.apple.com/search-api)
pentru România. Dacă ambele se potrivesc și piesa e disponibilă în magazin,
afișează coperta alături de [butonul oficial iTunes](https://www.apple.com/ph/itunes/link/)
care deschide piesa respectivă. Dacă textul nu încape lângă copertă, meniul
centrează titlul și artistul deasupra copertei și a butonului. La schimbarea
lățimii, browserul reașază conținutul fără să repete căutarea.

Fiecare filă face cel mult o căutare iTunes
la trei secunde și refolosește ultimul rezultat timp de un minut.
Dacă lipsește coperta sau serviciul este ocupat, nota muzicală rămâne vizibilă
și toate cele trei linkuri funcționează în continuare.

## Mașina de stare

XState v5, 7 stări. Tot ce era orchestrare manuală e acum declarativ: timerii sunt `after`-delays (ieșirea din stare le anulează), `player.play()` e promise actor invocat (un rezultat întârziat după ieșirea din stare e aruncat prin construcție — fostul mecanism `playId`), iar watchdog-ul și supervizorul de sunete sunt callback actors care trăiesc exact cât stările lor. Side-effects-urile rămân un tabel declarativ (`STATE_FX`), aplicat ca entry action la fiecare intrare în stare.

> 🔍 **Vizualizare:** `npm run dev` + `http://localhost:5173/?inspect` deschide Stately Inspector cu diagrama LIVE a mașinii (tranziții/evenimente în timp real). Pentru diagrama statică, lipește `src/js/radioMachine.ts` în [stately.ai/editor](https://stately.ai/editor).

```
                ┌─────────────────────────────────────┐
                │              idle                    │
                │  ▶ play button │ no sounds/messages  │
                └───────┬─────────────────▲───────────┘
                   play │                 │ stop
                        ▼                 │
                ┌───────────────┐         │
                │   loading     │─────────┤
                │  ■ stop btn   │  timeout│
                │  🔊 loading   │  or     │
                │  💬 "Se în…"  │  stop   │
                └──┬─────┬──────┘         │
          success  │     │ fail           │
                   │     ▼                │
                   │  ┌──────────┐        │
                   │  │ retrying │ (max 1)│
                   │  │ 🔊 loading│        │
                   │  └────┬─────┘        │
                   │       │ fail again   │
                   ▼       ▼              │
          ┌──────────┐  ┌─────────┐       │
          │ playing  │  │  error  │───────┤
          │ ❚❚ pause │  │ ■ stop  │ stop  │
          │ 🔴 live  │  │ 🔊 error│       │
          └────┬──▲──┘  │ ❌ msg  │       │
         pause │  │     └────┬────┘       │
               ▼  │ resume   │ auto       │
          ┌───────┘─┐        ▼            │
          │ paused  │  ┌────────────┐     │
          │ ▶ play  │  │ recovering │─────┘
          └─────────┘  │ 🔊 keeps   │ stop
                       │ ❌ keeps   │
                       └─────┬──────┘
                             │ success
                             ▼
                          playing
```

### Tabelul de side-effects (`STATE_FX`)

| Stare | Buton | Loading sound | Error sound | Loading msg | Error msg |
|---|---|---|---|---|---|
| `idle` | ▶ play | stop | stop | hide | hide |
| `loading` | ■ stop | **play** | stop | **show** | hide |
| `playing` | ❚❚ pause | stop | stop | hide | hide |
| `paused` | ▶ play | stop | stop | hide | hide |
| `retrying` | ■ stop | **play** | stop | hide | hide |
| `error` | ■ stop | stop | **play** | hide | **show** |
| `recovering` | ■ stop | stop | **keep** | hide | **show** |

`keep` = nu opri/porni sunetul, lasă-l cum e. Tranziția `error → recovering` nu re-pornește sunetul de eroare — continuă neschimbat. `retrying` pornește explicit sunetul de loading (`play`, nu `keep`): un retry poate veni și dintr-un stall de watchdog în timpul redării, unde niciun sunet nu era activ — iar regula produsului e că **odată ce userul a dat play, ceva trebuie să se audă mereu** (stream, loading sau eroare; liniște doar în idle/paused).

---

## Recovery și offline

Problema clasică pe net intermitent: stream-ul moare **fără niciun eveniment** (`error`/`stalled` nu se emit, mai ales pe HLS) și aplicația rămâne blocată — fie „cântă" liniște, fie stă în error pentru totdeauna. Soluția are patru piese, toate în `radioMachine.ts`:

### 1. Watchdog pe progresul redării

Singurul semnal de încredere e progresul efectiv: cât timp starea e `playing`, `player.currentTime` trebuie să avanseze. Un callback actor invocat doar în `playing` (`WATCHDOG_INTERVAL_MS` = 2s) compară valoarea; după `WATCHDOG_STALL_TICKS` (3) tick-uri înghețate consecutive (≈6s) → evenimentul `STALLED` → ciclul normal de retry/recovery. Zero falsuri pozitive pe HLS (currentTime avansează din buffer și între fetch-uri de segmente).

> De ce nu evenimentul `stalled`? Browserele îl emit **și în timpul redării normale de HLS** (pauzele dintre segmente arată ca „stalled"), ceea ce producea flash-uri false de „Se încarcă..."; iar la înghețuri reale de multe ori nu se emite deloc. A fost eliminat complet.

### 2. Recovery-ul nu renunță niciodată

Backoff exponențial: 10s → 20s → 40s → plafonat la `RECOVERY_DELAY_MAX_MS` (60s), la infinit. (Vechiul plafon de 30 de încercări lăsa aplicația moartă în error după ~5 minute de net căzut — fatal pe net intermitent, unde `navigator.onLine` rămâne `true` și evenimentul `online` nu vine niciodată.)

### 3. Offline explicit vs. „minciuna" lui `navigator.onLine`

- `onLine === false` e de încredere → re-verificare fixă la 10s, fără să atingă rețeaua și fără escaladare de backoff; evenimentul `online` declanșează retry instant.
- `onLine === true` poate fi fals pozitiv (WiFi fără internet) → se încearcă mereu; încercarea stream-ului e cea mai onestă probă de conectivitate.

### 4. Pauza userului vs. pauza sistemului + supervizorul de sunete

Când stream-ul moare, OS-ul (mai ales iOS) dă `pause` nativ pe element — indistinguibil de pauza userului fără context. `pauseRadio()` marchează intenția userului (`USER_PAUSE_INTENT_MS` = 2s); un pause **neașteptat + offline** intră pe pipeline-ul de retry/eroare (cu sunete), nu în `paused`. Un pause neașteptat online rămâne pauză (căști scoase, telefon, altă aplicație).

Iar pentru că sunetele de feedback pot fi refuzate de browser (autoplay/background) sau oprite de OS, un **supervizor** (callback actor în loading/retrying/error/recovering, tick la 2.5s) re-asertează sunetul cerut de stare via `ensure()` — la nesfârșit. Sunetul de eroare nu se oprește niciodată singur: doar recuperarea sau stop/pauză de la user îl tac.

### Known issue: playerul HLS nativ din Chromium spamează request-uri

Măsurat (iulie 2026, Chromium 145/149): un `<audio>` cu `.m3u8` atașat căruia îi tai rețeaua intră într-o buclă internă de retry pe playlist de **~4.700 req/s** (239k de request-uri în 60s), fără să emită vreun `error` și fără să se oprească singur. E comportament Chromium, nu al aplicației.

- Aplicația **îl conține** în scenariul offline: watchdog → error → `playerSetSrc('')` detașează playerul și oprește spin-ul (măsurat: 2 request-uri în 45s de offline).
- Net **lent** (nu tăiat) nu declanșează problema (măsurat: ~15 req/min la 30KB/s).
- Fereastră rămasă: la reconectare, rar (1 din 3 în măsurători), spin-ul poate porni **în timp ce redarea merge normal** — caz invizibil pentru watchdog. Decizie: fără workaround deocamdată; opțiuni documentate — detector de spin cu `PerformanceObserver` pe resurse, sau hls.js lazy-load pe non-Safari.

---

## Teste

### Unit tests — `radioCore.test.ts` (63 de teste, Vitest)

Testează mașina + adaptorul **fără browser**. Toate dependențele (player, sunete, DOM) sunt mock-uite manual prin `makeDeps()`, iar `after`-delay-urile mașinii rulează pe un `SimulatedClock` injectat (avansat manual cu `clock.increment(ms)`).

```bash
npm test          # vitest run
npm run test:coverage  # vitest run --coverage
```

Coverage-ul Vitest este configurat pentru modulele unit-testabile (`radioCore.ts` și `radioMachine.ts`). Codul DOM/browser din `main.ts` și module este acoperit prin Playwright e2e, nu prin raportul de unit coverage.

După `npm run test:coverage`, raportul HTML este generat în `coverage/index.html`, iar sumarul apare direct în terminal.

Notă: dacă sumarul text afișează numere de linii lângă un fișier care are `100% Lines`, acelea sunt linii unde există branches neacoperite, nu linii neexecutate. Raportul HTML le marchează cu `branch not covered`.

| Grup | Ce testează | Exemple |
|---|---|---|
| **side-effects per state** | Fiecare stare produce exact side-effects-urile din tabel | `idle: play button, no sounds, no messages` |
| **playRadio — happy path** | `idle → loading → playing` | Verifică: src setat, playerPlay apelat, stare finală `playing` |
| **playRadio — error + retry** | `loading → retrying → error` | Retry după 3s, error după `MAX_RETRIES` (1), recovery programat |
| **pause / resume** | `playing ↔ paused` | `onPlayerPause`, `onPlayerPlay`, ignoră pause în alte stări |
| **stopRadio** | Oprește din orice stare | `after`-delays anulate la ieșirea din stare, stare `idle` |
| **onPlayButtonClick** | Pornește din `idle`, `error`, `paused` | Nu face nimic din `loading`, `playing` |
| **prevRadio / nextRadio** | Navigare circulară | `next` din ultima → prima, `prev` din prima → ultima |
| **loading timeout** | Timeout după `LOADING_TIMEOUT_MS` (6s) | Dacă stream-ul nu pornește → retry → error |
| **rapid station switching** | Doar ultimul `playRadio` câștigă | Re-intrarea în `loading` aruncă actorul invocat anterior |
| **retrying plays loading sound** | `play` din `STATE_FX` | În `retrying` sunetul de loading e audibil, indiferent de unde s-a venit |
| **togglePlayPause** | Un singur buton play/pause | Din `idle` pornește, din `playing` pauzează |
| **restart after long pause** | Pauză > 2s → restart stream | Stream-urile radio nu bufferează, re-play după pauză lungă |
| **recovery backoff** | Backoff exponențial fără plafon | 10s → 20s → 40s → 60s cap, mereu o încercare programată; offline: re-check fix la 10s |
| **playback watchdog** | `currentTime` înghețat ≈6s → retry | Stall silențios detectat fără evenimente; progresul resetează numărătoarea; se oprește la pause/stop |
| **system pause vs user pause** | Pauza OS ≠ pauza userului | Pause neașteptat + offline → retry cu sunete; pauza userului rămâne pauză (și offline); intenția expiră după 2s |
| **sound supervisor** | Mereu un sunet audibil | `ensure()` re-asertat periodic; eroarea nu tace niciodată singură; play înainte de stop la schimbul de sunete |

### Metadate — Vitest

`server/radioTrack.test.ts` verifică formatele posturilor, reclamele și datele expirate.
`server/nowPlaying.test.ts` simulează fluxuri fragmentate, schimbări de piesă,
abonări simultane, revenirea de la sursa publică la ICY și anularea cererilor.

### Teste E2E în Chromium (Playwright)

Testează aplicația completă în Chromium real. Stream-urile radio sunt interceptate și servite local (`test-tone.mp3`, plus un playlist HLS mock cu segmente `.ts` reale pentru stația FIP — Chromium redă `.m3u8` nativ).

Testele folosesc roluri accesibile (`getByRole`, helper-ul `ui()`) și verifică textul vizibil, titlul paginii și starea butoanelor. Titlul afișează doar text, iar faviconul rămâne static indiferent de starea playerului.

Pentru suita completă instalează și dependențele Python 3.12+ în `.venv`,
ca la [testarea locală](#testare-locală). Playwright pornește și oprește
automat serverele de test.

```bash
npm run test:e2e
npm run test:e2e -- e2e/shazam.spec.js  # doar recunoașterea audio
```

[Testele Shazam](e2e/shazam.spec.js) folosesc funcția Python de identificare,
clientul ShazamIO, serverul Node și conexiuni SSE reale. [Procesul de test](e2e/shazam_server.py)
simulează fragmentele audio, amprentele și răspunsurile serviciului extern.
Cache-ul rămâne local. Testele nu trimit cereri la Shazam, Vercel sau posturi.

- Un flux ICY simulat verifică transferul exact al celor 12 s de audio din
  bufferul Node până la calculul amprentei în Python și afișarea în browser.
- Opt ascultători pe patru posturi primesc câte două piese, în ordine diferită.
  Verificăm adresa audio, fiecare titlu din SSE, artistul și piesa din player, pictograma sursei,
  titlul filei și comenzile media.
- Al doilea browser primește aceeași piesă pe Pro-B atât în primele 15 s,
  cât și după această perioadă, în timpul următoarei capturi. Ambele
  browsere afișează apoi piesa nouă fără o captură suplimentară.
- La trecerea de pe Pro-B pe Vanilla timp de două secunde și înapoi,
  verificăm un singur apel Python și o singură identificare, atât când
  răspunsul sosește pe Vanilla, cât și când sosește după revenire.
- Cu Europa FM și Pro-B în paralel, Europa FM afișează piesa de la post și
  numai Pro-B pornește recunoașterea audio.
- Pe Pro-B verificăm afișarea imediată a unui remix cu tempo diferit, păstrarea
  titlului la prima ratare, ștergerea după a doua și revenirea la următoarea piesă.
- După schimbarea postului verificăm că un răspuns întârziat de la postul
  anterior nu înlocuiește piesa curentă.

Rezultatele cunoscute verifică ce face aplicația cu răspunsul primit.
Precizia recunoașterii unei piese reale se verifică separat.

| Grup | Test | Ce verifică |
|---|---|---|
| **Page load** | page loads with correct title and idle state | Title, play button vizibil, pause/stop ascunse |
| | all radio station buttons are rendered in selector | Câte un buton pentru fiecare post din catalog |
| **Cine cântă?** | afișare și actualizare | Titlu și artist, pauză, schimbarea postului, tab ascuns, eșecul sursei și validarea cererilor |
| **Play/Pause/Stop** | clicking play starts playback | Buton de pauză vizibil, mesaj de încărcare ascuns, numele stației în titlu |
| | clicking stop returns to idle | Stop → play button revine |
| **Station switching** | clicking next changes station | Titlul arată noua stație (Europa FM) |
| | clicking prev wraps to last station from first | Prev din Kiss FM → FIP Radio France (ultima) |
| **HLS** | a transient stall on the HLS station does not interrupt playback | `stalled` sintetic în timpul redării FIP → fără flash de loading/error |
| | recovers by itself after the connection drops and comes back | Rețeaua cade → bufferul se scurge → îngheț silențios → watchdog → reconectare automată, fără click |
| **Selector UI** | selecting a station from dropdown starts playing | Click pe Europa FM → playing, titlul confirmă |
| | clicking outside closes the selector | Click pe body → dropdown se închide |
| **Error state** | shows error state when stream fails | Stream abortat → „Eroare la încărcarea…" vizibil + stop button |
| **Persistence** | saves and restores last played station | După reload, titlul arată stația restaurată |
| **Loading msg** | loading message appears during stream connection | Text „Se încarcă... Kiss FM" vizibil |
| **Accessibility** | all control buttons have aria-labels | 6 butoane cu `aria-label` |
| | page has a main landmark | `main` prezent (rol landmark) |
| **Offline — imagini** | all 3 status images are fetched on page load | Idle + loading + error descărcate pentru offline |
| | error and idle images render offline via SW cache | Offline → poster randat (`naturalWidth > 0`) |
| **Offline — sunete** | error sound plays while offline | Sunetul cântă, zero request-uri de rețea pentru sunete |
| | loading sound plays while the next station is still connecting | Sunetul de loading cântă instant, fără rețea |
| **Offline mid-playback** | going offline while playing keeps a sound on and recovers by itself | Pauza nativă a OS-ului la net căzut → retry/eroare audibile, NU `paused`; revine singur la net |
| | pausing on purpose stays paused — even offline | Pauza deliberată a userului e respectată: liniște, fără retry |

### Cum se leagă

```
                    ┌─────────────────────────┐
                    │   radioMachine.ts        │  Mașina XState v5 (logică pură)
                    └────────────▲─────────────┘
                                 │ import
                    ┌────────────┴─────────────┐
                    │   radioCore.ts            │  Adaptor: API imperativ → events
                    │   (deps = mock objects)   │  ← Unit tests (Vitest + SimulatedClock)
                    └────────────▲─────────────┘
                                 │ import
                    ┌────────────┴─────────────┐
                    │   main.ts + module        │  DOM, audio, MediaSession, SW
                    │   (deps = real browser)   │
                    └────────────▲─────────────┘
                                 │ served by
                    ┌────────────┴─────────────┐
                    │   index.html + sw.js      │  ← E2E tests (Playwright)
                    │   (Chromium real)          │
                    └──────────────────────────┘
```

- **Unit tests** — testează mașina + adaptorul izolat, fără browser, cu mock-uri. Rapide (~250ms). Verifică tranzițiile, side-effects, edge cases (timeout, retry, rapid switching, pauze de sistem).
- **E2E tests** — testează tot stack-ul în Chromium. Stream-uri interceptate cu `route.fulfill()`, Cloudinary mock-uit cu 1×1 PNG. Verifică UI real, Service Worker, Cache API, blob preload, localStorage.

---

## Dev

Proiectul cere Node.js 24 sau mai nou. Pentru a folosi aceeași versiune
majoră ca în GitHub Actions, rulează comenzile din rădăcina proiectului.

```bash
nvm install
nvm use
node --version  # v24.x
npm ci
```

```bash
npm run dev       # vite dev server (include tailwind)
                  #   + http://localhost:5173/?inspect → Stately Inspector:
                  #     diagrama LIVE a masinii de stari, cu tranzitii/events
                  #     in timp real (doar dev; zero bytes in productie)
npm test          # unit tests (vitest)
npm run test:coverage  # unit coverage + raport HTML in coverage/index.html
npm run test:e2e  # e2e tests (playwright, pornește singur serverul)
npm run build     # build → dist/
```

## CI

[CI](.github/workflows/ci.yml) rulează la fiecare pull request și la fiecare
push în `master`, inclusiv după merge. Verifică testele Python, tipurile
TypeScript, testele Vitest cu coverage, build-ul și testele e2e în Chromium.

Joburile `recognition` și `test` au doar permisiune de citire. Rezumatul
din Actions include rezultatele testelor, acoperirea Vitest și detaliile
erorilor. Fișierele din `reports/` și `coverage/` rămân locale.

Pentru PR-urile din acest repository, jobul separat `comment` primește
rezumatul și actualizează comentariul GitHub Actions chiar dacă testele au
eșuat. Are doar permisiunea `pull-requests: write` și rulează fără checkout.
Pentru PR-urile din fork-uri sau deschise de Dependabot, rezumatul rămâne
în Actions.

### Auditul dependențelor

[Dependency audit](.github/workflows/dependency-audit.yml) rulează separat
pe PR-uri, la fiecare push în `master` și în fiecare luni la 06:17 UTC.
Pentru o verificare manuală, deschide **Actions → Dependency audit → Run workflow**.

- `npm audit` verifică `package-lock.json`, inclusiv pachetele de dezvoltare.
- `pip-audit` rezolvă dependențele directe și indirecte din `requirements.txt`
  cu Python 3.12. Versiunile indirecte pot varia între rulări.

Cele două verificări au doar acces de citire și rulează independent.
Dacă un audit găsește o vulnerabilitate cunoscută, indiferent de severitate,
sau nu se poate finaliza, jobul respectiv eșuează. Detaliile apar în jurnalul
jobului. Actualizările de pachete se fac separat, prin PR.
