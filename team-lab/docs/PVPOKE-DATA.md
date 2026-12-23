# PvPoke Asset Maintenance

## TeamLab 1.5.5 refresh

The December 23 Game Master adds Mega Froslass and five moves. Mega Manectric
and Mega Glalie gain Super Mega status and extra Charged Attacks. All three
Mega League overall rankings changed. The bundled Pokémon engine uses
Silvally's primary type for Multi-Attack. The roster comparison covers the
December 13 and December 23 snapshots across all six TeamLab formats.

## TeamLab 1.5.3 refresh

The December 13 snapshot moves 119 Pokémon in the Mega Master League rankings
and changes two recommended movesets. It restores Holiday Cup in the full Game
Master. The bundled GameMaster module adds species ID prefix matching to
PvPoke's search filter. The roster comparison covers December 9 through
December 13 across TeamLab's six formats.

## TeamLab 1.5.2 refresh

The December 9 snapshot updates Open and Mega Great League rankings and the
Open Great League meta group. The full Game Master includes EUIC 2027 and
Paw Cup definitions, and the bundled GameMaster module scopes the duplicate
Swalot entry to EUIC. TeamLab’s six-format catalog exposes canonical Swalot.
Artwork sync added one base-art mapping for the upstream variant using the
existing Swalot image. The roster comparison covers December 6 through
December 9.

## TeamLab 1.5.1 refresh

The December 6 snapshot gives Mega Slowbro the Super Mega tag and Chilling
Water+ as an extra Charged Attack. Open Great and Ultra rankings, all three
Mega rankings, and the Great League meta group changed. Open Master rankings
and all ten bundled engine scripts are unchanged. The roster comparison covers
December 2 through December 6.

## TeamLab 1.5.0 refresh

PvPoke master switches to Season 29, Daydream Destinations. The December 2
Game Master releases Mega Clefable and Pyukumuku, rebalances moves, and adds
Chilling Water+. All six overall rankings and the four Great/Ultra meta groups
changed. The engine's ActionLogic module now considers eligible self-buffing
Charged Attacks when the opponent needs multiple attacks to KO. The other nine
bundled scripts are unchanged. The roster comparison covers November 24
through December 2.

## TeamLab 1.4.2 refresh

The November 24 pin corrects unreleased Mega Clefable's Fairy/Flying typing and
the Mega move flag on Moonblast+. All six supported rankings, meta groups,
and ten bundled engine scripts are identical to the November 20 pin.
The roster comparison covers November 20 through November 24.

## TeamLab 1.4.1 refresh

The November 20 pin changes all six overall rankings, the Great League meta
group, and the Battle and Pokémon engine modules. The engine updates the
priority of zero-turn swaps after charged attacks and uses level 50 defaults
in Mega Master League. TeamLab still preserves explicitly configured level 52
builds. The roster comparison covers November 9 through November 20.

## TeamLab 1.4.0 compatibility update

The 1.4.0 upstream pin and the ten bundled engine scripts were unchanged from
1.3.2. TeamLab now normalizes the separate extra-attack pools and carries Mega
levels and extra attacks through builds, default targets, simulations, and replay.
The previous two-slot/no-selector limitation applies to historical 1.3.2, not
current TeamLab. See the [Super Mega implementation record](implementation/phase-11-super-mega/README.md).

Roster comparisons now include Mega/Super Mega capability tags, extra-attack
availability, extra move-stat changes, and the Mega damage marker. The existing
comparison envelope remains version 1 because these are additional human-readable
details in its existing contract. Sync regenerates the report and manifest hashes
against the same October 26 → November 9 pins. No raw data, ranking, or engine file
is hand-patched. Comparison and dashboard cache keys use their content hashes.

The lockfile's ten moderate ESLint-chain findings are addressed by the scoped
compatibility-tested override documented in [dependency maintenance](DEPENDENCY-MAINTENANCE.md).
The Minior concern has a fixed-input reproducer and a [tracked disposition](UPSTREAM-CONCERNS.md).
LAIC and other upstream limited-cup definitions remain preserved without adding
new supported formats. Keep the six-format boundary in subsequent syncs.

TeamLab contains the PvPoke-derived data and classic JavaScript modules it
uses at runtime. Development, browser tests, production builds, and deployed
applications therefore run without Apache, PHP, Docker, or a second PvPoke
host.

## Runtime bundle

`public/vendor/pvpoke/` contains:

