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
| Klient | jen pro přihlášeného admina (Caddy `forward_auth` na `/api/admin/me`, stejně jako Adminer); nepřihlášený prohlížeč jde na přihlášení administrace a po něm zpět (`/admin/?next=<cesta>`). Veřejné API pod `/api` zůstává otevřené |
| Zadávání buildů | přes API anonymně; z jedné IP nejvýš 3 aktivní joby a 20 jobů za hodinu (obojí nastavitelné v administraci) |
| Přihlášení do administrace | vestavěný účet z `.env` (`ADMIN_USER`, `ADMIN_PASSWORD`) a účty v DB spravované v administraci (Users); všechny mají plná práva, role se neřeší; cookie nebo HTTP Basic |
| Sandbox | build kontejner přes gVisor (`runsc`) v produkci, `runc` v devu |
| Worker | proces na hostiteli, na stejném nebo jiném stroji než API |
| Nastavení | infrastruktura a tajné údaje v jednom `.env`, provozní nastavení v DB |
| Skripty | jediný vstupní skript `./ctl` |
| Pravidla tagů | jeden sdílený balíček `packages/selection` (`@inav-cloud-build/selection`); API, klient i administrace ho jen volají a vlastní kopii pravidel nemají |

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
- Při řádném ukončení se odhlásí (`POST /api/worker/goodbye`) a je hned offline;
  na ticho se čeká jen po pádu. Zpět ho vrátí až nová registrace.

### Rozdělování jobů mezi workery

Workery se ptají samy (`POST /api/worker/claim`), pořadí mezi nimi proto drží API tím, že odmítá
(`claimJob`). Worker job nedostane, dokud existuje jiný worker, který ho může vzít hned (online,
nepozastavený, `accepting`, s volným slotem) a má:

- **vyšší prioritu** (`workers.priority`, nastavuje se v administraci u workera, výchozí 0), nebo
- **stejnou prioritu a méně běžících buildů**. Dva workery po dvou slotech tak nejdřív zaplní
  první slot každého a až potom druhý.

Pojistka: job, který čeká déle než `preferWaitSeconds` (nastavení `workers`, výchozí 10 s), smí vzít
kdokoli, aby frontu nedržel přednostní worker, který si pro job nepřijde. `0` přednosti vypíná.
Job vrácený do fronty má původní čas vzniku, takže ho obvykle vezme první, kdo se zeptá.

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

  Dále `requires` (klíče tagů, které se s tímto tagem vyberou a zamknou) a `requiresIfAllowed`
  (totéž, ale jen na deskách, které vyžadovaný tag mají). V DB sloupce `requires`
  a `requires_if_allowed` (migrace `0008_tag_requires.sql`).

  A `type`: `switch` (přepínač, `-D<KLÍČ>`) nebo `int` (číselný tag, `-D<KLÍČ>=<číslo>`) s poli `value`
  (výchozí číslo), `min` a `max` (meze, nepovinné). V DB sloupce `value_type`, `value_default`,
  `value_min`, `value_max` (migrace `0009_tag_values.sql`).
  A `code`: nepovinné číslo tagu (1 až 65535, v releasu jedinečné), sloupec `code`
  (migrace `0011_tag_codes_target_cpu.sql`). Stejný smysl jako čísla voleb v Betaflightu: firmware
  si při buildu stáhne kódy všech tagů releasu z `GET /api/releases/{release}/codes` (nebo jen tagů
  své desky z `GET /api/releases/{release}/targets/{target}/codes`) a vygeneruje z nich `.h` a `.c` soubor. Na výběr ani na překlad nemá vliv.
- `target`: globální seznam názvů desek. `release_target`: které targety release podporuje,
  s nepovinným `cpu` (procesor desky, např. `STM32F405XG`; jen pro administraci, sloupec `cpu`
  ze stejné migrace). `catalog.py build` ho vyplňuje z volání `target_*()` desky.
- Target dědí všechny tagy releasu. `release_target_tag` drží jen odchylky: zákaz (`allowed: false`),
  nebo povolení s vlastním `default` a u číselného tagu volitelně s vlastním číslem a mezemi
  (sloupce `value_default`, `value_min`, `value_max`, migrace `0010_target_tag_values.sql`).
