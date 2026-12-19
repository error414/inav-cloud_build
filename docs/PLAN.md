# INAV Cloud Build – plán

Služba, která na požádání sestaví firmware INAV pro daný target a vrátí hex soubor.
Zatím se builduje jen čistý INAV; build tagy přijdou později, ale datový model
a keš s nimi počítají od začátku.

## Rozhodnutí

| Oblast | Rozhodnutí |
|---|---|
| Jazyk | TypeScript všude (API, worker, administrace) |
| Vstupní bod | Caddy (TLS, routing na API, administraci, Adminer) |
| API | Fastify, OpenAPI/Swagger generovaný ze schémat, socket.io pro živá data |
| Databáze | Postgres; fronta jobů je také v Postgresu (`FOR UPDATE SKIP LOCKED`) |
| Úložiště | S3; v devu S3 kontejner (compose profil `dev`) |
| Adminer | zapínatelný compose profilem `adminer`; jen pro přihlášeného admina (Caddy `forward_auth` na `/api/admin/me`) z povolených IP, odkaz je v administraci dole v menu |
| Zadávání buildů | anonymně; z jedné IP nejvýš 3 aktivní joby a 20 jobů za hodinu (obojí nastavitelné v administraci) |
| Přihlášení do administrace | zatím jeden účet z `.env` (`ADMIN_USER`, `ADMIN_PASSWORD`); cookie nebo HTTP Basic |
| Sandbox | build kontejner přes gVisor (`runsc`) v produkci, `runc` v devu |
| Worker | proces na hostiteli, na stejném nebo jiném stroji než API |
| Nastavení | infrastruktura a tajné údaje v jednom `.env`, provozní nastavení v DB |
| Skripty | jediný vstupní skript `./ctl` |

## Architektura

```
            Caddy (TLS, routing)
   /api    /admin    /socket.io    /adminer (profil)
              │
        API (REST + OpenAPI, socket.io)
          │                 │
      Postgres         S3 (prod: skutečné, dev: kontejner)
          ▲                 ▲
          │ HTTP + token    │ předpodepsaná URL
        Worker ── docker run --runtime=runsc ──> build kontejner
```

- Administrace: změny přes formulář a tlačítko Uložit, socket.io jen na čtení
  živých věcí (fronta, workery, logy).
- Worker nemluví s Postgresem ani nemá S3 přístupy. Potřebuje jen `API_URL`,
  token a Docker. Všechno jde odchozím spojením, takže může být za NATem.

## Worker

- Bere joby z fronty přes API, pro každý spustí
  `docker run --runtime=<runtime> --network=none` s limity CPU, RAM a času.
- Build kontejner nemá síť ani přístupy. Hex zapíše do výstupního adresáře,
  nahraje ho worker přes předpodepsanou URL.
- Každý worker má vlastní token vygenerovaný v administraci.
- Při startu se registruje (název, hostname, verze, runtime, kapacita).
- Heartbeat každých pár sekund, i bez práce. Obsahuje zátěž stroje
  (CPU, RAM, volné místo na disku). Při málo místa přestane brát joby.
- Pokyny (pozastavit, zrušit job) dostává v odpovědi na heartbeat.

### Administrace workerů

- Stav (online, zaneprázdněn, offline po ~30 s ticha), obsazenost, běžící joby,
  naposledy viděn, verze, runtime, IP, zátěž stroje, statistiky.
- Akce: pozastavit, odebrat / zneplatnit token, přidat workera.

## Log buildu

```
build kontejner (stdout/stderr) → worker → API → socket.io → prohlížeč
```

- Worker posílá log po dávkách (~500 ms nebo 50 řádků) s pořadovým číslem,
  po výpadku naváže bez ztrát a duplicit.
- socket.io místnost na job; kdo přijde později, dostane dosavadní log a pak živý.
- Během buildu dávky v Postgresu, po dokončení celý log jako soubor do S3
  vedle hexu a dávky z DB pryč.
- Logy neúspěšných buildů se drží déle.
- Limit velikosti logu (~5 MB), pak oříznutí s poznámkou.
- Z výpisu ninja `[123/456]` worker posílá procenta zvlášť.

## Čištění zaseknutých buildů

