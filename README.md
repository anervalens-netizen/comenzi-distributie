# Distribution application

This public repository contains source code, reusable configuration examples and fictional test fixtures. Operational records, real customer/product data, credentials, private deployment configuration and production backups are maintained separately by the operator.

## Development and CI

The combined order catalog separates merchandising and consumables (including
the existing rolls category) into a presentation tab. Product IDs, saved lines,
quantities and existing export routing remain stable. Private catalogs supply
the product descriptions and photographs.

Activation partner headers sort the entire authorized result before pagination.
The recent column counts today and the four preceding calendar dates in
Europe/Bucharest, independently of selected reporting months. Source dates stay
visible because operator delivery can lag the current date. The optional
`MOBIUP_ACTIVATIONS_VODAFONE_ONLY_MANAGER_IDS` configuration hides the Digi column
for those manager accounts and their currently assigned agents. It changes table
presentation only; provider authorization and ledger separation are unchanged.

Use the Node.js and package-manager versions specified by the CI workflow.

```sh
npm ci
npm run prepare:public
npm run check
```

Tests use isolated temporary data. Never point CI at a production database or import real account, customer or employee data. Run application-specific regression checks before publishing changes.

## PostgreSQL reporting cache verification

Published reporting components are private, read-only SQLite files. Their builder
checks SQLite integrity and hashes the complete data before publication. A small
verification record lets a later warmup or application process reuse that work in
the same system boot. It binds the verifier version, exact receipt bytes, and
bigint file identities for both data and receipt, including inode, mode, ownership,
link count, size and nanosecond modification/change times.

A missing or older record, a new boot, or a changed identity requires the full
hash and integrity checks again. Unsafe links, writable files, corrupt content
and changes during verification are refused. This uses the existing private,
same-user cache trust boundary; it is not a signature against a compromised
cache owner. It does not cache authorization, source revisions or report results.
Database snapshot and live access-scope checks remain unchanged.

Unpinned activation reports and combined partner pages materialize only the
application, both operator ledgers and reports, and Vodafone Focus evidence.
They retain the full publication version and recheck the caller's access.
The smaller collection shares verified files and the publisher lock with the
complete projection. SIM previews use the same checked files through a separate
staging profile. They keep the full source state from the transaction, pin private
copies and retain the publication checks for every dependency, including the
Vodafone ledger for Digi. Unrelated sales history changes no longer force a
history export during SIM preparation. Pinned reports, warmups and history
imports still require a complete projection.

The optional synthetic measurement includes the SQLite export,
report worker and final version check on separate cold caches.

```sh
MEASURE_ACTIVATION_PROJECTION=1 node tools/test-business-projection-cold.mjs
```

## Commercial Focus and portfolio reads

In PostgreSQL mode, commercial Focus reads sales and customer history through
the same verified reporting publication. A missing sales month is distinct
from a failed projection read. The application still resolves the offer and
the authorized seller identities for each request.

The initial unfiltered portfolio query computes distinct filter choices with
the totals. A narrowed page cannot populate that cache. PostgreSQL can skip
records that cannot contain the agent's warehouse before applying the existing
membership check. The map keeps one pending viewport request per active filter
selection and checks the latest visible area before displaying the result.

## Pure business differential checks

The [isolated fixture adapter](tools/business-differential/README.md) compares
billing-period and partner-activity helpers at exact source revisions. Its
synthetic invariants cover boundaries, net billing days and incomplete/stale
history. It does not qualify database migration or authenticated report parity.

## Interactive manager reports

Manager AI report exports include a read-only A2UI 1.0 preview. Open the report rows in the conversation to view up to ten rows, the export size and source coverage. Downloads and conversation text also work independently. The authenticated preview requires the scope that produced the report. The Digi activation import journal supplies one row per operation to global managers without portfolio filters. Earlier imports may have only the source row count; absent reconciliation measures remain unknown.

In manager chat the agent can also display a table, an ordered set of steps, or labelled facts whenever the structure helps. These cards can appear without reading a report or creating a file. Each answer can carry one card, which the agent can revise before finishing. The conversation keeps the text and displays the card in its original portfolio selection.


For synchronous manager integrations, `POST /api/manager-ai` returns the answer on the requesting connection. The operation can exceed ten minutes while the provider or data tools make progress. Ten minutes without progress produce HTTP 504. A client disconnect is recorded as 499; the closed connection cannot receive a response. Repeating the POST starts a fresh, potentially billable analysis. Use the conversation submission ID and status/events endpoints to resume an existing durable turn. An authenticated manager can stop their own conversation's current attempt after signing in again.

## Monthly commercial trends

Accessory category totals and Prepay product/activation totals open a monthly graph and
table for exactly the selected reporting months and authorized filters. Missing
imports remain gaps; covered months with no sales are zero. Accessory values
retain the ex-VAT/gross labels. Active, fully covered historical sales can supply
a missing product-report month without writing or combining overlapping sources.

## Per-product replenishment limits

Configured product categories use an agent's net sales in the three complete months and a category minimum. Quantities above the allowance require a currently assigned manager's approval of the saved draft; finalization consumes that approval atomically. Managers review requests and global managers configure category minimums under Orders → Confirmations. See [policy and billing metric definitions](docs/ORDER-LIMITS.md).

## Leave and notification workflows

Agents can select leave dates, sign on a tablet or upload a photograph of a signed paper form, download the PDF and open a prepared email. Managers have a scoped request list, calendar and audited decisions. Both roles have a notification bell and history. See [workflow details](docs/LEAVE-NOTIFICATIONS.md).

## Deployment

Configure actual hosts, filesystem paths and secrets privately. Files under deploy/ are templates, not an inventory of live machines. Preserve installed application identifiers and existing databases during upgrades. Operator deployment records and rollback procedures belong outside Git.

The standalone entry waits for the specific `HOST` address before starting the
HTTP server. `HOST` must be an IPv4 or IPv6 literal; it defaults to loopback and
rejects wildcard addresses. Only `EADDRNOTAVAIL` is retried, for at most
`MOBIUP_BIND_TIMEOUT_MS` (default 60000, maximum 300000). Timeout exits nonzero;
the service template uses `Restart=on-failure`, a delay and a start-rate limit.
`network-online.target` alone does not guarantee that an overlay address exists.
An address disappearing after the probe still fails the actual bind; no fallback
interface is used. A persistent failure can exhaust the systemd start limit and
requires operator diagnosis. Configure the bind address and matching proxy
upstream privately.

`GET /api/health` is unauthenticated process liveness only; it does not initialize
or query the database. `GET /api/admin/status` requires a global manager session
and returns read-only aggregate history import dates/coverage and portfolio
projection revisions/pending rows. Missing/error states are explicit; no source
filenames, paths, customers or raw errors are returned. Coverage bounds do not
prove that every intervening month was imported, and `current` refers only to the
portfolio projection's recorded dirty queue. Backup success remains the external
backup job's responsibility, not an HTTP health claim. Existing import screens
remain available for job details. Activation checks liveness plus anonymous
`/api/bootstrap` for database initialization; configure `MOBIUP_READY_URL` when
using a custom health URL, and size the activation wait for any longer bind wait.

