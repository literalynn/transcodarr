# DECISIONS.md — décisions d'implémentation

Journal des choix pris en autonomie quand le cahier des charges laissait une
ambiguïté ou qu'une contrainte était techniquement risquée (mode de travail,
point 3 du prompt de reprise). Les « arbitrages tranchés » validés par le
client ne sont pas répétés ici, seulement leur mise en œuvre quand elle
méritait une précision.

---

## 2026-07-12 — Injection MDCV/MaxCLL : mécanisme concret (arbitrage 1)

**Problème.** `hevc_metadata` (bsf FFmpeg) ne sait pas insérer de SEI
MDCV/CLL, et `av1_qsv` ne pose pas les metadata OBU depuis la CLI. Quand la
source porte déjà les side data (HDR10 natif), jellyfin-ffmpeg les fait
passer dans le bitstream via l'encodeur. Quand elle ne les porte PAS
(DV P5/P7 typiquement), il n'existe aucun chemin CLI fiable pour synthétiser
le SEI.

**Choix.** Étape post-encode systématique pour toute sortie HDR10 en MKV :
`mkvpropedit --edit track:v1 --set …` pose MasteringMetadata + MaxCLL/MaxFALL
au niveau conteneur Matroska (valeurs : source > RPU L6 via dovi_tool >
défauts sûrs loggés). ffprobe relit ces éléments comme side data du flux :
la validation §5.5.8 les vérifie uniformément pour HEVC et AV1. mkvtoolnix
est embarqué dans l'image. L'injection a lieu AVANT la validation, jamais
après.

**Alternative écartée.** Patcher jellyfin-ffmpeg pour exposer une option
`master_display` sur les encodeurs QSV : hors périmètre et fragile aux mises
à jour. Conséquence assumée : en conteneur MP4 + HDR sans metadata source,
l'injection conteneur n'existe pas → la validation échoue et l'original est
conservé (comportement sûr, documenté dans le README ; MKV est le défaut).

## 2026-07-12 — Repli P5 « hwdownload » implémenté par négociation de format