1. **Worker hlídá job**: tvrdý časový limit (nastavitelný, ~10 min) → `docker kill`,
   stav `timeout`. Volitelně hlídání ticha. Pracovní adresář se maže vždy.
2. **Worker uklízí po pádu**: build kontejnery mají label s ID jobu a workeru.
   Při startu a periodicky worker zabije kontejnery přes limit nebo bez aktivního
   jobu a smaže osiřelé adresáře.
3. **API hlídá workery**: bez heartbeatu se job vrátí do fronty, po druhém
   neúspěchu `failed`. Job čekající ve frontě moc dlouho vyprší. Selhání jobu
   dostanou i všechny sloučené požadavky.

Důvody konce jobu: `ok`, `failed`, `timeout`, `worker_lost`, `canceled`.
V administraci živý přehled s tlačítkem Zrušit.

## Kešování

1. **Keš výsledků**: klíč = hash(commit SHA, target, seřazené tagy, digest
   toolchain image). Existující hex se vrátí bez buildu. Stejné běžící joby
   se slučují.
2. **Image pro každý release**: při přidání releasu se jednou vyrobí image
   s toolchainem, zdrojáky a hotovým `cmake` configure. Job pouští jen `ninja TARGET`.
3. **ccache** na sdíleném volume: až s build tagy, přínos je potřeba změřit.

## Datový model

- `release` (dříve `build`): název, git ref a SHA, stav. Nejvyšší úroveň katalogu.
- `release_group`: skupina kompilačních tagů jednoho releasu. Název, popis a pravidlo výběru
  `selection`: `any` (bez omezení), `at_least_one` (aspoň jeden), `only_one` (právě jeden).
- `release_tag`: kompilační tag ve skupině. Klíč (jméno makra, v releasu jedinečný), popis, výchozí stav,
  `compileWith` (další makra, se kterými se musí kompilovat; v JSON a v administraci text oddělený čárkami)
  a `visible`:
  - `always`: uživatel ho může vybrat,
  - `never`: uživatel ho nevidí; kompiluje se právě tehdy, když má zapnutý výchozí stav,
  - `depends`: nabízí se, jen dokud je vybraný aspoň jeden z tagů v `dependsOn` (i z jiné skupiny).
- `target`: globální seznam názvů desek. `release_target`: které targety release podporuje.
- Target dědí všechny tagy releasu. `release_target_tag` drží jen odchylky: zákaz (`allowed: false`),
  nebo povolení s vlastním `default`.
- Globální seznam tagů už neexistuje; tag patří skupině a ta releasu.
- `job` (má `tags` = výběr a `defines` = makra z `compileWith` navíc), `artifact` (s `expires_at`),
  `worker`, `settings`.

JSON import kopíruje stejnou strukturu (`releases` → `groups` → `tags`, vedle toho `targets`
s odchylkami); administrace před uložením ukáže rozdíl. Release uvedený v souboru se nahradí celý.

U jednoho releasu jde v administraci načíst soubor jen s jeho `groups` a `targets` (stejné tvary jako
uvnitř releasu v katalogu). Načte se do formuláře a uloží se až tlačítkem Save; tamtéž jde stáhnout.

### Pravidla výběru tagů

Platí stejně v klientovi (`apps/client/src/selection.ts`) i v API (`apps/api/src/services/selection.ts`,
kontrola při `POST /api/jobs`); oba soubory je potřeba měnit společně.

- Skrytý tag (`never`) se řídí jen svým výchozím stavem, ať klient pošle cokoli.
- Závislý tag (`depends`) vypadne z výběru, když zmizí všechny tagy, na kterých závisí; platí i řetězově.
  Pošle-li ho klient bez nich, API vrátí 400.
- Pravidlo skupiny počítá jen tagy, které se právě nabízejí. Skupina, která nemá co nabídnout, nic nevyžaduje.
- Klient: skupina `only_one` je select a vždy má vybranou jednu volbu (výchozí, jinak první). Tag, který se
  nově objevil, dostane svůj výchozí stav. Dokud pravidla nejsou splněná, nejde build odeslat.
- Makra z `compileWith` vybraných tagů se přidají ke kompilaci a jsou součástí klíče keše.

## Limit na IP