- the full and minified Game Master files;
- Great, Ultra, and Master League overall rankings and meta groups, including their Mega variants;
- the classic jQuery, GameMaster, Pokémon, Battle, action, timeline, and
  TeamRanker modules required by TeamLab simulations;
- generated dashboard data and the outgoing/current roster comparison;
- PvPoke’s MIT license;
- a deterministic manifest with the data version, byte sizes, source paths,
  and SHA-256 hashes.

The full Game Master payload is preserved. New Pokémon, forms, moves, cups,
and move changes are not projected into a TeamLab-specific format. The
ranking and group files are likewise copied byte-for-byte for TeamLab’s
three supported open leagues and their Mega variants.

## Current pins and supported scope

The active season is **Season 29 — Daydream Destinations**. `src/pvpoke/season.ts`
sets the active branch to `master` and the reviewed source revision to
`0af1aa7832c1ac5b26343037ade2a4fbe7194fbb` (Game Master dated December 23, 2026).
`UPSTREAM_COMPARISON_COMMIT` is the outgoing revision,
`175bbf4794ca925842c0f65d02f71ffd24e22a1d` (December 13, 2026).

These pins have different jobs: the active revision supplies runtime assets;
the outgoing revision supplies the baseline for roster update comparisons.
Fetching upstream does not advance either pin. Running sync without editing
these constants intentionally reproduces the existing bundle.

TeamLab exposes Great, Ultra, and Master League and their Mega variants.
Preserve new species, forms, moves, and upstream cup definitions in the full
Game Master, including unreleased entries. Their presence does not enable a
new UI format or make an unreleased Pokémon available. Little Cup and other
limited formats remain outside the supported format list.

## Refresh from upstream

### 1. Prepare the working branch

Use a clean working tree. For a standalone refresh, run from the repository
root, replacing the sample version and branch name with the next release:

```bash
git switch staging
git pull --ff-only origin staging
git switch -c 1.5.0/upstream-daydream-destinations
git fetch upstream master
git rev-parse upstream/master
git show HEAD:team-lab/src/pvpoke/season.ts
```