**Problème.** L'arbitrage 6 décrit le repli comme `hwdownload,format=p010le`.
Or si libplacebo négocie une sortie logicielle (ce qu'il fait quand l'aval
n'accepte pas de frames Vulkan), `hwdownload` échoue (« input must be hw »).

**Choix.** Variante de repli = `libplacebo=…:format=p010le` sans filtre
aval : la négociation FFmpeg produit des frames système p010le (download
interne à libplacebo), que `hevc_qsv`/`av1_qsv` remontent en VRAM — le
résultat est exactement la sémantique « hwdownload » voulue. La chaîne
zéro-copie (`hwmap=derive_device=qsv,format=qsv`, spec §5.3.1) reste la
variante principale, testée au démarrage par capabilities.py ; échec → repli.

## 2026-07-12 — DV profil 8, compat_id 6 traité comme 8.1

`bl_compat_id = 6` (« Blu-ray ») désigne une couche de base HDR10 valide au
sens Dolby. Même traitement que 8.1 : réencodage sans RPU, flags BT.2020/PQ,
MDCV/CLL réinjectés. Tout autre compat_id non listé (0, 3, 5…) reste
`skipped_policy` avec motif explicite — jamais de devinette (règle du §5.3.1).

## 2026-07-12 — Filtre de date : filtre DUR, pas simple priorité

§4/§7.5 disent « ne traiter QUE les fichiers ajoutés après cette date » ;
§5.2 mentionne ces fichiers « en premier » dans l'ordonnancement. Contradiction
tranchée au profit du filtre dur : les fichiers antérieurs passent en
`ignored` (motif visible dans l'UI, réversibles via « Forcer le réencodage »
ou en vidant le filtre). L'ordonnancement §5.2 s'applique au reste.

## 2026-07-12 — Job annulé → fichier remis en `pending`

Le cahier des charges ne fixe pas l'état du fichier après annulation. Choix :
`pending` (neutre) — le fichier resterait requalifié `queued` au scan suivant
si sa situation le justifie toujours ; l'utilisateur qui veut l'exclure
définitivement utilise « Ignorer ». Alternative écartée : `failed`
(consommerait les retries pour une action volontaire).

## 2026-07-12 — Dry-run : fichier marqué `done` en base

En dry-run réussi, `media_files.status = done` (historique/stats complets,
§9.4) mais l'ORIGINAL ne porte pas de tag conteneur. Au passage en réel, le
scan suivant re-queue naturellement ces fichiers (« tag absent », §5.7) :
aucun état spécial nécessaire, et le badge DRY RUN de l'UI lève l'ambiguïté.

## 2026-07-12 — Nouvelle bibliothèque : règles seedées sur l'échelle « Films »

`POST /libraries` crée d'office les 24 règles (HEVC+AV1 × 6 buckets × SDR/HDR)
avec l'échelle Films du §4, pour qu'une bibliothèque soit fonctionnelle dès sa
création (le scanner marquerait `failed` sans règle). L'UI permet d'éditer
chaque valeur immédiatement. Alternative écartée : bibliothèque sans règles
(source d'erreurs silencieuses).

## 2026-07-12 — MP4 : attachments exclus, sous-titres texte en mov_text

MP4 ne transporte ni attachments Matroska ni SRT natif. En conteneur MP4, le
builder ajoute `-map -0:t` et `-c:s mov_text` (+ `+faststart`). Les sous-titres
image (PGS/VobSub) feront échouer le job avec l'erreur FFmpeg visible dans le
log — comportement volontairement explicite plutôt que perte silencieuse.
MKV reste le défaut (§5.3).

## 2026-07-12 — Image docker : python:3.12-slim-bookworm

Debian 12 fournit Python 3.11 or la stack impose 3.12 (§3). Base
`python:3.12-slim-bookworm` (Debian bookworm) + dépôt jellyfin
(jellyfin-ffmpeg7) + composants non-free (intel-media-va-driver-non-free) +
mesa-vulkan-drivers (ANV pour libplacebo/P5) + mkvtoolnix + dovi_tool (binaire
release épinglé). L'app tourne en `PUID:PGID` via `user:` du compose.

## 2026-07-12 — Estimation de gain pour l'ordonnancement §5.2

« Plus gros gain potentiel estimé » implémenté par une colonne calculée au
scan : `estimated_gain_bytes = max(0, (bitrate_source − bitrate_cible) ×
durée)`. Persistée pour trier en SQL sans re-calcul par claim. Fichiers sans
bitrate connu : NULLS LAST.

## 2026-07-12 — `queue_paused`/`paused` : ajouts de colonnes en migration 0003

La pause par bibliothèque (§5.2) nécessitait un état distinct de `enabled`
(qui gouverne aussi le scan) : colonne `libraries.paused`. Le backoff des
retries utilise `media_files.next_attempt_at` (pas de re-tentative avant).

## 2026-07-12 — shadcn/ui : composants locaux sur primitives Radix

Le générateur shadcn n'est pas utilisé (pas de `components.json`) : les
composants (`button`, `card`, `badge`, `tabs`, `dialog`, `switch`, …) sont
écrits dans `web/src/components/ui/` selon les conventions shadcn/ui exactes
(Tailwind + variables CSS + `cn()` + primitives Radix pour tabs/dialog/switch,
`class-variance-authority`). Même code qu'un `shadcn add`, sans la CLI.

## 2026-07-12 — Vérification visuelle du frontend non exécutée en dev

`tsc --noEmit` strict et le build Vite de production sont verts ; la
navigation du navigateur intégré de l'environnement de dev étant bloquée,
la vérification pixel s'appuie sur la procédure de rodage §9.5 (l'UI est
servie par l'app en conteneur).

## 2026-07-12 — Passe de validation sur environnement réel (PostgreSQL 16 local)

**Contexte.** L'environnement de dev n'avait ni base ni GPU : les chemins DB
n'avaient jamais tourné. Un PostgreSQL 16 local a été monté pour valider
l'intégralité : migrations 0001→0003 depuis une base vierge, seed complet
(3 bibliothèques, 72 règles, GPU), boot lifespan, les 41 endpoints REST,
les 2 WebSockets, le frontend servi en statique, l'export/import de config.

**Corrections issues de cette passe :**
1. `alembic check` a détecté deux index présents dans les migrations mais
   absents des modèles ORM (`ix_bitrate_rules_library`, `ix_mf_gain`) →
   déclarés dans `models.py`. C'est exactement le rôle de ce check en CI.
2. Gain estimé (§5.2) : les MKV sans `bit_rate` de flux ni tag `BPS`
   (sortie ffmpeg brute, certains remux) donnaient `estimated_gain_bytes =
   NULL` → fallback `effective_video_bitrate_kbps()` approximé depuis
   taille/durée (× 0,85 pour la part audio/conteneur). Le bitrate affiché
   reste honnête (NULL), seule l'estimation d'ordonnancement l'utilise.
3. Nouveau test d'intégration `test_pipeline_db.py` (skip sans PG/ffmpeg) :
   claim `FOR UPDATE SKIP LOCKED` → encodage (builder monkeypatché en
   libx265, même squelette) → 9 validations → REMPLACEMENT ATOMIQUE réel
   (corbeille, mtime restauré, tag) → rescan sans re-queue (§5.7).
   Avec base : 297/297 tests, zéro skip.

## 2026-07-12 — Fallback SPA pour les liens profonds (bug trouvé en test visuel)

`StaticFiles(html=True)` ne sert `index.html` que pour `/` : naviguer
directement vers `/queue` ou rafraîchir la page renvoyait le 404 JSON de
l'API. Correctif : `SpaStaticFiles` (main.py) — toute route inconnue hors
`/api`/`/ws` (matchées avant le mount) sert `index.html`, le routeur React
prend le relais. Les six écrans ont été vérifiés visuellement contre le
backend réel (navigateur intégré), données live comprises.

## 2026-07-13 — Fix build Docker : conflit Signed-By sur les sources Debian

**Problème (remonté au déploiement réel).** `docker compose up -d --build`
échouait sur la couche apt (exit 100) : `E: Conflicting values set for
option Signed-By regarding source http://deb.debian.org/debian/ bookworm`
puis `E: The list of sources could not be read.` L'image
`python:3.12-slim-bookworm` déclare les dépôts Debian au format deb822
(`/etc/apt/sources.list.d/debian.sources`) AVEC `Signed-By:` explicite ;
ajouter une seconde source one-line (`non-free.list`) sur le MÊME dépôt
sans `Signed-By` est un conflit fatal pour apt.

**Correctif (reproduit et validé en local, build amd64 complet).** Activer
non-free/non-free-firmware en éditant `Components:` du fichier deb822
existant (sed), avec repli sur l'ancienne méthode one-line si le fichier
deb822 n'existe pas (image sans deb822). Au passage, les runtimes QSV
(`libvpl2`, `libmfx-gen1.2`, `libmfx1`, `intel-opencl-icd`) sont installés
en mode tolérant : tous existent en bookworm, mais jellyfin-ffmpeg embarque
ses propres bibliothèques oneVPL — une évolution de Debian ne doit pas
casser le build.

**Second correctif révélé par le build complet.** L'archive de release de
dovi_tool contient un unique membre nommé `./dovi_tool` (préfixe `./`) :
`tar -x … dovi_tool` échouait (« Not found in archive », exit 2) →
extraction sans nom de membre + `test -x` de contrôle. Les tests e2e
cherchent désormais ffmpeg dans le PATH PUIS dans /usr/lib/jellyfin-ffmpeg :
`docker compose exec app pytest` exécute la e2e complète dans le conteneur
(296 verts + 2 skips DB en local, 298 attendus sur le serveur).

**Validation.** Image buildée en linux/amd64 : jellyfin-ffmpeg 7.1.4 avec
hevc_qsv/av1_qsv/hevc_vaapi/av1_vaapi compilés, libplacebo AVEC
apply_dolbyvision (prérequis DV P5), dovi_tool 2.1.2, mkvpropedit 74,
frontend servi, suite pytest verte dans le conteneur.

## 2026-07-13 — .dockerignore : le node_modules de l'hôte cassait le build web

**Problème (déploiement réel, 2e itération).** `RUN npm run build` échouait
avec `sh: 1: tsc: Permission denied` : sans `.dockerignore`, `COPY web/ ./`
embarquait le `web/node_modules` présent sur l'hôte (copié entre machines →
bits d'exécution/symlinks perdus) et ÉCRASAIT le node_modules propre installé
par `npm ci` dans le stage webbuild.

**Correctif.** `.dockerignore` à la racine : `web/node_modules`, `web/dist`,
`data/`, `.venv`, caches Python, `.env`, `.git`. Effet vérifié : contexte de
build réduit à ~5 Kio, stage webbuild rebuildé de zéro → `tsc --noEmit` +
`vite build` verts, image complète OK.

## 2026-07-14 — Observabilité des jobs + relance des jobs figés/dry-run

Retours d'exploitation réelle : impossible de savoir où en est un job
(« freeze à 0 % pendant tout l'encodage », validation muette pendant de
longues minutes — le décodage d'intégrité CPU d'un gros fichier dure
aussi longtemps que l'encodage), et pas de moyen de relancer les jobs
figés par un arrêt brutal ni de re-traiter les fichiers finis en dry-run.

- Logs docker détaillés : démarrage de job (fichier, codec→codec, action,
  worker, dry-run), progression d'encodage toutes les 30 s (%, fps, x,
  ETA), chaque contrôle de validation annoncé (« validation 5/9 intégrité »),
  progression du décodage d'intégrité en %, issue finale (succès/gain/
  corbeille) ;
- Phase visible dans l'UI : champ `phase` sur les jobs actifs (encodage /
  injection HDR / validation x/9 / remplacement), événement WS `phase`,
  affiché sur les cartes du Dashboard — la barre avance aussi pendant la
  validation (progression du décodage) ;