- Nejvýš 3 aktivní joby (čekající nebo běžící) z jedné IP, další `429`.
- Nejvýš 20 jobů za hodinu z jedné IP, další `429` s `Retry-After`.
- Obě čísla jsou v administraci (nastavení `limits`).
- Opakované zadání téhož jobu ze stejné IP se počítá jen jednou.
- Odpověď z keše se nepočítá.
- IP z hlavičky od Caddy, IPv6 po `/64`.

## Mazání hex souborů

Úklid běží v API každých 5 minut (`services/cleanup.ts`), ručně jde spustit
v administraci v Nastavení. Lhůty se nastavují tamtéž.

- **Hex**: artefakt má v DB `expires_at`; maže se objekt v S3 i s logem a pak záznam.
  Job zůstane v historii a stahování vrací 410.
- **Logy** neúspěšných buildů se mažou po vlastní, delší lhůtě.
- **Historie jobů**: dokončený job zmizí po 90 dnech (až když nemá hex ani log).
- **Osiřelé soubory** v S3, na které v DB nic neukazuje a jsou starší než hodinu,
  se hledají jednou za hodinu a při ručním úklidu.
- **Vyprázdnit keš** v administraci smaže všechny hexy hned (po změně build prostředí).
- **Build image** maže každý worker sám: image postavené starým receptem hned,
  ostatní po `WORKER_IMAGE_RETENTION_DAYS` (14) bez použití. Poslední použití si
  worker vede ve `var/worker/images.json`.

## Postup

1. **Kostra** (hotovo): compose s profily, Caddy, `.env`, `./ctl`, Postgres, migrace.
2. **API** (hotovo): datový model, Swagger, veřejné endpointy, fronta, limity na IP,
   přihlášení, nastavení, JSON import a export katalogu (`docs/catalog.example.json`).
3. **Worker** (hotovo): build čistého INAV v kontejneru, keš výsledků, upload, log,
   heartbeat se zátěží stroje, všechny tři vrstvy úklidu, zrušení jobu, pozastavení workera.
4. **Administrace** (hotovo): React + Vite pod `/admin/`. Živý přehled přes socket.io
   (workery, běžící buildy, fronta, log), releasy se skupinami tagů, targety a odchylkami,
   JSON import s náhledem změn, workery, nastavení. Úpravy se ukládají až tlačítkem Uložit.
5. **Úklid a sandbox** (hotovo): mazání hexů, logů, historie, osiřelých souborů
   a starých build image; worker kontroluje runtime a bez sandboxu v produkci varuje.
6. **Klient** (hotovo): `apps/client`, React + Vite na kořenové adrese `/`. Výběr verze (releasu),
   targetu a voleb, stránka buildu `/jobs/<id>` s průběhem, výpisem a stažením hexu.
   Používá jen veřejné API a stav čte dotazováním. Poslední volbu a nedávné buildy
   si pamatuje v prohlížeči (localStorage).
7. **Joby a hex soubory v administraci** (hotovo): stránka Jobs (všechny joby, filtry podle
   stavu, releasu, targetu, ID nebo IP, mazání po jednom i hromadně) a Hex files (seznam
   souborů v úložišti, stažení, mazání). Smazání jobu smaže i jeho hex a log; hex sdílejí
   všechny joby se stejným releasem, targetem a tagy, takže o něj přijdou taky.
   Celé rozhraní, API i skripty jsou od té doby anglicky; tento plán zůstává česky.

8. **Statistiky** (hotovo): stránka Statistics v administraci, `GET /api/admin/stats?days=N`.
9. **Releasy a skupiny tagů** (hotovo): `build` v katalogu přejmenován na `release` (DB, API `/api/releases`,
   pole `release` u jobu, administrace, klient). Tagy jsou ve skupinách releasu s pravidlem výběru,
   viditelností a závislostmi. Protokol workera se nezměnil (název releasu dál chodí v poli `build`).

## Statistiky

- Tabulka `build_events` ve stejném Postgresu: jeden řádek za každý dokončený job (release, commit,
  target, tagy, výsledek, z keše nebo ne, počet požadavků, doba ve frontě, doba buildu, worker).
- Zapisuje ji trigger na `jobs` ve chvíli, kdy job přejde do stavu `finished`. Job končí na pěti
  místech (hlášení workera, ztracený worker, vypršení ve frontě, zrušení, odpověď z keše) a trigger
  je zachytí všechna.