The `upstream` remote should point to `https://github.com/pvpoke/pvpoke.git`.
If it is not configured, add it with `git remote add upstream` and that URL.
For an existing PR stack, branch from its reviewed parent instead of starting
from `staging`; preserve the parent relationship described in
[dependency maintenance](DEPENDENCY-MAINTENANCE.md#stacking-related-pull-requests).
Do not use `git pull upstream master` as the TeamLab refresh procedure: fetching
Git objects and regenerating the owned bundle are sufficient. Updating the
retained root `src/` tree is a separate, deliberate upstream-source merge.

### 2. Review the upstream delta

Record the old active SHA before changing it. Replace `<outgoing-sha>` below
with that full SHA:

```bash
git log --oneline <outgoing-sha>..upstream/master
git diff --stat <outgoing-sha> upstream/master -- src
git diff <outgoing-sha> upstream/master -- src/data/gamemaster.json src/js/battle src/js/pokemon src/js/GameMaster.js
```

Review new/removed species and forms, release flags, stat and move changes,
rankings for all six supported formats, meta groups, and engine changes.
`src/pvpoke/assetPaths.ts` is the runtime data/engine allowlist. Changes to an
upstream PHP interface or its separate ranking generator do not automatically
require porting those interfaces into TeamLab. Changes to bundled battle
modules require reviewing TeamLab adapters and browser characterization.

### 3. Advance the two pins

Edit `team-lab/src/pvpoke/season.ts`:

- set `UPSTREAM_COMPARISON_COMMIT` to the **old active** full SHA;
- set `ACTIVE_SEASON.upstreamCommit` to the full SHA returned for the reviewed
  upstream revision;
- change season number, title, and branch only when the season itself changes.

Do not replace the outgoing pin with the new active pin: that would erase the
comparison. Keep both revisions available in Git. If source lookup fails,
fetch the configured upstream branch/history before retrying; do not substitute
an arbitrary local `src/` tree.
Fetch either pinned revision explicitly if a shallow/local checkout lacks it:

```bash
git fetch upstream <outgoing-sha>
git fetch upstream <active-sha>
```


### 4. Regenerate the runtime bundle and artwork

Use a Node line supported by `package.json`: `^22.22.0`, `^24.0.0`, or `>=26.0.0`.
Node 25 is excluded. Run from `team-lab/`:

```bash
npm ci
npm run sync:pvpoke
npm run sync:sprites
npm run validate:data
```

Sync reads all required source files and validates the JSON before overwriting
the bundle. It checks full/minified Game Master agreement, copies allowlisted
assets and the license, regenerates dashboard leaders and the roster comparison,
and writes byte sizes and SHA-256 hashes to `manifest.json`. It never writes
to the upstream checkout. Sync is deterministic for the same pins.

Artwork sync reads the **bundled** Game Master and refreshes local WebP files,
`src/generated/pokemonSprites.ts`, and the attribution/fallback report. It needs
network access to PokeAPI/artwork sources; ordinary development and production
builds use checked-in assets. Review new mappings and intentional fallbacks.

For an isolated maintenance experiment, the explicit override remains:

```bash
PVPOKE_SOURCE_DIR=/absolute/path/to/pvpoke/src npm run sync:pvpoke
```

This compares the override against the configured outgoing pin and records no
pinned destination commit. Restore a normal pinned sync before preparing a
standard release; do not describe an override bundle as the reviewed active
revision.

### 5. Adapt regressions and release metadata

Review the generated diff rather than assuming a successful copy proves
compatibility. Check missing catalog references, move legality, league/Mega
projection, rank entries/exits, dashboard leaders, and comparison dates.
`src/pvpoke/season.test.ts` contains seasonal expectations. The browser workflow
also contains deliberate dataset expectations, including the Mega Great target
count and the roster-review comparison window. Update those fixtures when their
reviewed upstream facts change; keep their behavioral assertions intact.

For a versioned release, run `npm version <next-version> --no-git-tag-version`
from `team-lab/` to update both package manifests. Update favicon cache versions
in `index.html`, `scripts/validate-cloudflare-artifact.ts`, and
`scripts/browser-workflows.ts`, the latest-release assertions in
`src/domain/releases/releaseNotes.test.ts`, current-version README/user-guide
text, and `docs/RELEASE-<next-version>.md`. Preserve historical release notes.
Build-generated `release.json` obtains app and data identity automatically;
do not hand-edit `dist/` or generated deployment metadata.

### 6. Validate and review visuals

From `team-lab/`:

```bash
npm run audit:security
npm run validate:workflows
npm run lint
npm run typecheck
npm test
npm run test:scale
npm run validate:data
npm run build
npm run test:production:artifact
npm run test:visual
```

The visual suite also exercises development browser workflows; the production
suite exercises the exact `dist/` artifact. Both include battle replay, the
six formats, and roster update review. Set `TEAMLAB_CHROME_PATH` if Chrome
cannot be found. See [visual review](../tests/visual/README.md).

If an expected ranking, data-date, or release-note change produces a visual
difference, inspect `artifacts/visual/*.actual.png` and `*.diff.png`. After
reviewing the change, run `npm run update:visual`, inspect changed baselines,
and rerun `npm run test:visual`. Do not refresh baselines to hide unexplained
layout or simulation changes.

### 7. Commit, open the PR, and verify the chosen preview

Commit source pins/generation changes, copied data and manifests, new artwork,
regression updates, release metadata, and documentation in reviewable groups.
Keep unrelated dependency maintenance identifiable. Push the branch and open
a PR against `staging` or its immediate stack parent.

Every PR layer runs artifact and CodeQL checks. A visual PR stack does not
select a deployment. For a complete-stack preview, apply `staging-preview` to
the top same-repository PR:

```bash
gh pr edit <top-pr-number> --add-label staging-preview
```

Dependabot-authored PRs and `dependabot/` heads are excluded even when manually
triggered by a maintainer. A successful selected preview updates
`https://staging.pvpoke-team-lab.pages.dev`; production requires a push to
`master`. Verify `release.json` identifies the expected **PR merge preview
commit**, app version, and upstream pin, and require the deployed browser check
to pass. The immutable deployment URL identifies the exact tested artifact.
See [deployment builds](DEPLOYMENT-BUILDS.md) and
[Cloudflare deployment](CLOUDFLARE-DEPLOYMENT.md).

## Adding another format

Before exposing another cup or league in the UI:

1. add its ranking and group paths to `src/pvpoke/assetPaths.ts` and the sync
   script’s validation/generation logic;
2. add the corresponding typed model/configuration;
3. extend validation and catalog tests;
4. run the full refresh and validation sequence above.

Keeping the file allowlist explicit prevents the deployment bundle from
silently growing to include PvPoke datasets that TeamLab cannot use.

## Deployment contract

The Vite build copies `public/vendor/pvpoke/` into `dist/vendor/pvpoke/`.
All data and engine URLs are resolved beneath Vite’s configured base path, so
subpath deployments only need `VITE_BASE_PATH`. No PvPoke URL, reverse proxy,
or second service is part of the runtime configuration.

PvPoke attribution remains in TeamLab’s footer, and the redistributed source
license is included at `public/vendor/pvpoke/LICENSE`.

## Advancing the active season

Update `src/pvpoke/season.ts` to the reviewed upstream branch and full commit
SHA, and set `UPSTREAM_COMPARISON_COMMIT` to the outgoing pinned revision.
Then sync data, engine, and sprites together. The manifest records the
pinned season and source revision; release metadata also identifies the season.
Update seasonal regression expectations and review visual diffs when rankings
change. Keep browser simulations in the release gate: season transitions can
change battle timing as well as move stats. Asset URLs include the pinned
revision to invalidate outgoing-season browser caches.

## 1.3.2 refresh review

The November 9 snapshot (`a9dfd500421cacf2842d54d8adcb15830c1eef2b`)
adds released Mega Chandelure with corrected base stats (335/227/155), bringing
the full catalog to 1,752 species/forms and 355 moves. The three added moves
are Kowtow Cleave, Ominous Wind+, and Night Shade+; ordinary Ominous Wind also
has an updated archetype label. Mega Sableye gains the `supermega` tag and
`extraChargedMoves: ["NIGHT_SHADE_PLUS"]`; Mega Chandelure has the same tag and
Ominous Wind+ as its extra move.

Open Great rankings change but retain 1,154 entries. Open Ultra/Master rankings
remain byte-for-byte unchanged at 851/409 entries. Mega Great/Ultra/Master now
contain 1,212/914/472 entries. All six bundled meta groups and all ten engine
scripts are byte-for-byte unchanged. The large full Game Master diff restores
pretty-printed JSON upstream; it does not represent tens of thousands of new
records. The LAIC cup and Battle Frontier changes are preserved in the full
Game Master without exposing new TeamLab formats or importing upstream UI code.

The outgoing pin advances to the previous active October 26 snapshot. Browser
roster-review coverage now uses Whiscash’s Great League change (#375 → #398),
rather than Minior’s release flag from the preceding comparison window.
Artwork sync produces 1,136 mappings, adds exact Mega Chandelure artwork, and
retains the same nine documented base-art fallbacks.

### Compatibility and maintenance findings

- This release preserves TeamLab’s existing two-charged-move build contract.
  Mega Sableye and Mega Chandelure’s published movesets can contain a third
  charged move. The catalog preserves these ranking recommendations and the raw
  extra-move definitions, but the inventory, exact simulation adapter, and meta
  target builder do not represent that third slot or expose a Mega-level control.
  Do not describe these simulations as reproducing the published Super Mega
  rankings. Full support requires a separate change across build storage,
  validation, UI, simulation contracts, and browser characterization.
- The generated roster report compares ordinary move availability and rankings,
  but not `extraChargedMoves` or tags. Review this source delta alongside the
  report; Mega Sableye’s special-move change is not an ordinary movepool change.
- The existing Minior form-change concern recorded for 1.3.1 remains: the bundled
  engine has not changed in this refresh.
- The inherited dependency lock reports ten moderate development-tool findings
  stemming from minimatch in the ESLint/TypeScript-ESLint chain. No high or
  critical findings were reported. Keep this separate from the upstream refresh;
  do not apply npm’s proposed forced lint-tool downgrades as an automatic fix.

## 1.3.1 refresh review

The October 26 snapshot (`d98f52174`) releases Minior Core, updates Minior
Meteor's Great League default IVs, and adds battle-start/HP form transitions.
The catalog still contains 1,751 entries and 352 unchanged move definitions.
Great/Ultra overall rankings now contain 1,154/851 entries and their Mega
variants 1,211/913; both Master files and all six meta groups are unchanged.
Four bundled engine modules change: GameMaster, Pokemon, Battle, and
ActionLogic. The other six scripts are unchanged. The full Game Master is now
compact JSON upstream; its large line deletion is formatting, not lost data.
New limited-cup definitions remain in the full payload without adding UI formats.

Artwork sync produces 1,135 mappings and downloads one Minior image. Minior
Core intentionally uses National Dex 774 base artwork, recorded in attribution;
there are nine reported base-art fallbacks.

### Review findings and runbook clarifications

- Upstream `Pokemon.js` tests `this.decrementer == "minior_meteor"` in the
  form-stat level loop, where the neighboring condition uses `activeFormId`.
  This appears to be a typo: Core-to-Meteor can decrement by whole rather than
  half levels if its initial transformed CP exceeds the cap. Keep the bundled
  source byte-for-byte with the pin; do not silently patch the vendor file.
  This remains an upstream concern, not a claim of independently verified
  Pokémon GO form mechanics.
- The roster comparison describes release/default-IV and ranking changes,
  but does not compare `formChange` or engine algorithms. Read engine diffs
  and release notes as well as the generated roster report. Minior's browser
  replay characterization checks both transitions and direct/replay parity.
- The old Zoroark/Sucker Punch browser example belonged to the previous pin
  pair. It must become Minior's release change for this pair; keeping it would
  wait forever for a change outside the current comparison window.
- Use the same supported Node binary for npm and all subprocesses. A supported
  `node --version` alone is insufficient if npm's launcher selects another
  installation; putting the supported Node bin directory first in PATH fixes it.
- The audit gate required Wrangler 4.154.0 to remove vulnerable transitive
  Undici dependencies. This maintenance change is committed separately.
- The local `v1.3.1` tag belongs to upstream PvPoke commit `5ef231186` from
  February 2019; origin currently has no matching 1.3.x tags. Do not reuse or
  force-update that name. Release preparation updates app versions and cache
  keys without creating a tag; use a TeamLab-specific namespace such as
  `teamlab-v1.3.1` if tagging the final merged release later.
- This machine's user npm configuration contains `allow-scripts=pnpm`, which
  npm 11.19 rejects in nested npm commands. The audit passes with
  `NPM_CONFIG_USERCONFIG=/dev/null`; no project script or lockfile change is
  needed for that environment-specific setting.

## 1.3.0 refresh review

The October 17 snapshot adds nine Shadow forms and Hisuian Sliggoo/Goodra,
marks Bramblin, Brambleghast, and Mega Camerupt released, and adds elite Sucker
Punch to Zoroark. Upstream also removes the duplicate `golisopodsh` entry;
`golisopod` and `golisopod_shadow` are the canonical entries in this snapshot.
The catalog now contains 1,751 entries and 352 moves. Move definitions are
unchanged from the preceding pin.

All six supported overall ranking files changed. Open Great/Ultra/Master
contain 1,153/850/409 entries; Mega Great/Ultra/Master contain 1,210/912/470.
Dashboard leaders are regenerated from those files. All six meta groups and
all ten bundled engine scripts are unchanged byte-for-byte. Upstream changes
to its ranking generator and Little Cup interfaces do not require changes to
TeamLab’s simulation adapters or supported format list.

Sprite synchronization adds exact artwork for the three newly released
Pokémon; existing Hisuian artwork and shared base artwork cover the other
additions. The artwork manifest contains 1,134 species/form mappings.

The release also patches Sharp to 0.35.5 (including its transitive override)
and source-map-js to 1.2.2 to satisfy the security audit gate. Run maintenance
commands on a supported Node release, as declared in `package.json`.

The original upstream-only refresh validation on Node 24.21.0 passed: 174 unit tests, the 120-record scale
characterization, lint, TypeScript, workflow validation, data/hash validation,
security audit (zero vulnerabilities), and the public production build.
Chrome workflows passed against both the production artifact and development
server, including all six formats, Top-250 Mega targeting, recommendations,
battle replay, persistence, and backup/restore. All 15 reviewed visual
snapshots passed verification. These counts precede the roster-review and CI
policy additions; use current command output for the present suite size.

## Roster update comparison artifact

`npm run sync:pvpoke` also generates `data/update-review.json`, covered by the
bundle manifest and `validate:data`. It compares the explicit outgoing pin with
the active pin across all six supported overall rankings and the Game Master.
It records ranking entries/exits, position changes, recommended moves, species
additions/removals, release state, base stats, typing, level bounds, default IVs,
move availability, Elite TM availability, and combat move-stat changes.

The outgoing pin must remain available in local Git objects. Repeated syncs do
not choose a new baseline from the working directory, so the comparison remains
deterministic. A source-directory override compares that checkout against the
same outgoing pin and records a null destination commit rather than claiming
that the override matches the production revision.

The UI matches this public comparison against local inventory and validates
current references using the selected league catalog. It does not upload roster
data or infer missing historical snapshots. Team analysis freshness uses both
the Game Master data version and pinned upstream commit, because rankings can
change without a new Game Master timestamp.

For a focused Chrome check (also included in the full browser workflows):

```bash
npm run test:browser -- --roster-updates
npm run test:production:artifact -- --roster-updates
npm run test:visual -- --roster-updates
```