Full recovery requires runtime, classified resources and product assets configured
through the existing `MOBIUP_RECOVERY_*` settings. The runtime includes
`bind-ready.mjs`. Backups preserve SQLite snapshots, history originals and a
checksummed recovery manifest. `deploy/restore.py` requires the archive checksum
sidecar, validates required resources against the compiled release and restores
only to a new isolated directory; it does not start services. Derived portfolio
and activity models are rebuildable and do not replace authoritative history.
Synthetic recovery tests are not evidence of a production restore or a real
reboot, and cannot establish production RPO/RTO.

Scheduled backup snapshots and retention restore checks use
`deploy/storage_workdir.py`. Configure `MOBIUP_SCRATCH_ROOT` to a local filesystem
outside long-term backup directories. The default reserve is 40 GiB and maximum
projected occupancy is 75%; private test environments may explicitly configure
`MOBIUP_SCRATCH_MIN_FREE_BYTES` and `MOBIUP_SCRATCH_MAX_USED_RATIO`. Scratch uses
physical allocation, bounded writes and process leases. Its root GC command
preserves live leases and collects abandoned work, including interrupted SQLite
snapshots and archive construction. Manual CLI allocations require the live
owning job's `--owner-pid`; finish that job before `release`. External commands
must respect their declared size; this helper is not a host filesystem quota.

Retention preserves the newest two hash-complete local generations plus the
latest restore-validated fallback when different. Without any validated fallback,
it refuses to prune. Successful NAS restore validation publishes a hash-bound
`.validated.json` receipt before older NAS generations are removed; the matching
local archive receives the same validation identity. `deploy/receive_backup.py`
treats the source receipt as a completion marker. It verifies the copied bytes
by restoring them in receiver-local scratch before publication or pruning. Older
receipts are revalidated once. Its caller must check the source mount identity
and configure local restore scratch with sufficient space. A NAS or validation
failure preserves the last validated recovery generation and fails visibly.
Portfolio receivers that already copy a daily set can run
`deploy/verify_received_generation.py` on their locally staged Comenzi directory
before promotion or pruning. Configure a private local receipt outside the
incoming set and a local scratch directory. For an age-encrypted copy, supply
the receiver identity and private local decryption scratch on tmpfs. The
operation decrypts the stored bytes, runs the same full restore, records the
verified digest, and always preserves at least 40 GiB on the restore disk.
Keep the periodic scratch GC installed and the normal backup schedule enabled.

`deploy/restore.py` remains the separate explicit recovery path to a new
destination. `MOBIUP_RESTORE_MAX_BYTES` can size an attended recovery independently
of temporary-test space policy. It never overwrites production or starts services.

Installations can provision `MOBIUP_SOURCE_SYNC_GATE`, or the path-only file
`/etc/mobiup-comenzi-source-sync-gate`, to reconcile the canonical checkout before
activation. `deploy/sync_source.py` reads that checkout from the same application
registry used by monitoring and accepts only clean fast-forwards to commits in
the authorized remote branch. Dirty/divergent work is preserved and prevents
activation; selecting an older runtime never resets source history. Optional
`project_ops.source_mirrors` are compatibility workspaces, not competing canonical
definitions. Runtime releases and persistent data retain their separate roles.

Backend frame URLs use unique basenames derived from the Debug ID, so basename
fallback cannot confuse RSC and SSR entries. Runtime filenames stay unchanged.
Receiver uploads must also use those unique basenames for the private JS/map
pairs and verify their bytes; matching names and Debug IDs alone is insufficient.

Install the reviewed `deploy/activate-release.sh`, `backend-frame-identity.mjs`
and `error-reporting.mjs` together in an administrator-controlled directory
outside runtime releases. Update the references when the reporting modules
change. Preflight compares the packaged modules to those references and checks
the backend manifest and bundle bytes using the installed validator. The
application service loads the packaged JavaScript after the release switch.

Backend source maps remain private and use a release-bound Debug ID for each
server bundle. Full relative paths distinguish RSC and SSR bundles sharing a
basename. The runtime reports an ID only for an artifact in its matching
manifest; missing or mismatched evidence retains the original frame. Worker
maps retain their existing identity. This identifies artifacts; it does not
repair missing mappings in upstream transforms. Verify received frames before
activating a release, and preserve the private artifact and receiver receipt.

## Contributions

Read AGENTS.md. Use a GitHub noreply author address. Keep public issues and comments limited to generic code behavior; exclude private logs, screenshots, addresses and account information. Run the public-data guard before committing.

The resource files used by builds are generated and ignored by Git. `npm run prepare:public` creates synthetic CI inputs only and refuses to overwrite unclassified existing resources. Production builds must use a separately stored, explicitly classified private resource set; synthetic builds must never be activated in production. See tools/build-private.mjs.

## Standalone dependency boundary

`build:server` traces every emitted server chunk and worker with `@vercel/nft`
under both SSR and React Server Component conditions. It reconstructs the
standalone dependency directory from the installed source tree, preserving
nested package versions, instead of shipping Vinext's complete build-tool tree.
Unresolved trace warnings fail the build. `runtime-dependencies.json` records
entry points, copied files and package versions. The full check relocates the
artifact outside the checkout and consumes complete bootstrap, HTML and RSC
responses; this prevents missing dependencies from resolving through the source
checkout. Application and worker regression tests exercise the resulting build.

The build uses the native binding locator in `@mapbox/node-pre-gyp` through
`@vercel/nft`. It shares the project's `tar` 8 override. The standalone
`node-pre-gyp` archive CLI expects tar 7 callback and stream APIs and is
outside this build contract. Before adding a native installation or packaging
step, qualify it separately with a compatible upstream tool. Run
`node tools/test-nft-locator.mjs` to check the resolved archive dependency
and exercise the locator on a synthetic package without loading tar.

The build uses the original MIT-licensed `shadcn@4.22.1` stylesheet in
`app/vendor/shadcn/`. Updating the stylesheet requires refreshing that copy
and its upstream license. `components.json` remains the configuration entry
point for the separately installed shadcn CLI. Vinext remains a runtime
dependency: the standalone server imports its
production server. The stable framework is pinned to 1.1.0. Its Satori dependency
uses the compatible fflate 0.7.5 security backport through a scoped override,
avoiding the vulnerable ZIP64 parser without downgrading the framework. Source
audits therefore include Vinext's build dependency chain even though unreachable files are excluded from release artifacts.
The upstream braces advisory [GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm)
was withdrawn on October 23, 2026. Keep build jobs isolated from production
credentials and verify each installed artifact's actual inventory independently
of the source audit.

Optional `MOBIUP_NAS_LATEST_ONLY=1` retains one NAS generation only after the
supported restore command successfully restores that generation to an isolated
local temporary directory. Restore failure preserves previous NAS generations.
The default fourteen-day retention remains available. Local backup space must
also accommodate the temporary restored generation. Install `backup.py` and
`restore.py` together so the retention gate uses the current restore contract.
Restore defaults to 8 GiB of uncompressed archive members and 100,000 entries.
For larger history sets, explicitly set `MOBIUP_RESTORE_MAX_BYTES` to a positive
integer byte limit in both the backup service and manual restore environment.
Size it against the full archive inventory and available temporary disk space;
checksum, path, resource, database and entry-count checks still apply.