- `POST /queue/recover` : remet en queue les jobs figés en running/
  validating/replacing qui ne tournent pas réellement dans le process
  (bouton « Relancer les jobs bloqués », onglet Queue) ;
- `POST /files/requeue-dry-run[?library_id=]` : re-queue les fichiers done
  dont le dernier job réussi était un dry-run (bouton « Re-queuer les
  dry-run ») — sans attendre le prochain scan.

Note environnement : le repo vit désormais sous iCloud Drive (« Mobile
Documents » contient un espace) → les faux binaires des tests utilisent
un wrapper /bin/sh au lieu d'un shebang python (les shebangs ne supportent
pas les espaces). Historique git réinitialisé après un déplacement de
dossier sans fichiers cachés ; remote : github.com/literalynn/transcodarr.

## 2026-07-14 — Abandon anticipé, monitoring ressources, mobile, i18n FR/EN

- **Abandon anticipé « gain insuffisant »** (façon Tdarr) : dès 15 %
  d'encodage, si la taille projetée (`total_size` de `-progress` ÷ avancement)
  dépasse le seuil de gain de la bibliothèque (+5 % de marge anti-bruit VBR),
  l'encodage est interrompu → job/fichier `skipped_no_gain`, tmp supprimé,
  original intact. Évite de finir un 4K DV de 2 h pour rien. Réglage
  `early_abort_no_gain` (défaut : activé), désactivable dans l'UI.