- Globální seznam tagů už neexistuje; tag patří skupině a ta releasu.
- `job` (má `tags` = výběr včetně vynucených tagů, číselný tag jako `KLÍČ=číslo`, a `defines` = makra z `compileWith` navíc), `artifact` (s `expires_at`),
  `worker`, `settings`.

JSON import kopíruje stejnou strukturu (`releases` → `groups` → `tags`, vedle toho `targets`
s odchylkami); administrace před uložením ukáže rozdíl. Release uvedený v souboru se nahradí celý.

U jednoho releasu jde v administraci načíst soubor jen s jeho `groups` a `targets` (stejné tvary jako
uvnitř releasu v katalogu). Načte se do formuláře a uloží se až tlačítkem Save; tamtéž jde stáhnout.

### Pravidla výběru tagů

Pravidla jsou na jednom místě, v balíčku `packages/selection`. Používá ho API (`POST /api/jobs`,
import), klient (formulář) i administrace (kontrola releasu před uložením). Balíček se překládá
do `dist/`, takže se musí sestavit dřív než aplikace: `npm run typecheck` a `npm test` v kořeni to
dělají samy, Dockerfile také.

| Soubor | Co řeší |
|---|---|
| `selection.ts` | `resolve` (co se z výběru opravdu přeloží), `violations` (porušená pravidla), `settle` (výběr pro formulář) |
| `target.ts` | `targetView` (release očima jedné desky), `compileDefines` (seznam `-D` maker; jediné místo, které ho počítá) |
| `validate.ts` | `validateLinks` (kontrola vazeb při importu a v editoru) |
| `value.ts` | číselné tagy: `parseTagItem` (`KLÍČ` nebo `KLÍČ=5`), `valueProblem` (číslo proti mezím), `valueDefinitionProblem` (kontrola definice tagu) |

Dvě vazby mezi tagy:

- **`dependsOn`** (na dítěti, „kterýkoli z“): tag se nabízí, dokud je vybraný aspoň jeden rodič.
  Když rodiče zmizí, vypadne z výběru; platí i řetězově.
- **`requires`** (na tom, kdo něco potřebuje, „všechny z“): výběr tagu vybere všechny vyžadované tagy,
  i přes víc kroků a napříč skupinami. Vyžadovaný tag nejde odškrtnout, dokud ho někdo vyžaduje,
  a formulář řekne kdo. Formulář drží zvlášť, co si uživatel vybral sám (`picked`) a co se překládá
  (`selected`), takže se vyžadovaný tag po uvolnění vrátí do stavu, který měl.

Ostatní pravidla:

- Skrytý tag (`never`) se řídí jen svým výchozím stavem, ať klient pošle cokoli.
- Pravidlo skupiny počítá jen tagy, které se právě nabízejí; vynucený tag se počítá jako vybraný.
  Skupina, která nemá co nabídnout, nic nevyžaduje.
- Vyžadovaný tag, který je sám `depends` a nemá vybraného rodiče, je chyba výběru se jménem rodičů.
- Klient: skupina `only_one` je select a vždy má vybranou jednu volbu (výchozí, jinak první; vynucená
  volba má přednost a select se zamkne). Tag, který se nově objevil, dostane svůj výchozí stav.
  Závislý tag bez rodiče zůstává na obrazovce zašedlý s textem „Available with …“, vynucený má
  „Required by …“. Dokud pravidla nejsou splněná, nejde build odeslat.
- API: požadavek bez tagů použije výchozí tagy desky. Požadavek s tagy se dopočítá stejně jako
  ve formuláři (doplní vyžadované, vyhodí závislé bez rodiče) a job vrátí tagy, se kterými se
  opravdu staví. Tag, který deska nemá, a výběr porušující pravidlo skupiny skončí 400 s důvodem;
  API za volajícího nic nehádá.
- Makra z `compileWith` vybraných tagů se přidají ke kompilaci a jsou součástí klíče keše.

Číselné tagy (`type: int`):