## Manager access

The manager workspace separates operational activity (Sinteză), product sales
(Accesorii, including an additional-products view), and prepaid SIM sales and
activations (Prepay). Operational activity has one monthly selector; commercial
reports share direct multi-month selection and visible project toggles. The
customer portfolio report retains its explicitly monthly scope. Changing the
presentation does not change authorization or activation eligibility.

Agents reuse the same Accesorii and Prepay reports for their own portfolio.
Prepay sales remain available independently of activation access; only the
Activări subtab requires that permission. Their report controls select months,
while seller and project scope come from the authenticated account. Customer
reports retain a single month and do not expose manager reconciliation controls.

Product mappings are evaluated when reading sales and SIM 0 cohorts. Updating
only product mappings or their revision does not require rebuilding activation
facts. Report compatibility still requires identical structural rules, and
detail/export selection tokens include the complete current rules. Unmapped
products remain inspectable by source category and subcategory.

Activation partner summaries distinguish identified work points, personal sales
and activations whose point identity remains unresolved. Browse groups and
activation counts are not work-point counts. Personal sales remain in totals;
detail and export retain the same authenticated scope. A reported handset
category of `-` is explicit noncommissionable evidence, not a missing value.

All managers can view national activity, partners, orders, stock, inventory and sales, with region and agent filters. Regional assignments still govern account changes and order writes. Transfer managers retain national write access. Operational order and transfer mutations revalidate the current account, exact session and applicable scope in the SQL mutation, after asynchronous preparation. Managers change their own password from their profile; regional managers reset assigned agents' passwords under Team → Passwords and accounts (the default subtab). Regional managers cannot change other regions' accounts or manager assignments.

Stock and sales imports revalidate the exact manager session at persistence.
History import jobs remain revocable until their data commit; completed work is
preserved. A denied job cannot change active facts. A content-addressed source or
projection manifest created before revocation may remain under existing archive
retention, without becoming active report data. Login limits reserve the IP
allowance before consuming account attempts and delete expired keys in bounded
batches. Agents can see the stock import date in Europe/Bucharest; the import
filename remains in the manager presentation.

Recurring SIM installations can configure `MOBIUP_RECOVERY_AUTOMATION` alongside
the three existing full-recovery roots. An explicit `recovery-files.json`
allowlist includes only the small automation payload in the existing archive.
Backup and restore validate the required provider tooling contract, file hashes,
chronology policy and matching runtime release. Missing or incompatible tooling
must stop the private runner. Relative tooling paths support isolated recovery;
restoring never starts the runner or a service. Install the matching
`sim_tooling.py` helper with backup/restore and include it in the runtime.

## Runtime Agents nativ (alpha)