- **Monitoring ressources** : `GET /stats/resources` sépare l'app (cgroup v2
  du conteneur : cpu.stat/memory.current) du reste du système (/proc/stat,
  /proc/meminfo qui exposent l'HÔTE) ; GPU best-effort via intel_gpu_top -J
  (paquet ajouté à l'image + CAP_PERFMON dans le compose), repli fréquences
  sysfs, null si indisponible. Carte Dashboard avec barres empilées
  app/système, rafraîchie toutes les 5 s.
- **Mobile** : sidebar → drawer avec hamburger sous md, grilles en 1 colonne,
  tables à défilement horizontal, recherche pleine largeur. Vérifié au
  viewport 375×812.
- **i18n** : français = clé, dictionnaire EN (`web/src/lib/i18n.tsx`),
  bascule FR/EN persistée (localStorage) dans le pied de la sidebar. Les
  phases envoyées par le backend (français) sont traduites côté client par
  table de préfixes. App renommée « Transcodarr » (UI + titre d'onglet).

## 2026-07-14 — Préparation au partage public (v0.9.0)

- **GPU du dashboard réécrit** : intel_gpu_top exige des capacités root
  effectives (un process non-root ne les hérite pas, même avec cap_add) →
  lecture des compteurs DRM `/proc/<pid>/fdinfo` (drm-engine-*) des
  processus du conteneur. Mesure fiable, sans privilège, de l'usage GPU
  de l'app (moteur le plus occupé, video pour QSV). RAM affichée en
  barre simple utilisé/total (le split app/système restait confus).
- **Version affichée** : fichier VERSION (repo) + BUILD_DATE (posé au
  build de l'image), exposés par /health, affichés dans la sidebar à la
  place de l'identifiant de tag interne (jftranscoder-v1 reste le tag
  anti-boucle : NE PAS le changer, tout re-queuerait).
- **Stats par bucket réel** : gain-by-bucket regroupe par bucket de
  hauteur (1920x804 → 1080p) au lieu de la résolution brute — fini les
  groupes d'un seul fichier par crop cinémascope.
- **Anglais par défaut**, sélecteur de langue dans les réglages (le
  bouton de la sidebar disparaît). Chaînes personnelles neutralisées.
  Grille des bitrates scrollable sur mobile. Favicon SVG. README réécrit
  en anglais générique pour publication GitHub.

## 2026-09-14 — Fiabilisation (0.10.0) : analyse des échecs de production, pré-vol, replis, UI unifiée

**Constat (données réelles de l'instance, 106 319 jobs).** Taux d'échec
affiché 45,8 %, mais seulement **436 fichiers** derrière les 48 698 échecs :

1. **Boucle de re-tentatives infinie** (cause majeure du taux). Sur échec,
   `applied_rule_hash` n'était jamais écrit ; le scan voyait « règle
   changée » (None ≠ hash), remettait `retry_count` à 0 et relançait.
   Jusqu'à 174 tentatives pour le même épisode (3 par jour depuis juillet),
   ~825 h de calcul perdues sur l'échantillon importé.
2. **Codes de sortie 218/234** : AVERROR tronquées sur 8 bits (256−38 =
   ENOSYS, 256−22 = EINVAL). Logs : `Subtitle codec 94213 is not supported`
   (mov_text des MP4 copié en MKV) et `Only audio, video, and subtitles are
   supported for Matroska` (piste data tmcd). Reproduits à l'identique en
   local, ainsi qu'un cas latent : audio `pcm_bluray`/`pcm_dvd` (m2ts/VOB).
3. **Contrôle d'intégrité faux positif** : il décodait TOUTES les pistes,
   donc l'audio copié bit à bit dont les trames abîmées préexistaient dans
   la source (`[ac3] expacc out-of-range`, `[mp3float] Header missing`) ou
   le bruit du muxer null (`non monotonically increasing dts`).
4. **Contrôle de durée faux positif** : durées CONTENEUR comparées. Une
   durée Matroska allongée par un sous-titre (événement ASS prolongé) ou
   estimée depuis le débit audio (AVI DivX) échouait alors que les pistes
   étaient identiques (Δ jusqu'à 3 606 s sur des épisodes de 24 min).
5. **« 5_integrity : erreurs : » sans message** (20 fichiers, 217 jobs) :
   code ≠ 0 sans stderr, cause non confirmable sans accès au serveur —
   profil d'un décodeur qui s'arrête sur signal. Diagnostic désormais
   enregistré (code, signal) plutôt que deviné.
6. **Encodages sans gain prévisibles** : sur ~700 jobs échantillonnés,
   293/297 « gain insuffisant » avaient un bitrate vidéo source < cible,
   contre 2/392 succès (tous deux à 0,98×cible).

**Décisions.**
- **Échec définitif = définitif** : le hash de la règle est mémorisé sur
  échec ; le scan ne relance un `failed` que si le fichier (taille/mtime)
  ou la règle change, ou pour les échecs levés par le scan lui-même
  (sonde, règle absente). Les échecs transitoires restent `queued` avec
  backoff et ne deviennent `failed` qu'une fois épuisés.
- **Plan de pistes** (`core/stream_plan.py`) décidé avant l'encodage et
  traduit en mapping EXPLICITE (vidéo d'abord, `-c:N` par piste de sortie) :
  mov_text & co → SubRip, PCM Blu-ray/DVD → FLAC (sans perte), data et
  pièces jointes sans type MIME exclues, motif enregistré par piste.
  L'attendu du contrôle 6 vient du plan. Plus de `-map 0 -c copy` aveugle.
- **Classification des échecs** (`core/failures.py`) : catégorie stable
  (TEXT, pas d'ENUM PG) + lignes d'erreur filtrées (bruit libva retiré).
  Historique reclassé en tâche de fond au démarrage, numéros de tentative
  reconstitués par la migration 0004.
- **Stratégies de repli cumulatives** (`core/strategy.py`) : standard →
  tolérant (`+genpts+discardcorrupt`, `-err_detect ignore_err`,
  `-max_error_rate 1`) → pistes strictes (liste blanche) → autre API GPU
  (QSV ↔ VAAPI, testée au démarrage). La catégorie choisit le repli ;
  une stratégie déjà tentée ou de niveau inférieur n'est jamais rejouée ;
  garde-fou de 6 tentatives par série. Toutes restent soumises aux mêmes
  validations bloquantes.
- **Pré-vol** (`core/preflight.py`) : source lisible et stable (modifiée
  depuis < 120 s = copie en cours, retentée), sonde, gain atteignable,
  test de décodage vidéo de 3 × 3 s (erreurs → départ direct en tolérant ;
  artefacts normaux après seek sur GOP ouvert filtrés). La prédiction de
  gain est optimiste (sortie à 80 % de la cible, 10e centile mesuré) et
  fondée sur le RAPPORT des bitrates : une durée conteneur fausse ne peut
  pas faire écarter un fichier. Bitrate seulement estimable : pas d'avis
  au scan, durée réelle mesurée au pré-vol. « Forcer » contourne.
- **Validation** : intégrité = vidéo seule (seule piste réencodée) avec
  seconde passe mono-thread si le décodeur s'arrête sans message, délai
  proportionnel à la durée ; durée = second avis sur les horodatages réels
  des paquets (vidéo + 1re piste audio) quand les durées conteneur
  divergent, lecture de fin de fichier (quelques ms), parcours complet
  seulement si nécessaire.
- **UI** : Dashboard et Statistiques fusionnés (période 24 h / 7 j / 30 j /
  tout, taux de réussite, réussite au 1er essai, causes d'échec avec
  relance par cause) ; Historique intégré à la Queue (onglets En attente /
  En cours / Historique filtrable / Échecs par fichier avec sélection et
  relance) ; fenêtre de diagnostic commune (cause en clair, remède,
  décision automatique, lignes d'erreur, pré-vol, plan de pistes,
  validation, chronologie des tentatives). `/history` et `/stats` redirigés.
  Palette des graphiques validée (daltonisme/contraste) dans les deux thèmes.

**Vérifications.** 383 tests verts contre PostgreSQL 16 (dont 4 scénarios
de bout en bout rejouant les échecs de production : MP4 mov_text+data réussi
au 1er essai, repli qui récupère, échec définitif non relancé par le scan,
écartement sans encodage), mypy strict, ruff, build Vite. UI vérifiée sur un
import local de ~60 000 jobs réels (bureau et mobile, FR/EN). Non vérifiable
hors du serveur : comportement exact de jellyfin-ffmpeg 7.1 + QSV sur les
fichiers réels (les correctifs de mux ont été reproduits avec FFmpeg 9 et
libx265 ; les messages des muxers concernés sont identiques).

## 2026-09-14 — Sous-titres : réencoder sans perte, ne jamais toucher aux ASS

**Règle (demande explicite de l'utilisateur).** Un réencodage ASS casse très
souvent la mise en page des fansubs : **les pistes ASS/SSA ne sont jamais
réencodées ni exclues**, quelle que soit la stratégie. Seuls les formats dont
le réencodage ne perd rien sont reconstruits en repli : SubRip et texte brut
→ SubRip (paquets et horodatages refaits). WebVTT (réglages de position) et
sous-titres image restent copiés. Restent convertis les seuls formats qu'il
FAUT convertir pour conserver la piste en Matroska (mov_text, CEA-608,
microDVD…, télétexte en tentative).

**Mise en œuvre.** Nouvelle stratégie `reencode_subs` entre `tolerant` et
`safe_streams` ; une erreur de sous-titres passe par elle AVANT toute
exclusion, et `safe_streams` n'exclut que l'impossible (codec inconnu non
écrivable, jamais un ASS). Un repli n'est tenté que s'il change réellement
la commande pour ce fichier (empreinte du plan de pistes + options
d'entrée) : un fichier dont les sous-titres sont en ASS n'enchaîne plus
d'encodages identiques voués au même échec.

## 2026-09-14 — Tests en production : cinq corrections issues des fichiers réels

Banc d'essai non destructif (sortie hors médias, sans écriture en base) puis
passage réel par la file, sur un fichier de chaque catégorie d'échec.

1. **Sous-titres ASS déplacés par `-analyzeduration/-probesize 200M`** (ajouté
   le 16/07). Sur un MKV, le muxer reçoit alors un paquet de sous-titres
   tardif en premier et « corrige » tous les suivants (`Non-monotonic DTS …
   changing to`) : 5 057 événements empilés à 23:00 sur un épisode d'anime.
   Reproduit et isolé (même 20M suffit ; valeurs par défaut : 0 correction).
   En Matroska/MP4 le codec vient de l'en-tête : sonde agrandie réservée aux
   TS/VOB/AVI. Audit des logs : 28 fichiers remplacés depuis juillet portent
   des corrections (13 épisodes d'une même saison gravement, 5 films 10-40 s, le reste
   ≤ 3 s) ; les 2 originaux encore en corbeille ont été restaurés (encodage
   fautif conservé à côté) et réencodés.
2. **Nouveau contrôle bloquant 6b « minutage des pistes copiées »** : relevé
   des `Non-monotonic DTS` du log d'encodage ; décalage > 250 ms d'une piste
   copiée = échec, original conservé. Il a immédiatement refusé un remux dont
   les blocs PGS sont désordonnés dans la source (669 paquets, 38,9 s) — que
   la 0.9 avait remplacé la veille.
3. **Assemblage mkvmerge** (stratégie `mkvmerge_mux`, repli de 6b et des
   erreurs de mux) : FFmpeg n'encode que la vidéo et les conversions, mkvmerge
   recopie audio/sous-titres/polices/chapitres de la source. Mesuré : timing
   identique à la microseconde près, y compris sur la source désordonnée où
   FFmpeg déplaçait 1 338 paquets. Repli seulement : le chemin FFmpeg reste
   le défaut (exact sur les sources ordonnées, déjà validé).
4. **Intégrité « vidéo seule » encore polluée** : même avec `-map 0:v:0`,
   l'ouverture du fichier décode quelques trames de toutes les pistes ;
   « [mp3float] Header missing » d'une piste copiée faisait échouer ~170
   fichiers. Filtrage par composant FFmpeg (audio, sous-titres, muxer null).
5. **Durée réelle des AVI** : après un seek, le demuxer AVI recalcule les
   horodatages depuis l'index de l'en-tête (1 485 s au lieu de 1 471,5 s en
   lecture séquentielle) → parcours séquentiel pour les conteneurs aux
   horodatages approximatifs. Aussi : « first frame is no keyframe » (VC-1
   après seek) classé normal ; la config de logs d'Alembic coupait tous les
   logs applicatifs après la migration (`disable_existing_loggers`).

6. **Garde anti-upgrade : référence = date relevée au démarrage du job**, plus
   la date du dernier scan. Constat : un service externe au transcodeur
   retouche chaque fichier remplacé ~1 min après (mtime et ctime ; la
   restauration de date par Transcodarr est vérifiée correcte sur le NFS hors
   bibliothèque) ; tout fichier retouché entre scan et job était annulé à tort
   (« source modifiée pendant l'encodage »), encodage perdu.

Résultats réels : les 7 catégories d'échec sélectionnées passent (gains 11 à
74 %) ou sont écartées à juste titre avant encodage (gain prédit −24 %,
mesuré −25 %) ; 0 échec sur 8 fichiers relancés par la file.

## 2026-09-15 — Revue du code 0.10.0 et dashboard : périodes partout, donut des codecs

**Période des statistiques.** Le sélecteur 24 h / 7 j / 30 j / Tout filtre
désormais toutes les statistiques d'activité : tentatives, causes d'échec,
espace récupéré, débit d'encodage et gain par bucket (KPI compris). Les
cartes d'état (codecs, progression, fichiers restants, ressources) décrivent
la bibliothèque actuelle ; le titre des cartes filtrées rappelle la période.
- Périodes **alignées** : 24 créneaux horaires pour 24 h (heure en cours
  comprise), sinon N jours calendaires UTC. Mêmes bornes pour toutes les
  cartes : les totaux concordent d'une carte à l'autre.
- Courbes renvoyées **avec tous les créneaux**, vides compris (axe du temps
  régulier) ; granularité heure (24 h ou historique ≤ 2 jours), jour, semaine
  au-delà de 3 mois. Créneaux calculés en UTC côté SQL
  (`date_trunc(timezone('UTC', …))`) quel que soit le fuseau de la session.
- Endpoints `savings-over-time` et `throughput` : enveloppe `{unit, points,
  totaux}` au lieu d'une liste ; `reliability.per_day` → `timeline`.

**Répartition des codecs : donut** (retour utilisateur : plus lisible que les
barres). Couleur attachée au codec, jamais au rang : HEVC, AV1, H.264 dans
l'ordre des séries validé (bleu, orange, aqua — paires distinguables en
daltonisme, thèmes clair et sombre) ; le reste regroupé en « Autres » gris,
détaillé dans la légende. Légende avec pourcentages et effectifs à côté du
cercle (l'aqua clair est sous 3:1 : l'étiquette directe est obligatoire).

**Corrections issues de la revue :**
- ETA de la file multipliée par le nombre de workers (durée moyenne × fichiers
  en file, sans tenir compte du parallélisme) ; moyenne désormais sur les 50
  derniers encodages, indépendante des périodes d'inactivité.
- Contrôle 6b : un job repris après crash réutilise son log ; seules les
  lignes de la tentative en cours sont lues (décalage mémorisé au pré-vol),
  sinon les corrections d'un essai interrompu faisaient échouer le suivant.
- Intermédiaire mkvmerge supprimé aussi en cas d'erreur inattendue.
- Scan : un fichier « sans gain » réévalué après changement de règle mémorise
  la nouvelle règle (plus de réévaluation à chaque scan) ; un fichier en file
  au milieu d'une série de replis garde sa dernière erreur affichée.
- Cache HTTP de l'interface : `index.html` partait sans en-tête de cache et
  le navigateur réaffichait l'ancienne interface après une mise à jour
  (constaté au déploiement). `index.html` est désormais toujours revalidé,
  les assets Vite hachés sont immuables, et un asset absent renvoie un vrai
  404 au lieu d'index.html.

## 2026-09-15 — « Sans gain » : faux positifs de l'abandon anticipé, réévaluation (0.10.1)

**Constat en base.** 33 900 fichiers « sans gain » : 23 639 décidés par
l'abandon anticipé à 15 % (17,3 To de sources), 10 259 mesurés après un
encodage complet (sortie plus lourde que la source dans 98 % des cas), 2
prédits par le pré-vol. Le seuil de gain (5 %) et les règles n'ont pas
changé depuis juillet : la décision n'a jamais été réévaluée.

**Banc non destructif sur des fichiers abandonnés** (encodage complet hors
médias, sans base) : cinq épisodes d'anime à −44 %, −58 %, −48 %, −30 % et
−15 % → faux positifs ; un sixième : sortie 7 % plus lourde → abandon justifié. Aujourd'hui la projection à 15 % tombe à ±3 % de la
taille finale, y compris en rejouant la commande exacte de septembre (avec
`-probesize 200M`) ; mêmes versions de FFmpeg, pilote Intel et noyau. Cause
historique non reproduite : une décision sur une seule mesure est jugée trop
fragile pour condamner un fichier.

**Abandon anticipé confirmé** (`core/early_abort.py`) : alerte à 15 % si la
projection simple dépasse le seuil ; abandon seulement si, au moins 10 points
plus loin, la projection simple ET la projection par la pente entre les deux
mesures dépassent encore le seuil. La pente neutralise tout surplus fixe écrit
au début (en-tête, polices, paquets en avance) ; une pointe passagère est
oubliée. Coût : 10 points d'encodage de plus sur un vrai « sans gain », rares
depuis que le pré-vol écarte les bitrates déjà sous la cible. Les chiffres de
la décision sont conservés dans `jobs.diagnostics.early_abort` et le message.

**Réévaluation des « sans gain » estimés** (`POST /files/requeue-no-gain`,
bouton de la page Queue avec aperçu chiffré) :
- gain MESURÉ après encodage complet, ou abandon confirmé (0.10.1+) : conservé
  (même règle, même résultat) ;
- abandon sur une mesure (0.9) ou prédiction : la prédiction actuelle, celle
  du scan, est rejouée depuis la base. Gain prévu insuffisant → confirmé sans
  encoder (règle mémorisée) ; sinon → remis en file, nouvelle série complète.
Rien n'est remis en file sans passer à nouveau le pré-vol et les validations.

## 2026-09-15 — Retours des 16 premières heures de 0.10 (0.10.2)

345 réussites, 15 tentatives en échec sur 10 fichiers ; 6 récupérés par les
replis (mkvmerge sur 3 films aux sous-titres PGS désordonnés, tolérant sur 2
coupures NFS…), 4 en échec définitif. Corrections :

- **Contrôle 6b et vidéo réencodée** : deux films (un WEB-DL, un remux)
  échouaient définitivement pour 27 et 10 DTS réalignés sur
  la VIDÉO. Vérifié dans les sources : trous d'images de 6 s (582→588 s,
  2280→2286 s) et de 0,6 à 2 s ; l'encodeur sort quelques DTS en recul à
  chaque trou, les images gardent leur instant d'affichage. Tolérées sur la
  vidéo réencodée jusqu'à 0,5 % des images (50 minimum) ; audio et
  sous-titres copiés restent au seuil strict de 250 ms.
- **« Stale file handle »** (fichier remplacé côté NAS pendant la lecture,
  deux épisodes au même instant) : classé « source en cours d'écriture »,
  nouvel essai après délai, au lieu de « cause inconnue » + repli tolérant.
- **Fichiers vides** : 15 épisodes de 0 octet (déjà vides à leur découverte en
  juillet, jamais traités) affichaient « EBML header parsing failed » ; le
  scan indique désormais « fichier vide (0 octet) : à re-télécharger » sans
  lancer ffprobe.

Échec définitif légitime conservé : un MKV multi-segments corrompu (épisode
spécial) dont l'audio saute de 269 s — mkvmerge n'y voit que 3 pistes sur 9.

## 2026-10-12 — Passage en dépôt public

- **Seed générique** : bibliothèques d'exemple « Movies », « TV Shows »,
  « Anime » sous `MEDIA_ROOT` (au lieu de chemins `/srv/storage` en dur),
  GPU nommé « Intel GPU ». Matrices de bitrate inchangées. Le seed des
  bibliothèques ne s'exécute plus qu'au premier démarrage (`app_settings`
  vide) : supprimer toutes ses bibliothèques ne les fait plus revenir.
  Sans effet sur une instance existante.
- **Scripts et `.env.example` en anglais** ; `make_sample_set.sh` prend par
  défaut tous les dossiers de premier niveau de `MEDIA_ROOT` (cachés et
  sandbox exclus), `--lib` pour restreindre. `restore.sh` attend « yes ».
- **Export CSV** de l'historique : colonnes en anglais.
- Titres de la médiathèque retirés des notes et des tests. Licence GPL-3.0,
  SPEC.md (prompt d'origine) retiré.

## 2026-10-26 — Bibliothèques musique (0.11.0)

- **Type de bibliothèque** (`media_type` : vidéo ou musique), choisi à la
  création et figé ensuite : fichiers, règles et statistiques en dépendent.
- **Une cible par bibliothèque musique** : codec (Opus, AAC, MP3), conteneur
  (`.opus`/`.ogg`, `.m4a`, `.mp3`) et débit (32 à 510/512/320 kbps). Le hash
  anti-boucle couvre les trois : changer la cible remet en file les fichiers
  déjà réencodés (rappelé sous le formulaire).
- **Workers CPU dédiés** (`audio_workers`, 0 à 4, 2 par défaut, à chaud) :
  libopus/aac/libmp3lame n'ont pas d'équivalent GPU utile et une piste
  s'encode en quelques secondes. Ils ne comptent pas dans
  `max_concurrent_jobs`.
- **Pochette en Ogg** : le muxer Ogg de FFmpeg 7.1 refuse le flux image ; elle
  passe en commentaire METADATA_BLOCK_PICTURE, via un fichier ffmetadata (une
  ligne de commande est limitée à 128 Kio). Seule la première image est gardée.
- **Marqueur en M4A** : FFmpeg n'y écrit que les atomes iTunes standards, et
  `use_metadata_tags` les remplacerait tous par des clés mdta que la plupart
  des lecteurs ignorent. Le marqueur prend donc la place de l'outil
  d'encodage (©too). Prix assumé : les tags non standards (MusicBrainz…) sont
  perdus en M4A, ce que l'UI signale.
- **Écartés plutôt que mutilés** : plusieurs pistes audio, ou une vraie piste
  vidéo (une pochette n'en est pas une). Débit source déjà sous la cible :
  gain prévu insuffisant, aucun encodage.
- **7 contrôles** (pas de HDR ni de DV) ; un seul repli : le décodage tolérant.
- **Collision d'extension** : si `piste.opus` existe déjà à côté de
  `piste.flac`, le remplacement est refusé et l'original reste intact. La
  garde vaut aussi pour la vidéo (`film.avi` → `film.mkv`).
- **Dashboard** : filtre Tout / Vidéo / Musique sur toutes les statistiques ;
  « tout » additionne temps GPU et CPU (« h d'encodage »).

## 2026-11-04 — Première semaine de musique en production (0.11.1)

- **Opus multicanal** : au-delà de 2 canaux, libopus n'accepte que la
  disposition Vorbis (3.0, quad, 5.0, 5.1, 6.1, 7.1) et FFmpeg ne convertit pas
  seul. Un FLAC 5 canaux, lu en 5.0(side), échouait en EINVAL (11 fichiers).
  La source passe par `aformat` vers la disposition Vorbis du même nombre de
  canaux : aucun canal perdu, plutôt qu'un mixage stéréo.
- **Pochette abîmée ≠ audio corrompu** : FFmpeg décode la pochette pour
  analyser le fichier, même avec `-map 0:a:0`. Le contrôle d'intégrité musical
  gardait tous les messages ; il écarte désormais ceux des décodeurs d'image
  (mjpeg, png…), et seulement eux (15 faux positifs).
- **Sortie vide = source illisible** : FFmpeg 7.1 ne lit aucune trame de
  certains FLAC pourtant valides (6 canaux, 176,4 kHz, blocs de 16384) et
  sort en code 0 (« nothing was encoded »). Classé source illisible, sans
  repli : aucune stratégie ne change le démultiplexeur. Contournement manuel :
  réencoder ces FLAC avec `flac` en blocs de 4096, sans perte.
- **Fiche périmée au chemin final** : le remplacement refuse d'écraser un
  fichier, donc une fiche qui occupe déjà le chemin final (un `.opus` remplacé
  par un nouveau FLAC de Lidarr avant le scan) décrit un fichier disparu. Elle
  est supprimée à la finalisation, avec l'historique de ce fichier disparu.
  Avant, la contrainte d'unicité annulait le job alors que le fichier était
  déjà remplacé (95 jobs les 30 et 31/10).
- **Libellé** : « erreur de l'encodeur » (GPU en vidéo, CPU en musique) au
  lieu de « encodeur matériel ».
- **Codecs de la bibliothèque** : Opus, FLAC et MP3 ont leur couleur (séries 4
  à 6 de la palette validée), stable quel que soit le filtre.

## 2026-11-20 — Démarrage bloqué 50 min après un reboot (0.11.2)

- **Purge des temporaires ciblée** : au démarrage, la purge des temporaires
  orphelins parcourait toutes les bibliothèques (`os.walk`) avant d'ouvrir le
  port HTTP. Après un reboot du serveur, cache NFS froid, ce parcours a duré
  ~50 min (healthcheck en échec 188 fois). Seuls les jobs interrompus
  (running/validating/replacing) ont pu laisser des temporaires : la purge ne
  visite plus que les `.transcoder_tmp` des dossiers de leurs sources (+
  `tmp_dir`), et tourne avant la remise en file qui efface cet état.
- **`.transcoder_tmp` retiré en fin de job** quand il est vide, sauf si un
  autre job actif travaille dans le même dossier (pistes d'un album en
  parallèle). Ils s'accumulaient : 3 145 dossiers vides dans Musique.

## 2026-12-26 — Appli figée pendant les scans (0.11.3)

- **Disque hors de la boucle asyncio** : le scan parcourait les bibliothèques
  et lisait la date de chaque fichier sur le fil principal. Un NFS lent rendait
  l'interface inutilisable (10 à 20 s par requête) ; une coupure réseau a figé
  l'API et les workers du 22 au 25/12. Ces accès passent par un thread.
- **Fiches lues par lots, sans `probe`** : 390 000 fiches chargées d'un bloc
  figeaient aussi la boucle. Mesuré sur 61 000 fiches : blocage de 3,3 s ramené
  à 0,06 s, lecture 5 fois plus rapide.
- **Fiches lues APRÈS le parcours** : un job peut désormais finir pendant le
  parcours et renommer sa fiche (.flac → .opus). Lue avant, elle provoquait un
  doublon (contrainte d'unicité) qui annulait le scan.
- **Absent du parcours ≠ disparu** : `os.walk` ignore les erreurs de lecture,
  donc une coupure en plein parcours effaçait les fiches et l'historique de
  fichiers bien présents. Une fiche n'est supprimée que si le disque confirme
  l'absence du fichier.

## 2026-12-26 — Tableau de bord trop bavard (0.11.4)

- **Un rechargement par délai, pas par événement** : chaque job fini envoie
  deux événements, et chacun rechargeait les 10 statistiques. Une série de
  morceaux courts a donné 913 requêtes en une minute, occupé les 20 connexions
  à la base et renvoyé des erreurs 500. Désormais au plus une fois par seconde
  pour la file et les listes, toutes les 30 s pour les statistiques. Même rafale
  de 30 jobs rejouée en local : 192 requêtes de statistiques avant, 15 après.
- **Gain par résolution groupé en SQL** : 420 000 jobs étaient lus un par un sur
  la boucle asyncio (9,9 s, API bloquée). Postgres rend 362 groupes en 0,3 s,
  avec les mêmes moyennes.
- **Fiabilité** : retrait d'un comptage distinct jamais utilisé (1,3 s → 0,2 s
  pour cette requête).

## 2026-12-30 — Serveurs allégés (0.12.0)

- **Un seul passage disque par scan** : le parcours lit taille et date de chaque
  fichier en même temps que son nom (gratuit sur NFS, mesuré), au lieu d'une
  seconde requête par fichier. Environ 490 000 requêtes de moins par nuit ; la
  seconde passe de Musique durait 81 min. Sauter les dossiers dont la date n'a
  pas changé a été écarté : sur mergerfs, la date affichée vient d'un seul des
  disques, un ajout peut passer inaperçu.
- **Données jamais relues supprimées** : sonde ffprobe brute par fichier (1,4 Go),
  instantanés de progression (1,27 M lignes), fin du log des encodages réussis
  (double du fichier). Commande, bilan et diagnostic des réussites expirent avec
  leurs logs.
- **Index couvrants** : les statistiques se lisent dans deux index au lieu de
  parcourir les tables (~730 Mo lus à chaque rechargement). Postgres reçoit des
  réglages adaptés à un SSD.
- **Workers réveillés** au lieu d'interroger la base toutes les 5 s : une action
  de l'API les réveille, avec une vérification toutes les 30 s en secours.
- **L'original ne quitte jamais sa place** avant que son remplaçant soit complet :
  lien dur en corbeille, puis renommage atomique par-dessus. Avant, il partait
  d'abord en corbeille et une coupure à cet instant laissait le fichier absent.
- **Partage démonté** : une bibliothèque connue où le scan ne trouve plus aucun
  fichier arrête le scan. Avant, toutes ses fiches étaient supprimées.
- **Réglages GPU** : les modifier annulait la tâche des encodages en cours sans
  arrêter FFmpeg. Les anciens workers finissent maintenant leur fichier.
- **Relecture après commit** : le planificateur et les workers relisaient la base
  avant l'enregistrement de la modification, donc un nouvel horaire de scan ou
  nombre de workers n'était pris en compte qu'au redémarrage.
- **Erreur de lecture en cours d'encodage** : FFmpeg rend 0 quand la source
  devient illisible (coupure NFS). Le job est maintenant en échec réessayable.
- **Encore « sans gain » après un changement de règle** : le fichier garde son
  ancien tag et repartait en file à chaque scan (8 épisodes, chaque nuit).
- **dovi_tool retiré** (remplace l'arbitrage 1 sur ce point) : la version embarquée
  n'a pas d'export du niveau 6, la commande échouait toujours après avoir lu le
  film entier. Valeurs de sortie : source, sinon défauts sûrs, comme en pratique
  depuis le début.
- **Interface plus légère** : 875 Ko de JavaScript sur chaque page, ramenés à
  ~400 Ko, graphiques chargés après ; réponses compressées ; une seule liaison
  temps réel, et rien n'est rechargé dans un onglet caché.

## 2026-12-31 — Décodage sur le GPU (0.13.0)

- **La source est décodée par la carte** (VAAPI), et ses images passent à
  l'encodeur QSV sans redescendre en RAM. Sur des extraits d'une minute, le temps
  processeur de FFmpeg passe de 13 à 1,1 s (H.264 1080p), de 47 à 1,3 s (HEVC
  1080p) et de 147 à 2,6 s (4K HDR). Fichier produit identique au bit près.
- **Liste fermée de formats** : seuls ceux dont la sortie a été comparée et trouvée
  identique. H.264 10 bits et HEVC 4:2:2 sont refusés par la carte ; MPEG-2, VC-1
  et MPEG-4 restent logiciels. Une source à grain synthétique (AV1) aussi : chaque
  décodeur recrée le grain à sa façon, la sortie n'était plus identique.
- **VAAPI et non `-hwaccel qsv`** : ce dernier changeait la courbe de transfert
  annoncée dans le flux 4K HDR10.
- **Repli dans le même job** : si l'encodage échoue pour une raison que le décodeur
  peut expliquer, il est refait avec le décodage logiciel, sans compter de tentative.
- **La vérification finale reste sur le processeur** : sur des fichiers AV1 abîmés
  de quelques octets, le décodeur logiciel a signalé 6 cas sur 6, la carte aucun.