- Číselný tag je tag jako každý jiný: je vybraný nebo ne a platí pro něj `default`, `visible`, `dependsOn`,
  `requires`, pravidlo skupiny i výjimky desek. Navíc nese celé číslo. Vybraný se překládá jako
  `-D<KLÍČ>=<číslo>`, nevybraný se kompilátoru nepředá vůbec.
- Výběr a číslo jsou oddělené: o tom, co je vybrané, rozhoduje dál jen `selection.ts`, číslo na to nemá vliv.
  Vazba proto zamyká jen zaškrtnutí. **Číslo jde měnit vždy, když se tag překládá**, i když ho vynucuje
  jiný tag přes `requires`.
- Typický pár: `USE_TERRAIN` má `requires: [TERRAIN_CACHE_GRID]` a `TERRAIN_CACHE_GRID` má `visible: depends`
  s `dependsOn: [USE_TERRAIN]`. Dva tagy, které by na sobě oba byly `depends`, by se nenabídly nikdy.
- `value`, `min`, `max` jsou celá čísla v rozsahu 32 bitů; `value` musí ležet v mezích. Chybějící mez = bez omezení.
- API: číslo jde v seznamu tagů jako `"TERRAIN_CACHE_GRID=8"`, bez čísla se použije `value`. Číslo mimo meze
  a číslo u přepínače je 400. Job vrací tagy ve stejném tvaru, takže jdou poslat znovu tak, jak jsou.
- Skrytý číselný tag (`never`) se překládá vždy se svým `value`, ať klient pošle cokoli.
- Klient: u číselného tagu je vedle zaškrtnutí pole s číslem; dokud v něm není celé číslo v mezích,
  nejde build odeslat. Ve skupině `only_one` je pole pod selectem.
- Deska může mít vlastní číslo i meze: povolená výjimka číselného tagu smí nést `value`, `min` a `max`
  (`{ "key": "TERRAIN_CACHE_GRID", "default": true, "value": 3, "max": 8 }`). Co chybí, bere se z releasu,
  takže mez jde posunout, ale ne zrušit. Výsledek musí na desce dávat smysl (`value` v mezích), jinak je to
  chyba importu se jménem desky; čísla u přepínače jsou také chyba. `targetView` vrací tag už s čísly desky,
  takže klient ani `POST /api/jobs` o výjimce nemusejí vědět. V administraci jsou pole u tagu v Overrides;
  vyplnění čísla u tagu bez výjimky ji založí s výchozím stavem z releasu.
- Firmware musí makro umět převzít zvenku (`#ifndef` kolem vlastního `#define`), jinak build skončí
  na předefinování makra.

Výjimky desek (`allowed: false`) a vazby:

- Deska nemá zakázaný tag, tag, který vyžaduje (`requires`) něco, co deska nemá, a závislý tag,
  jehož všichni rodiče na desce chybí. Takové tagy se nenabízejí a API je odmítne s důvodem.
- `requiresIfAllowed` je volitelná vazba: na desce bez vyžadovaného tagu se tag nabízí dál, jen bez něj.
  Zvoleno podle doporučení v zadání; tvrdá vazba je výchozí, protože tag bez povinného společníka
  by se nepřeložil nebo nefungoval.
- `compileWith` nepřidá makro, které je tagem, jejž deska nemá.

Kontroly při importu a v editoru (`validateLinks`):

- chyba: neznámý klíč, odkaz na sebe, klíč v obou seznamech, kruh, vyžadovaný tag `never`
  s `default: false`, tag zapnutý ve výchozím stavu, který vyžaduje tag ve výchozím stavu vypnutý,
  číselný tag bez `value`, s `value` mimo meze nebo s `min` větším než `max`, a klíč nebo makro
  v `compileWith` se jménem `CLOUD_BUILD` nebo `CLOUD_HASH` (ta definuje služba sama);
- varování: výchozí výběr porušuje pravidlo skupiny (jen varování, aby se dál načetly starší soubory,
  které to dělají; klient si výběr srovná sám, API požadavek bez tagů odmítne), a vazba `requires`,
  kterou výjimka některé desky znemožní (se jmény desek).