Cele cinci pachete `@openai/agents*` provin din aceeași versiune oficială
[`v0.22.0-alpha.3`](https://github.com/openai/openai-agents-js/releases/tag/v0.22.0-alpha.3).
`package-lock.json` fixează arhivele și integritatea SHA-512.
`tools/agents-alpha-manifest.json` înregistrează SHA-256 pentru arhive și fișierele
native. `npm ci` verifică versiunile, lockfile-ul și binarele înainte de construire.
Nu se comit binare în Git. Standalone include addon-ul și executabilele oficiale,
plus dependențele JavaScript urmărite; orice avertisment de rezolvare oprește
construcția. Pentru dispatcher-ul Koffi sunt excluse numai pachetele opționale
pentru alte platforme, declarate explicit în pachetul blocat.

Arhivele alpha sunt pentru Linux x64, Node 22 sau mai nou, glibc minimum 2.39 și
OpenSSL 3. Verificați aceleași condiții în CI și pe orice gazdă de recuperare
înainte de activare. Build-ul Cloudflare nu încarcă providerul nativ.
Adaptorul validează apelurile de instrumente din cadrele Responses și cere ca
identificatorii, numele, namespace-ul și argumentele să corespundă răspunsului final
înainte de admiterea nativă. Cadrele divergente sunt respinse înainte de accesul la date.
Testele de contract folosesc SDK-ul instalat cu transport sintetic, fără apeluri
externe. Testul `tools/test-manager-ai-native-runtime.mjs` execută artefactul
relocat cu două conversații simultane, upload, A2UI, streaming și deduplicarea
reluărilor; măsoară memoria procesului cu heap-ul Node limitat la 384 MiB.
Măsurarea sintetică nu înlocuiește verificarea memoriei serviciului activ.

Istoricul, fișierele, evenimentele și identificatorii de depunere rămân în stocarea
aplicației. Mesajele istorice sunt convertite în `initialMessages` la fiecare
schimb. Nu se persistă checkpoint-uri native alpha și nu se promite reluarea unui
apel de model întrerupt pe alt worker. Reconectarea la evenimente și evitarea
cererilor duplicate folosesc contractul existent al aplicației. Formatul alpha
poate avea schimbări incompatibile; actualizați toate cele cinci pachete împreună
și calificați din nou contractele și artefactul relocat înainte de activare.

The [public Agents SDK 0.23.1](https://github.com/openai/openai-agents-js/releases/tag/%40openai/agents%400.23.1) ships a matching registry family without a Codex native bundle. Its loaded exports lack `NativeProvider`, `NativeError`, `ResponsesModel` and `telemetry`, and its `Agent` has no instance `run` method. The native Codex package also
pins Core to 0.22.0-alpha.3 and imports the Core subpaths `utils/tool-schema`
and `model-retry`, which Core 0.23.1 does not export. Keep the official alpha
family together for the current manager runtime. The separate `openai` Responses
API client is pinned to 7.74.0.

## Analize SQL și Python pentru manageri

Agentul managerilor folosește API-ul nativ `Agent.run` din OpenAI Agents SDK pentru
TypeScript `0.22.0-alpha.3`, cu `NativeProvider` și un adaptor `ResponsesModel`.
SDK-ul trimite cererile la Responses API și coordonează instrumentele aplicației.
Adaptorul păstrează modelele selectate, limitele, verificarea răspunsurilor și
transportul fără reluări automate. Instrumentele host Codex nu sunt activate.
Callback-urile rulează secvențial, cu reverificarea autorizării aplicației.
Comenzi păstrează istoricul și fișierele în stocarea proprie. La reconectare, panoul
reia evenimentele de la ultimul mesaj primit. Aplicația reverifică drepturile asupra
portofoliului la fiecare citire și înainte de livrarea rezultatului.

Panoul AI poate analiza tabele de business din portofoliul selectat în conversație și poate
atașa exporturi la răspuns. Cererile de analiză pot folosi SQL pentru îmbinări și agregări,
sau Python pentru calcule și fișiere. Perioada, granulația și acoperirea surselor sunt disponibile în
tabelele `_datasets` și `_coverage`. Limita unei selecții este de șase tabele, 12 luni
pentru fiecare sursă temporală și 80.000 de rânduri cumulate. O sursă neacoperită sau o
selecție prea mare este semnalată. Un export limitat precizează numărul de rânduri.
Fișierele Excel generate sunt livrate ca valori, iar exporturile CSV și TSV sunt rescrise
pentru a trata formulele din câmpurile text drept text.

Funcția este disponibilă pe instanța Node Linux cu `MOBIUP_MANAGER_AI_SANDBOX_ENABLED=1`,
Bubblewrap, libseccomp și runtime-ul Python gestionat de administrator. Construcția standalone
include programul de execuție. Sandboxul folosește o copie SQLite cu datele autorizate,
atașamentele selectate și un spațiu temporar de lucru, cu un singur proces de analiză
simultan pe instanță. Accesul la rețea și la fișierele aplicației de pe gazdă este izolat.
Verifică pornirea în condițiile serviciului și o analiză SQL/Python cu date fictive înainte de activare.

Tabelul `sales_team_monthly` permite comparații pe manager, proiect și agent. Folosește portofoliul autorizat curent, asocierile vânzătorilor (inclusiv aliasurile istorice), grupele comerciale și sursa lunară din rapoartele de vânzări. Pentru medii se numără agenții eligibili distincți, inclusiv cei fără vânzări observate. Tabelul distinge valorile necunoscute de zero și indică acoperirea sursei și ultima vânzare a agentului. La cumularea echipelor cu agenți comuni, deduplicați agenții și valorile lor. În vederea globală, agenții fără echipă au câmpul `manager` nul. Tabelul include fiecare grupă comercială pentru fiecare agent și lună. Dacă un portofoliu mare depășește bugetul de analiză, selectați o regiune sau o perioadă mai scurtă.

Pentru un serviciu web cu protecții systemd, instalează brokerul din același build
ca aplicația, într-un director de release administrat de root. Unitatea
`mobiup-comenzi-analysis.socket` admite conexiuni de la utilizatorul serviciului web.
Configurează local `SocketUser`, calea executabilului Node și
`MOBIUP_MANAGER_AI_SANDBOX_SOCKET` în serviciul web. Instalează `deploy/analysis-broker-release.py` și indică executabilul în configurația
privată `/etc/mobiup-comenzi-analysis-broker-gate`. Activatorul verifică și pregătește
artefactele prin SHA-256 atât pentru versiunea nouă, cât și pentru revenire. La
fiecare conexiune, systemd transmite serviciului manifestul versiunii active.
Fiecare conexiune pornește un proces sub o identitate separată, fără acces la
datele persistente ale aplicației. Brokerul rulează același worker Bubblewrap.

Cheia OpenAI rămâne în configurația privată a serviciului. Când runtime-ul izolat
nu este disponibil, rapoartele standard din panoul AI rămân disponibile.

## Lucru mobil și offline

Datele consultate și ciornele se păstrează automat pe dispozitiv, fără activare manuală. Aplicația nu descarcă preventiv întregul portofoliu; fără conexiune sunt disponibile doar datele deja păstrate local. Fundalul hărții necesită conexiune.

Ciornele de comenzi și transferuri, modificările fișelor, vizitele și planurile sunt păstrate separat pentru fiecare cont în IndexedDB. „Salvat pe telefon” confirmă doar persistența locală. Operațiunile se sincronizează în ordine când aplicația este deschisă și conexiunea revine. Finalizarea și exportul necesită confirmarea serverului. Erorile de sesiune, permisiune sau revizie păstrează lucrul pentru verificare. Recuperarea este disponibilă în comanda, fișa partenerului sau planul afectat: compară versiunile și alege explicit modificările locale sau versiunea serverului. Operațiunile deja trimise își păstrează identitatea și conținutul la reîncercare; rezolvarea arhivează copia veche și creează o operațiune nouă numai după verificare. Comenzile șterse ori finalizate permit recuperarea într-o ciornă nouă, iar accesul retras nu permite retrimiterea.

Transferurile afișează separat salvarea pe telefon și confirmarea serverului. Modificările concurente din file diferite rămân disponibile pentru comparare și alegere explicită; finalizarea așteaptă confirmarea serverului. Dacă transferul a fost finalizat sau nu mai este disponibil pe server, arhivarea explicită păstrează o copie locală descărcabilă și oprește sincronizarea ciornei. Crearea unui transfer nou necesită conexiune.

Notificările push acceptă numai endpointuri HTTPS canonice ale FCM, Mozilla, Apple și Windows Push. Redirecționările sunt refuzate, iar abonamentele vechi care nu respectă politica sunt omise fără accesarea destinației. Furnizorii push personalizați nu sunt acceptați. Încrederea DNS/TLS rămâne limitată la furnizorii enumerați.

Actualizările PWA nu reîncarcă automat editorul. Activarea unei versiuni noi este oferită după golirea cozii, iar resursele versiunilor anterioare rămân disponibile taburilor deschise.

Din fișa partenerului, agentul poate înregistra explicit o vizită fără să reintroducă firma sau agentul. Nota, pasul următor și data revenirii sunt opționale; o revenire datată reutilizează planul zilei. Apelurile, facturile, coordonatele GPS și opririle planificate nu creează automat vizite. O perioadă fără vizite înregistrate înseamnă lipsă de dovezi în aplicație, nu dovada că agentul nu a mers la client.

Fișa și lista disting pinul confirmat manual, poziția GPS, adresa completă, strada/adresa aproximativă, centrul localității și poziția necunoscută. Proveniența, precizia GPS disponibilă și data actualizării sunt afișate în context; pinii aproximativi nu sunt ETA sau dovadă de vizită. Confirmarea manuală este protejată de fluxul existent de geocodare.

Cardul compact „Necesită atenție” din Parteneri combină numai acțiuni existente: lucrul local al contului curent de pe dispozitivul curent, reveniri scadente, poziții de confirmat, semnale din raportul pe clienți, acoperirea sursei și excepțiile CRM autorizate. Momentul încărcării sursei este separat de data până la care există acoperire; weekendurile sau sărbătorile nu produc singure alerte.

Runtime-ul Node construiește un model derivat, regenerabil pentru portofoliu, cu revizii dedicate datelor și acoperirii utilizatorilor. Triggerele SQLite urmăresc și modificările făcute din alte conexiuni, fără funcții SQL private. Browse păstrează paginarea, totalurile și fațetele complete pentru selecție; harta agregă după nivelul de zoom și permite apropierea până la punctele individuale. Datele autoritative nu sunt rescrise pentru această optimizare.

## Customer sales imports

Settings → Imports includes a manager-only cumulative monthly customer-sales XLSX upload. Preview shows the inferred or declared month, totals and changed rows; applying replaces that month atomically and preserves all other months. Repeating the same active source is idempotent. Shorter coverage or removed/changed rows require explicit confirmation. Mixed-month reports are rejected. Original files and superseded source generations remain in the private data directory. Daily uploads use transaction rollback and append/supersede; scheduled verified backups provide disaster recovery without cloning the entire history database per upload.

The derived snapshot refreshes only the replaced month and recomputes activity from its daily aggregates. A transactional source revision tracks inserts, updates and deletes from every connection. Permission changes and WAL checkpoints do not invalidate derived data. Import receipts bind both the pre-import and committed revision; a later correction or concurrent replacement still forces a safe rebuild. Legacy history installs tracking on its next supported import and requires one full rebuild to establish the baseline. Before initial tracking installation or coverage repair, the importer holds the SQLite writer reservation and preserves a private SQLite recovery snapshot including committed WAL, an integrity check and a checksummed receipt under client-history/migration-backups. Missing, failed or unverifiable recovery stops before revision schema writes. A valid revision schema does not create another copy on ordinary previews or uploads. Keep these migration copies with the private data recovery records; they do not replace scheduled full recovery backups. Job results retain the exact fallback reason. It falls back to a full rebuild when historical import generations, catalog membership, prior identity allocations or snapshot compatibility change. Processing and derived activity refreshes run in an isolated, persisted background job; returning to Settings restores progress. The standalone host needs Python 3 (including SQLite and zoneinfo) and util-linux flock. The build packages both Python importer files and the worker. Cloudflare returns an explicit unavailable response for this host-only operation.

## Portfolio geography and route filters

County aliases use explicit Romanian county codes and labels (for example `RO-OT` / `Olt`, `RO-IS` / `Iași`, `RO-B` / `București`, `RO-SB` / `Sibiu`). List, map, report, export and cached portfolio filtering share this normalization. Unknown labels remain exact. CRM text, work-point identities, ownership and geographic fingerprints are retained. The derivative portfolio projection rebuilds when its format version changes.

Routes are comma-separated memberships. Filtering by `1` includes `1`, `1, 11` and `11, 1`, but excludes `11`. Facets expose trimmed unique tokens. Ordering and duplicate tokens do not affect membership; display, editing and import preserve the raw field. Old saved combination filters are cleared to all routes; select an individual route after upgrading. Old cached browse pages are recomputed from the available raw summary instead of retaining the earlier exact-string facets.

## Stock coverage and confirmation

The daily ERP stock file is a complete replacement of current stock, for both agent warehouses and the global depot. Present quantities replace previous values, zero stays zero, absent products are removed, and warehouses without mapped rows become empty. This includes stored warehouses whose agents are no longer active. There is no partial-import option in the daily upload. Source groups outside the application's agent roster may be left unassigned; their depot values still participate in the global depot and repeated values are never summed.

Preview lists additions, removals and quantity changes for every affected warehouse, including those emptied because they are absent from the file, and separately for the depot. Apply requires the exact file hash, stock/agent version, mappings and manager-bound full-replacement confirmation. Older clients submitting partial imports or an old confirmation must refresh. Invalid files, invalid mappings, conflicting depot values and stale/concurrent imports never write a partial replacement.

The stock CAS saves one bounded recovery copy of the prior state, including provenance and observation dates, atomically with the replacement. This is evidence for controlled recovery, not an automatic rollback over subsequent imports. Reusing a consumed preview fails the version check. Legacy partial stock is not retroactively certified as current.

## Revenue reconciliation

Managers can open the national reconciliation from the customer-sales report and export its complete exception list. It is independent of agent, county and search filters. Agents retain only their authorized portfolio/company history; national reconciliation and its export require manager access.

The bridge uses integer cents and exclusive partitions: raw source = consumers + linked legal companies + unresolved identities; linked companies = current active portfolio + inactive-only companies + companies absent from the current CRM. Negative returns and zero values remain in the bridge. Missing amounts are counted separately from known cents, and an unimported month is explicitly marked. Shared points contribute once per company; historical sellers are not attributed to today's portfolio owner. Ambiguous work points are not assigned by this report.

The derived activity format is version 8 and requires the supported activity-snapshot rebuild after upgrading. Existing source history is read-only. Version 7 projections are rejected as stale by new readers until rebuilt; previous readers can rebuild their own derivative format after rollback. Source revision, immutable identity reference, effective period, import coverage and live portfolio revision accompany the reconciliation/export. Current CRM membership is re-read even when immutable source totals are cached.

## API timing and synthetic performance measurements

API responses expose `Server-Timing: app;dur=…` for elapsed handler time,
including response construction. This response-local measurement records no
identifiers or query strings and creates no telemetry store. It excludes proxy,
network transfer and browser rendering; it is not SQL-only time or a measure
of when a screen becomes usable. Authentication errors retain the same timing
shape and existing no-store policy.

On Node, the API also emits one bounded `ComenziPerfV1` log line per observed
five-minute window, on the next completed API response. Only eight fixed GET
routes contribute. The latency histogram counts successful responses except
202. Separate counters cover pending requests, access denials, other client
errors, known SQL and connection timeouts, other server errors and other statuses.
These count HTTP responses, not individual queries. No request values or error
messages are logged by the meter. Treat the first window and the window after
a gap as partial. An idle process can delay a flush and a restart discards its
last unflushed window. Do not treat missing or duplicated windows as evidence
of low latency or zero errors.

Decode the JSON following the prefix as follows. `start` is the UTC window
start in Unix milliseconds. `partial` flags incomplete coverage. `rows` maps
each observed label to its counters. The labels `search`, `lookup`, `browse`,
`map`, `summary` and `portfolio` use the corresponding `/api/partner/<label>`
path. `activations` uses `/api/activations` and `bonuses` uses `/api/vodafone/bonuses`.

The 22 entries in `ok` are disjoint counts. Inclusive upper bounds in ms are
10, 25, 50, 100, 150, 200, 300, 400, 500, 750, 1000, 1500, 2000, 3000, 5000,
7500, 10000, 15000, 20000, 30000 and 60000. Index 21 counts durations above
60000 ms. `pending` counts 202, `denied` counts 401/403 and `client` counts
remaining 4xx responses. Among 5xx responses, `sql` and `connect` recognize
only specific PostgreSQL statement and connection timeout messages.
Unrecognized failures, including SQLite 5xx errors, count as `server`.
`other` counts all remaining responses. A change to the bucket layout
requires a new format version.

See [the LAB harness guide](tools/performance/README.md) for repeatable report,
bootstrap/search and inventory measurements. Artifacts are written only under
ignored `work/performance/`. The report cache keeps bounded compact chunks within
its existing budget; clients still receive independently mutable full results.

Health probes bypass process HTTP proxies. When a service uses EnvironmentFiles,
activation requires an explicit effective MOBIUP_HEALTH_URL or both
MOBIUP_HEALTH_HOST and MOBIUP_HEALTH_PORT; it does not guess values hidden by
systemctl's Environment property. Missing endpoint evidence fails before the
active release changes.

## Error reporting

Set `GLITCHTIP_DSN` in private runtime configuration. Browser builds use `VITE_GLITCHTIP_DSN` (Next.js: `NEXT_PUBLIC_GLITCHTIP_DSN`). Rebuild assets when the destination changes, and preserve the exact source release identifier.

New integrations retain stack locations, SDK version, component and release, while removing request payloads, user data, breadcrumbs and private exception messages. Synthetic acceptance events must carry `glitchtip.synthetic=true` and a unique `validation.run`; verify receipt at the destination. The operational collector excludes these test events from alerts. Validation must not crash the application or modify business data.

Private Node releases keep hidden browser and compiled backend maps under
`.private-source-maps/`, outside `dist/client` and `public`. The private build
records map support in `RELEASE.json`. Before activation, configure the existing
receiver gate with `MOBIUP_SOURCE_MAP_GATE`, `MOBIUP_SOURCE_MAP_PROJECT` and
`MOBIUP_PUBLIC_ORIGIN`; it must validate the exact manifest, upload once and verify
a received source frame. Retain the complete private release for recovery.
Backend maps are retained separately; receiver limitations for duplicate script
basenames must be evaluated before claiming backend symbolication coverage.

The same activation gate validates all four backend worker maps (including `.mjs` support). Framework/RSC maps remain private; duplicate index basenames and upstream transform warnings require separate proven resolution before claiming complete framework-frame coverage.

## Usage analytics

Managers: Echipă → Utilizare aplicație, with the existing national read scope and region/agent filters. Shows per-account logins, app openings, days with measured use, visible time and active estimated time, plus IP/browser audit detail and CSV summary. The filtered summary counts accounts with a login/opening/measured time and sums openings, visible time and estimated active time. Per-account audit details open in a mobile-friendly dialog; a detail-fetch failure does not erase the summary. Tracking always belongs to the authenticated actor, including a manager acting for an agent. Successful password logins and explicit logout are server events; persistent authentication alone is not usage.

The native collector sends a bounded pulse every 30 seconds while visible and flushes on hiding/closing. Active time means visible with an interaction during the last 120 seconds; no typed text, document content, mouse coordinates or screen recordings are collected. Timer gaps over 45 seconds are discarded. Durations are estimates from acknowledged recent foreground intervals; overlapping tabs/devices are unioned per account/day in Europe/Bucharest. Network outages, old app versions, blocked collection and abrupt termination can leave gaps. No historical time is inferred from documents or session expiry.

Node stores analytics separately in MOBIUP_DATA_DIR/usage.sqlite (WAL). Retention is 90 days, pruned on next analytics activity. Include this file and committed WAL in private backup/recovery procedures; use a SQLite online backup, not a live file copy. IP uses only the trusted ingress-sanitized CF-Connecting-IP header; direct origin access must remain restricted. The report retains last 100 detail rows per selected account and period; narrow dates for older details. The disabled/read-only Cloudflare preview does not collect. MOBIUP_USAGE_DISABLED=1 disables storage/reporting; collector failures never block application operations. No new package, permission prompt, PWA identity change or forced reload is needed. Existing PWA update rules apply.

Historical sales identity aliases are explicit owner-maintained records in the private application settings key `sales-agent-aliases-v1`: a JSON array of `{userId, siteCode, warehouseName}`. Use them only after confirming continuity of the account/portfolio. They participate in report scopes and import preview revisions, retain the current account name, and preserve raw imported rows. Exact duplicate aliases are deduplicated, inactive accounts remain excluded, conflicting ownership fails closed, and invalid configuration returns an error. Account renaming alone does not automatically claim a historical location.

New partner registration activates the work location atomically with the agent record. Exact company/location/county/address matches reuse the existing point; ambiguous legacy points require explicit selection by the submitting agent. Retries of the same saved payload are idempotent. Managers receive informational push/inbox notifications, with independent read state per manager; reading a notification never changes the portfolio. Client lists and manager metrics contain completed registrations only; the former approval endpoint returns 410 without changing data. Legacy incomplete payloads remain stored and can be completed by their submitting agent through registration. Preparing the operational email remains separate from sending it.

Partner registration uses shared conservative Romanian address matching. Complete,
unambiguous points are reused; incomplete addresses, nearby numbers, county
conflicts and ambiguous legacy points require an explicit location choice. The
server repeats the decision for direct API submissions. CUI lookup prefilters in
SQLite and verifies normalized values in application code; it adds no startup index.
See [offline CRM location repair](tools/CRM_LOCATION_REPAIR.md) for backup-verified
county overrides and evidence-preserving aliases. Historical payloads remain immutable;
existing history screens do not combine activity across retired aliases.

### Scheduled operator mail imports

Comenzi can accept activation workbooks through the existing import journal
with `MOBIUP_ACTIVATION_MAIL_ENABLED=1`. The two reserved application accounts
`service.activation.mail.vodafone` and `service.activation.mail.digi` each use
a separate secret and an assigned manager identity with an empty portfolio. They can submit, read and confirm only their own operator's
mail jobs. The Node application must use the PostgreSQL business backend for
the worker's verified receipt.

Install the `mobiup-activation-mail@.service` and timer templates with one
instance per operator. Provide separate system accounts
`mobiup-activation-mail-vodafone` and `mobiup-activation-mail-digi`. The timers
run hourly on weekdays from 10:00 through 18:00 in Europe/Bucharest. Provide
DKIM, DNS and Office document decryption dependencies in the root-managed
worker Python path. Keep the instance's `mailbox.env`, credential files and
`config.json` in its private configuration directory. The environment
contains `CHECK_POP_HOST`, `CHECK_POP_PORT` and `POP3_USERNAME`. The JSON
contains `operator`, the loopback `application_url`, `company`, a
timezone-aware ISO `start`, the exact report `subject` without forwarding prefixes, and exact
`senders` and optional `forwarders` address allowlists. Vodafone also needs
a `workbook_company` filename label and a `workbook-password` credential in
an instance drop-in.

The default authority is aligned DKIM covering the message and workbook.
For Digi, a listed sender can submit one workbook on the outer message
(including an inline forward) or inside a single attached message. Multiple
workbooks across these locations are rejected. The exact subject or a
Romanian activation term (activări, activările,
activare) is accepted regardless of accents, case, dates or word order.
Variant subjects mentioning Vodafone are excluded. On a mailbox that prepends
two known local Postfix/Amavis filter hops, set the private Digi option
`trusted_submission_host` to the submitting mail host to also accept local
SMTP authentication. This requires the exact trusted trace prefix, authenticated
account, envelope sender and From address to agree. Do not enable this on
a mailbox that does not insert those headers itself. Other Digi forwarders
still require an exact outer subject, a signed forward and a signed attached
original from a listed sender with a matching report subject or variant.
The import preview compares each authenticated workbook with canonical
operator coverage. A matching
source hash, an older or same-cutoff workbook, or an extension that omits
previous activation identities is held without publishing. Only a pinned
eligible preview can be confirmed. The existing PostgreSQL publication fence
rechecks the source revision before writing. A persistent local operation
keeps the original UUID and exact confirmation across restarts. The engine
retries transient preview failures on its existing action. If retries are
exhausted, the original operation and workbook stay in private state for
reconciliation. A definitive workbook rejection is recorded and the next
mailbox scan can proceed. Temporary mail checks are retried in bounded
batches. An uncertain commit stays held for receipt reconciliation.

## Activation ledger (development)

The separate activation database and offline XLSX importer are documented in
[Activation ledger foundation](tools/ACTIVATIONS.md). They preserve all source
movements, reconcile returns before proposing a TR site, and derive months only
from activation dates. Both agents and managers use Prepay, with Vânzări and
permission-gated Activări subtabs and monthly report selection. Reports show eligibility, without commission amounts. Configure
MOBIUP_ACTIVATIONS_PILOT_MANAGER_ID and MOBIUP_ACTIVATIONS_PILOT_AGENT_ID privately.
Activation navigation and API access default to denied; Prepay sales remain available. Agents receive only their
unambiguously owned current site; managers can use the existing read filters.
No user names or account IDs belong in the public source.

Build the serial-free aggregate with `python3 tools/activation_report.py
--data-dir /private/dev-activations` after an import. Set MOBIUP_ACTIVATIONS_DIR
to that directory for the Node runtime. Reads never modify the source ledger,
and changed import generations make an old aggregate unavailable until rebuilt.
Derived facts also carry a semantic version, separate from the storage schema.
Before activating a runtime that requires a newer version, use the supported
staged activation job for each operator with an empty batch manifest and the
existing rules. It rebuilds stale facts and the matching report atomically,
preserving the previous generation and original sources. Repeated imports or
empty jobs cannot silently certify an older interpretation. Validate the new
generation and its aggregate differences before deployment; runtime reads
reject incompatible derived versions rather than rewriting source data.
The aggregate counts distinct TR activation identities, includes unresolved
attribution only in the national total, and never calculates commissions.
This development module does not deploy or initialize production storage.

Combined order exports contain only positive ordered quantities, split into up to three sheets matching the product groups. Empty groups are omitted. Every sheet has header filters with quantity greater than zero selected. Historical combined downloads are regenerated from the saved order snapshot. Mail subjects distinguish single-category orders from mixed orders; the body lists only the ordered groups and their quantities.

## SIM verification

Prepay → Verificare Sim is an authenticated exact-serial Vodafone lookup for all
active managers and agents, independently of the activation pilot. It searches
all imported periods and sellers across the two legal companies, exposing only
seller/location, company, sale date and document number. Monthly, project and
agent report filters do not constrain this explicit network lookup. Scanner
Enter/Tab and manual submission are supported; changing the input cancels old
results. Requests use POST so serials are not included in URLs or offline caches.

The reader uses effective commercial movements and existing identity indexes,
including unactivated SIMs. Recharge scratch cards are excluded even when the
upstream item type is SIM. Same-day, unmatched, conflicting or multiple remaining
sales are shown as requiring review; central-office movements are not store
sales. Missing/unavailable sources fail explicitly instead of returning a
negative match. Source dates are shown; absence applies to imported history.
Digi reporting, activation eligibility and commission rules are unchanged.
Historical activation serial observations remain lookup keys, including conflicting
or superseded observations. Such associations are explicitly ambiguous unless
the physical ICCID itself confirms the identity. Before enabling this reader on
an existing ledger, run `python3 tools/prepare-sim-verification.py --data-dir
/private/activations`; it adds the indexed lookup under the normal import lock,
checks row counts and checkpoints the index. Future imports create the same
index automatically. An unprepared lookup fails unavailable, never not-found.

For externally regenerable customer history, set
`MOBIUP_BACKUP_CUSTOMER_HISTORY=0`. The archive then omits the customer history
database and its source workbooks and records `reimport_required` in
`BACKUP-POLICY.json`; recovery needs a fresh history import. The default remains
`1` for installations whose history is authoritative. Primary application data,
orders, sales and activation ledgers remain protected.

Configure a root `ExecStartPost` running `deploy/backup.py
--prune-activation-generations` after the backup service succeeds with NAS restore
validation enabled. The privileged retention process collects superseded activation
generations; the backup itself retains its existing unprivileged service identity. Retention shares the
import/backup lock, preserves current and open readers, and requires every old
import and original file to exist in current. Unique/unknown generations are
reported and retained. Temporary audit databases are not permanent backups.

Digi verification appears below Vodafone in the same SIM verification tab. Digi
uses its separate ledger and exact 19-digit identifiers; movement dates are
separate from activation dates. The export has no document numbers, so the UI
labels them unavailable. Inventory channels are evidence, not sales. Returns
require a unique earlier sale with the same company, product and nonempty exact
normalized customer label; uncertain histories remain explicit. The configured
`MOBIUP_ACTIVATIONS_VODAFONE_ONLY_MANAGER_IDS` excludes currently assigned agents
from Digi verification in both the UI and API; manager access remains available.

Existing Digi ledgers require `tools/prepare-sim-verification.py --provider digi
--data-dir <digi-root>` once, under the import lock. It adds only the
`activation_occurrences_movement` index, verifies unchanged business rows and
checks the query plan. New imports create the index automatically.

Prepay activation drilldowns include operator totals, internal product groups, eligibility and SIM0 cohorts. Monthly activation counts use activation dates; SIM0 cohort counts use distribution months and the source observation date. Both retain the existing authorized scope. Missing reported activation months remain marked as uncertain coverage. Large chart axes use compact labels while small values retain precision; tables and tooltips retain full values.

## Vodafone Focus

Prepay → Activări also reports Focus by Vodafone activation date and county.
The certified dealer observations determine the regional figure, including
activations with no commercial document. A finalized SIM slip or commercial
ERP document dated no later than activation can identify one TR. A later
document at a single TR is shown as possible stock until there is attribution
evidence on or before the activation date. It is already included in regional.
Competing documents stay unresolved. Each territory has a monthly history,
matching summary and detail workbooks, and rolls up only its own assigned TRs
under realization. The regional reconciliation shows other TRs separately.

South applies a minimum first recharge of 3 EUR for AG, OT, TR and explicitly
unassigned counties, and 5 EUR for the other South counties. Vodafone-certified
initial credit and phone/SIM packages are eligible. Following the North offer,
North A and North B use Vodafone SIM 5 with certified initial credit and SIM
Zero / Free SIM with a first recharge of at least 3 EUR on their respective
counties. Unassigned counties are included only in South. Agents have access to
their own TR within their configured territory. Managers covering the whole
territory can see its regional totals and historical warehouses. Regional
serial-level details require a global manager without a warehouse filter.
Only managers can export ICCIDs within their authorized scope.

Use the optional private settings key `vodafone-focus-historical-sites:<territory>`
for a comma-separated list of closed warehouse codes in each territory. Focus
uses these codes only when they have no current assignment. A change to this
reporting setting does not require reimport or a ledger rebuild.

## Commercial Focus and partner stands

The Focus workspace reads the current monthly sales import. The private JSON
policy defaults to `vodafone-commercial-focus-rules.json` inside
`MOBIUP_DATA_DIR`. `MOBIUP_COMMERCIAL_FOCUS_RULES` can supply an absolute override.
Each month uses a single versioned offer. Keep a finished period in the file
when opening the next one so historical rates and targets remain reproducible.
Mark an offer with `"simulation": true` when its effective date or historical
applicability is unverified.

```json
{
  "version": 1,
  "periods": [
    {
      "fromMonth": "2026-10",
      "throughMonth": "2026-12",
      "simulation": true,
      "accessories": [{"code": "TEST-ACC", "name": "Example accessory"}],
      "phones": [
        {"code": "TEST-PHONE", "name": "Example phone", "belowTargetCents": 400, "reachedTargetCents": 750}
      ],
      "targets": [{"userId": "example-agent", "units": 10}]
    }
  ]
}
```

Targets use stable account IDs. Seller attribution requires an exact
normalized SiteCode and warehouse-name pair from the active actor or an
explicit `sales-agent-aliases-v1` match. An ambiguous match earns no incentive.
Each configured accessory pays 500 bani per net item. Eligible phones with a
zero rate count toward the target. Reaching the target applies the upper rate
to all eligible net units for the agent in the month. Exact line matches with
the customer sales history exclude generic clients and consumption or stock
adjustment documents where the source identifies them. Other reported lines
retain their original quantities and the coverage note counts unmatched lines.

The partner card reads finalized stand slips for its exact CRM point and
verified merges. It preserves the stand name from each signed-off slip, even
when variants share the same code. The first identified invoice comes from the
exact point's sales history. A slip in the same day as the first identified
invoice is reported as such.

## Staged business import phases

A staged SIM import of the PostgreSQL cutover runs in four phases: the private
copy of the immutable projection, the private calculation in disposable SQLite
copies, the typed delta between the snapshot and the calculated result, and the
PostgreSQL publication of that delta. The complete projection is verified first.
SIM previews share independent read-only inputs within their private stage.
The scheduled Vodafone warmup can prepare one verified, single-use ledger and
report pair. A missing or stale reserve falls back to copying on demand.
Measure reserve preparation separately from import time and include it for
cold starts. Digi sales also pin the Vodafone ledger when no internal Digi
sales exist yet, for historical site aliases. Source revision checks still
cover every dependency.

The PostgreSQL Vodafone worker takes exclusive ownership of the disposable
seed before editing. SQLite transaction triggers retain the original value
of each touched key in the large ledger and incremental report tables.
The worker compares those rows with the final values, keeps full multiset
comparison for unkeyed tables, and completes integrity and relationship
checks before publication. Legacy migrations retain exhaustive comparison.
See [PostgreSQL business imports](docs/POSTGRESQL-BUSINESS-IMPORTS.md).

`node tools/bench-business-import-phases.mjs --rows 18000 --history 6`
measures the four phases separately on an isolated synthetic fixture and prints
one canonical digest of the semantic result. `node
tools/test-business-import-phases.mjs` freezes that digest, so an optimization
cannot change a derived result silently. The private calculation writes its own
phase trace when `MOBIUP_IMPORT_TRACE=1` is set; the trace holds phase names,
durations and process counters only.

## Partner fiscal lookup

The new-partner form starts with a debounced global active-CRM name or partial-CUI
search. Authenticated `GET /api/partner/search?q=...` accepts 3–100 characters,
returns at most 20 companies grouped by canonical CUI with point counts and
`hasMore`, and limits each account to 90 searches per minute per process. Romanian
diacritics and letter case are folded; query characters are literal. On Node
startup, an additive, idempotent schema update installs the derived
`crm_directory_revision` table and three customer-only triggers; no customer
data backfill is required. A process-local, name/CUI-only search index is
loaded on first use and rebuilt after customer writes, not visits or profile
updates. Point selection retains exact/near matching and the transactional
revision guard; CUI is not unique across work locations. CRM failures remain
explicit and retryable.

Partners search recognizes a CUI and the new-partner form checks ANAF automatically.
The authenticated server uses ANAF v9, validates the CUI checksum, limits upstream
requests to one per second and reuses results for up to one hour on the same
Bucharest date. The UI shows the original check time, unknown fiscal flags,
not-found and unavailable states separately. A successful ANAF lookup may
pre-fill an empty legal-name field for a new firm; existing or edited names are
not overwritten, and agents can explicitly adopt the official name. Fiscal
addresses never replace store addresses. Lookup does not write customer data
or block manual entry when ANAF is unavailable.

Recovery importer selection also requires its facts version to match the target
runtime (supported versions 2 and 3), in addition to exact reviewed hashes and
release identity. A release that changes facts semantics requires reviewing and
updating the private tooling set; merely advancing its runtime pin is insufficient.

## PostgreSQL diagnostics in the manager agent

The optional PostgreSQL capability uses four fixed SDK FunctionTools. It reads
an operator-managed schema-2 metadata snapshot; it does not connect to a database
or execute arbitrary SQL, maintenance, or upgrades. The preflight tool reports
the application's configured database engine from `MOBIUP_DATABASE_ENGINE`,
which defaults to SQLite. A PostgreSQL configuration alone cannot establish
a migration target, version or cutover history.

Each instance-specific preflight check retains its configured instance ID.
The tool omits checks for other instances and rejects missing or invalid IDs
on scoped checks. Only named fleet checks can appear without an instance.
Free-form details and reasons stay in the operator snapshot.

Configure an absolute `MOBIUP_MANAGER_AI_POSTGRES_SNAPSHOT` path, a comma-separated
`MOBIUP_MANAGER_AI_POSTGRES_ADMIN_IDS` list of explicitly authorized infrastructure
administrators, and `MOBIUP_MANAGER_AI_POSTGRES_INSTANCES` in private service
configuration. Keep snapshot publication atomic, operator-owned, and read-only
for the application. A global-manager role alone does not grant access. The
selected account must also remain active, retain global scope, and use an
unfiltered conversation. Tools are omitted for every other account or portfolio
selection. The same authorization is rechecked during the SDK run.

Inventory, health, maintenance candidates, and upgrade preflight preserve
capability, permission, partial-coverage and reset-aware rate states. Metadata
older than ten minutes or dated in the future returns no current measurements.
The reader bounds input to one MiB and refuses symlinks/non-regular files. Only
allowlisted metadata crosses into model context; SQL text, connection strings,
private paths and business rows are excluded. Backup receipts do not establish
full restore or application parity. Disabling the private configuration removes
the tools on the next request; no application database migration is involved.

## Bounded AI card parsing

Manager presentations validate literal shape and collection sizes before schema
validation on both the server and browser. Report cards accept only the existing
two-message A2UI envelope, one literal ReportTable, the matching surface ID, at
most ten rows, 64 columns and eight source labels. Invalid or oversized cards use
the existing fallback text; authorized exports and conversation text remain
available. Unknown components, data bindings and extra messages are rejected.

The InformationCard and ReportTable catalogs use the official A2UI 1.0 message
processor and React surface renderer from `@a2ui/web_core` and `@a2ui/react`
0.19.0 and 0.17.2 respectively. Stored and new cards have the same limits and
scope checks. The lockfile resolves one Zod package at 4.6.7. Both catalogs
use Zod 4 directly and validate resolved properties before rendering.
These are literal cards. Verify schema export and dynamic binding separately
before adopting them because upstream introspection still uses Zod 3 internals.

`tools/prepare-a2ui.mjs` runs during installation and before builds. It checks
the three pinned package versions and bounds legacy `zod/v3` collection parsing
before per-item work in both module formats. It verifies early rejection with
synchronous and asynchronous schemas. After a
clean install, run `node tools/test-manager-ai-card-bounds.mjs` and
`npm audit --omit=dev`. The production audit no longer reports
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).
Replacing, removing or bypassing the official renderer requires explicit
owner approval.

## PostgreSQL diagnostic evidence

The optional manager PostgreSQL tools preserve the collector's shared-memory
capacity and observation limits, distinguish managed PostgreSQL backup schedules
from a host-wide capture, and retain restore validation failures and table-estimate
evidence. Missing fields in older snapshots remain unknown. Only configured
instances and metadata fields in their declared subtrees are exposed; SQL and private
backup paths are excluded. These diagnostics do not qualify or execute a migration.