- Řádek nemá cizí klíče a drží jména místo ID, takže přežije úklid historie jobů i smazání releasu,
  targetu nebo workera. IP adresy se neukládají.
- Události se zatím nemažou ani neagregují; dotazy počítají přímo nad nimi. Dny jsou v UTC.
- Doba buildu se měří jen na úspěšných, skutečně sestavených jobech (medián a 95. percentil).

## Jak se builduje (stav po kroku 3)

- **Commit**: API ho zjistí z git refu přes `git ls-remote` ve chvíli, kdy je release
  `ready` (při importu). Release bez commitu se nenabízí. Repozitář je `INAV_REPO_URL` v `.env`.
- **Build image**: staví si ho každý worker sám při prvním jobu pro daný commit
  (`docker/build-image`, asi 2 minuty, 2,9 GB). Tag je `icb-build:<commit>-<otisk receptu>`,
  takže změna Dockerfile vynutí nové sestavení. Registry není potřeba.
- **Build**: `docker run --network=none --cap-drop=ALL` s limitem paměti, uvnitř
  `ninja TARGET` (typ `Release`). Hex se z kontejneru kopíruje přes `docker cp`.
- **`CLOUD_BUILD`** je definované při každé kompilaci. Přidává ho `docker/build-image/cloud-build.cmake`
  (háček `CMAKE_PROJECT_INCLUDE`) jako volbu kompilátoru, aby ho viděl i generátor nastavení INAV.
  Ve forku s `CLOUD_USE_*` to vypíná volitelné funkce, dokud je nezapne příslušný `CLOUD_USE_*`.
- **Warningy kompilátoru jsou chyby**: stejný háček přidává `-Werror`, takže kombinace tagů, která se
  nepřeloží čistě, skončí jako neúspěšný build a ne jako hex.
- **LTO** běží souběžně: stejný háček mění `-flto` na `-flto=auto` (cmake 3.22 v image dává holé
  `-flto`, GCC pak linkuje sériově a varuje). Build MATEKF405 se tím zkrátil z 36 na 18 s.
- **Build tagy** jobu (výběr i makra z `compileWith`) se kompilátoru předají jako `-D<TAG>`. Worker je dá kontejneru v `ICB_TAGS`,
  `icb-build` je zapíše do souboru `/home/builder/icb-defines.rsp` a kompilátor si ho čte přes `@soubor`,
  takže se cmake nemusí pro každý job konfigurovat znovu. Klíč tagu musí být platné jméno makra v C.
- **Klíč keše** = commit + target + tagy a makra z `compileWith`. Recept image v něm není; po změně
  toolchainu je potřeba keš smazat ručně.
- **Log** je veřejný: `GET /api/jobs/{id}/log` (živě po dávkách) a `/log/download`.
- **socket.io** je jen pro přihlášenou administraci a jen ke čtení. Události se
  rozvádějí uvnitř jednoho procesu API; víc instancí API by potřebovalo
  Postgres LISTEN/NOTIFY.

## Produkce

- `.env`: `APP_ENV=prod`, `COMPOSE_PROFILES=` (bez testovacího S3 a Admineru),
  skutečné `S3_*`, `SITE_ADDRESS` s doménou.
- **gVisor na stroji s workerem** (jen Linux): nainstalovat `runsc` podle
  https://gvisor.dev/docs/user_guide/install/, pak `sudo runsc install`,
  `sudo systemctl reload docker` a zkouška `docker run --rm --runtime=runsc hello-world`.
  Do `.env` workera `WORKER_RUNTIME=runsc`.
- Worker při startu skončí chybou, když Docker nastavený runtime nezná. Když
  mimo `APP_ENV=dev` běží na `runc`, pracuje dál, ale v administraci u něj svítí varování.

## Otevřené otázky

- Graceful vypnutí workera (Ctrl+C vrátí joby do fronty) není vyzkoušené.
- gVisor (`WORKER_RUNTIME=runsc`) není vyzkoušený, na Windows nejde pustit.
  Neví se, jestli v něm build INAV projde a jak moc ho zpomalí.
- Úklid s víc instancemi API: zámek v Postgresu brání souběhu, nevyzkoušeno.