Release soubor bez nových polí se chová jako dřív, až na dvě opravy: závislý tag se nenabízí na desce,
kde chybí všichni jeho rodiče, a `compileWith` nepošle do kompilace makro tagu, který deska zakazuje.
Buildy, kterých se druhá oprava týká, mají jiný klíč keše a sestaví se znovu. API dřív vracelo 400
na závislý tag poslaný bez rodiče; teď ho tiše vypustí.

## Limit na IP

- Nejvýš 3 aktivní joby (čekající nebo běžící) z jedné IP, další `429`.
- Nejvýš 20 jobů za hodinu z jedné IP, další `429` s `Retry-After`.
- Obě čísla jsou v administraci (nastavení `limits`).
- Opakované zadání téhož jobu ze stejné IP se počítá jen jednou.
- Odpověď z keše se nepočítá.
- Navíc obecná brzda v paměti API (`@fastify/rate-limit`, jen veřejné endpointy): 600 požadavků
  za minutu z jedné IP a `POST /api/jobs` nejvýš 3× hodinový limit jobů za hodinu (nejméně 60),
  včetně odpovědí z keše. Restart API počítadla vynuluje.
- IP z hlavičky od Caddy, IPv6 po `/64`.

## Mazání hex souborů

Úklid běží v API každých 5 minut (`services/cleanup.ts`), ručně jde spustit
v administraci v Nastavení. Lhůty se nastavují tamtéž.

- **Hex**: artefakt má v DB `expires_at`; maže se objekt v S3 i s logem a pak záznam.
  Každý job nahrává hex do vlastního souboru (`hex/<id jobu>.hex`). Nový build stejné kombinace
  přepíše záznam na svůj soubor, starý soubor smaže úklid osiřelých souborů.
  Job zůstane v historii a stahování vrací 410.
- **Logy** neúspěšných buildů se mažou po vlastní, delší lhůtě.
- **Historie jobů**: dokončený job zmizí po 90 dnech (až když nemá hex ani log).
- **Osiřelé soubory** v S3, na které v DB nic neukazuje a jsou starší než hodinu,
  se hledají jednou za hodinu a při ručním úklidu.
- **Vyprázdnit keš** v administraci smaže všechny hexy hned (po změně build prostředí).
- **Build image** maže každý worker sám: image postavené starým receptem hned,
  ostatní po `WORKER_IMAGE_RETENTION_DAYS` (14) bez použití. Poslední použití si
  worker vede ve `var/worker/images.json`. Použitím je job i to, že commit patří aktivnímu
  releasu (zapisuje kontrola releasů každou minutu), takže image aktivního releasu se nemaže
  a lhůta běží až od chvíle, kdy release přestal být aktivní nebo přešel na jiný commit.
  Maže se po kontrole releasů při startu a pak každých 10 minut. Image aktivních releasů, běžících jobů
  a commitů čekajících na job (hodinu po vrácení jobu do fronty) se nemažou bez ohledu na lhůtu, takže
  `WORKER_IMAGE_RETENTION_DAYS=0` znamená „smazat hned vše, co už nic nepotřebuje". Dokud worker nezná
  seznam aktivních releasů (API nedostupné od startu), nemaže nic.
- **Jiný env soubor**: `./ctl worker -e .env.worker` (i s `free-images`); starší zápis bez `-e`
  (`./ctl worker .env.worker`) funguje dál.
- **Ruční úklid**: `./ctl worker [-e env-soubor] free-images` se zeptá API na aktivní releasy a smaže hned
  všechny build image na stroji, které žádnému z nich nepatří (`apps/worker/src/free-images.ts`). Worker
  může běžet dál; image, který právě používá kontejner, zůstane. Když API neodpoví, nesmaže se nic.
  Maže všechny image `icb-build` na stroji, tedy i ty, které patří workeru pro jiné API na stejném Dockeru.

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

10. **Vazby mezi tagy** (hotovo): `requires` a `requiresIfAllowed` u tagu, pravidla přesunutá
    do balíčku `packages/selection`, výjimky desek platí pro všechny vazby i pro `compileWith`,
    formulář ukazuje důvod u zamčeného i nedostupného tagu. Popis formátu pro generátor je
    ve `.claude/skills/inav-cloud-build-catalog/references/format.md`.
11. **Číselné tagy a `CLOUD_HASH`** (hotovo, nevyzkoušeno proti běžící DB a build image): `type: int`
    s `value`, `min`, `max` v katalogu, v administraci, v klientovi i v API; každý build dostává
    `-DCLOUD_HASH`. Protokol workera se nezměnil, změna `icb-build` vynutí nové sestavení build image.
12. **Kódy tagů a CPU desek** (hotovo, nevyzkoušeno proti běžící DB): `code` u tagu a veřejný endpoint
    `/api/releases/{release}/targets/{target}/codes`; `cpu` u targetu. V editoru releasu se číslo,
    `depends on` a `requires` tagu upravují v popup okně; seznam targetů má sloupec CPU, filtry
    (CPU, výjimky, povolené / zakázané) a hromadné akce nad zaškrtnutými řádky.
13. **Uživatelé administrace** (hotovo; API vyzkoušené proti běžící DB, stránka v prohlížeči ne): stránka Users se seznamem účtů
    a logem přihlášení, viz Uživatelé administrace.

## Uživatelé administrace

- Stránka Users (v menu pod Settings) má dvě záložky: **Users** (seznam účtů, přidání, změna hesla
  a expirace, smazání) a **Stats** (log přihlášení s filtrem podle jména, IP a výsledku).
- Účet má přihlašovací jméno, heslo a nepovinnou expiraci. Všechny účty mají plná práva; práva jen
  pro čtení ani jiné role aplikace nezná.
- Tabulka `users` (migrace `0012_users.sql`): jméno jedinečné bez ohledu na velikost písmen, heslo jako
  scrypt hash (`password.ts`), `expires_at` (NULL = nikdy), `last_login_at`.
- Účet z `.env` zůstává jako vestavěný: nevyprší, v administraci nejde změnit a používá ho `./ctl`.
  Je to i pojistka, kdyby všechny účty v DB vypršely. Účet v DB se stejným jménem založit nejde.
- Session cookie nese otisk hashe hesla a účet z DB se ověřuje při každém požadavku, takže smazání,
  vypršení i změna hesla odhlásí účet hned.
- Tabulka `login_log`: pokusy o přihlášení přes formulář, úspěšné i neúspěšné (neznámý uživatel, špatné
  heslo, vypršelý účet), s IP a prohlížečem. Drží jméno místo odkazu, takže přežije smazání účtu.
  Požadavky s HTTP Basic se nezapisují. Úklid maže záznamy starší než 180 dní.
- API: `GET/POST /api/admin/users`, `PATCH/DELETE /api/admin/users/{id}`, `GET /api/admin/logins`.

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
- **Build image**: staví si ho každý worker sám (`docker/build-image`, asi 2 minuty, 2,9 GB).
  Tag je `icb-build:<commit>-<otisk receptu>`, takže změna Dockerfile vynutí nové sestavení.
  Registry není potřeba.
  - **Worker staví image na pozadí a joby bere dál.** Seznam commitů, pro které image ještě nemá,
    posílá v každém `POST /api/worker/claim` (`missingCommits`) a API mu joby pro tyto commity nepřidělí
    (`claimJob`). Fronta proto nestojí: joby releasů, které worker má, běží dál, a joby nového releasu
    počkají na první worker, který image dostaví. Stavba se s běžícími buildy dělí o CPU. Worker po tu
    dobu zůstává `accepting: true`, v administraci má jen poznámku „Preparing build image: …".
  - **Kontrola releasů**: při startu a pak každou minutu si worker vyžádá aktivní releasy
    (`POST /api/worker/releases`: `ready` s commitem) a commity bez image zařadí ke stavbě, od nejnovějšího
    releasu, jeden po druhém. Zachytí tak release přidaný nebo přesunutý na jiný commit dřív, než pro něj
    přijde job. Při startu bere joby hned po první kontrole, nečeká na dostavění; do té doby hlásí
    `accepting: false`. Při málo místa na disku stavba počká na další kontrolu.
  - **Selhání přípravy**: worker si commit zapamatuje, přestane ho v `claim` hlásit jako chybějící a job
    pro něj zkusí image postavit sám, uvnitř jobu. Job tak skončí chybou s důvodem ve vlastním logu a nečeká
    marně ve frontě. Kontrola releasů zkouší takový image znovu až po 30 minutách.
  - **Job pro commit, o kterém worker nevěděl, že mu chybí** (job zadaný před změnou commitu releasu, image
    smazaný mezitím, release novější než poslední kontrola): worker job po `claim` vrátí do fronty
    (`/api/worker/jobs/{id}/release`, pokus se nepočítá), commit zařadí ke stavbě a hlásí ho jako chybějící.
    Job si vezme worker, který image má, nebo počká; uživatel ho po tu dobu vidí jako čekající.
  - **Log přípravy image**: výstup `docker build` posílá worker po dávkách do API
    (`POST /api/worker/image-log`, pořadové číslo; dávka číslo 1 začíná nový log). API drží u každého
    workera jen log poslední přípravy (tabulka `worker_image_logs`, migrace `0015_worker_image_logs.sql`,
    nejvýš 1 MB). V administraci je u workera odkaz „Build image log"
    (`GET /api/admin/workers/{id}/image-log`, živě přes socket.io, událost `image-log`).
  - **Více workerů na jednom stroji** (jeden Docker): sestavení image hlídá zámek sdílený mezi procesy
    (`apps/worker/src/lock.ts`, soubor s PID ve `WORKER_LOCK_DIR`, výchozí systémový temp). Druhý worker
    počká a pak image jen najde hotový. Zámek po spadlém workeru se pozná podle neexistujícího PID.
    Každý worker na stroji potřebuje vlastní `WORKER_TOKEN` a `WORKER_WORK_DIR`.
- **Build**: `docker run --network=none --cap-drop=ALL` s limitem paměti, uvnitř
  `ninja TARGET` (typ `Release`). Hex se z kontejneru kopíruje přes `docker cp`.
- **`CLOUD_BUILD`** je definované při každé kompilaci. Přidává ho `docker/build-image/cloud-build.cmake`
  (háček `CMAKE_PROJECT_INCLUDE`) jako volbu kompilátoru, aby ho viděl i generátor nastavení INAV.
  Ve forku s `CLOUD_USE_*` to vypíná volitelné funkce, dokud je nezapne příslušný `CLOUD_USE_*`.
- **`CLOUD_HASH`** je definované při každé kompilaci jako `-DCLOUD_HASH=<8 hex znaků>`: začátek hashe buildu
  (klíče keše), tedy stejný pro všechny joby se stejným commitem, targetem a tagy. Přidává ho API ve chvíli,
  kdy job předává workerovi (`claimJob`), k tagům a makrům jobu. Do klíče keše nepatří, protože z něj vzniká.
  Firmware ho zatím nepoužívá; hodnota je holý token (`1a2b3c4d`), na text ho převede stringifikace v makru.
  Hexy sestavené před touto změnou ho nemají, dokud se keš nesmaže.
- **Warningy kompilátoru jsou chyby**: stejný háček přidává `-Werror`, takže kombinace tagů, která se
  nepřeloží čistě, skončí jako neúspěšný build a ne jako hex.
- **LTO** běží souběžně: stejný háček mění `-flto` na `-flto=auto` (cmake 3.22 v image dává holé
  `-flto`, GCC pak linkuje sériově a varuje). Build MATEKF405 se tím zkrátil z 36 na 18 s.
- **Build tagy** jobu (výběr i makra z `compileWith`) se kompilátoru předají jako `-D<TAG>`, číselný tag
  a `CLOUD_HASH` jako `-D<TAG>=<hodnota>`. Worker je dá kontejneru v `ICB_TAGS`,
  `icb-build` je zapíše do souboru `/home/builder/icb-defines.rsp` a kompilátor si ho čte přes `@soubor`,
  takže se cmake nemusí pro každý job konfigurovat znovu. Klíč tagu musí být platné jméno makra v C.
- **Commit jobu**: job si při zadání uloží commit releasu (`jobs.commit_sha`, migrace `0016_job_commit.sql`)
  a worker ho dostane právě s ním. Když se commit releasu změní, zatímco job čeká ve frontě, sestaví se
  job pořád ze starého commitu, ze kterého má klíč keše; nové požadavky už jdou na nový commit.
  Statistiky zapisují commit jobu.
- **Klíč keše** = commit + target + tagy a makra z `compileWith`. Recept image v něm není; po změně
  toolchainu je potřeba keš smazat ručně.
- **Log** je veřejný: `GET /api/jobs/{id}/log` (živě po dávkách), `/log/text` (celý log, klient ho
  načte po dokončení buildu) a `/log/download`.
- **socket.io** je jen pro přihlášenou administraci a jen ke čtení. Události se
  rozvádějí uvnitř jednoho procesu API; víc instancí API by potřebovalo
  Postgres LISTEN/NOTIFY.

## Produkce

- `.env`: `APP_ENV=prod`, `COMPOSE_PROFILES=` (bez testovacího S3 a Admineru),
  skutečné `S3_*`, `SITE_ADDRESS` s doménou.
- S doménou v `SITE_ADDRESS` musí být `HTTP_PORT=80` a `HTTPS_PORT=443`: Caddy na nich získává
  certifikát a na 443 web běží. S výchozími 8080 a 8443 certifikát nezíská.
- **gVisor na stroji s workerem** (jen Linux): nainstalovat `runsc` podle
  https://gvisor.dev/docs/user_guide/install/, pak `sudo runsc install`,
  `sudo systemctl reload docker` a zkouška `docker run --rm --runtime=runsc hello-world`.
  Do `.env` workera `WORKER_RUNTIME=runsc`.
- Worker při startu skončí chybou, když Docker nastavený runtime nezná. Když
  mimo `APP_ENV=dev` běží na `runc`, pracuje dál, ale v administraci u něj svítí varování.

### Worker jako služba (systemd)

Unit je v `deploy/icb-worker.service`. Počítá s repem v `/home/error414/inav-cloud_build`,
uživatelem `error414` a nastavením v `.env.worker`; jiné cesty a jméno se upraví přímo v souboru.
Na Ubuntu nevyzkoušeno.

1. Uživatel s přístupem k Dockeru, kterému patří repo (worker zapisuje do `var/` a `dist/`):

   ```bash
   sudo usermod -aG docker error414
   sudo chown -R error414:error414 /home/error414/inav-cloud_build
   ```

2. Instalace a spuštění:

   ```bash
   sudo cp deploy/icb-worker.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now icb-worker
   ```

3. Stav a log: `systemctl status icb-worker`, `journalctl -u icb-worker -f`.

- **Node**: systemd nečte `.bashrc`, takže Node z nvm nenajde. Buď Node 22+ nainstalovat
  systémově, nebo v unit odkomentovat `Environment=PATH=…` s cestou k němu.
- **Aktualizace**: `./ctl worker` při každém startu workera znovu sestaví, po `git pull`
  stačí `sudo systemctl restart icb-worker`.
- **Vypnutí**: `systemctl stop` pošle `SIGTERM` jen workeru (`KillMode=mixed`). Ten až 30 s
  čeká na běžící buildy, vrátí joby do fronty a odhlásí se od API; systemd mu dává 60 s.
- **Chyba při startu** (chybí token, Docker nezná `runsc`): worker skončí a systemd ho
  po 10 s zkouší znovu. Důvod je v `journalctl`.
- **Více workerů na jednom stroji**: unit zkopírovat pod jiným jménem a s jiným env souborem.
  Každý worker potřebuje vlastní `WORKER_TOKEN` a `WORKER_WORK_DIR`.

## Otevřené otázky

- Graceful vypnutí workera (Ctrl+C vrátí joby do fronty) není vyzkoušené.
- gVisor (`WORKER_RUNTIME=runsc`) není vyzkoušený, na Windows nejde pustit.
  Neví se, jestli v něm build INAV projde a jak moc ho zpomalí.
- Úklid s víc instancemi API: zámek v Postgresu brání souběhu, nevyzkoušeno.
