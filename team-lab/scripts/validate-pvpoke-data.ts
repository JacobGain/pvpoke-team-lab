import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";

import { countCatalogDiagnostics } from "../src/domain/pokemon/catalog.ts";
import {
  gameMasterSchema,
  metaGroupSchema,
  rankingCollectionSchema,
} from "../src/pvpoke/types/schemas.ts";
import { buildPokemonCatalog } from "../src/pvpoke/adapters/buildPokemonCatalog.ts";
import { dashboardDataSchema } from "../src/pvpoke/types/dashboard.ts";
import { updateReviewSchema } from "../src/pvpoke/types/updateReview.ts";

const dataDirectory = resolve(
  process.env.TEAMLAB_PVPOKE_DATA_DIR ??
    "public/vendor/pvpoke/data",
);
const bundleDirectory = resolve(dataDirectory, "..");

interface BundleManifest {
  readonly formatVersion: number;
  readonly files: Readonly<
    Record<
      string,
      {
        readonly bytes: number;
        readonly sha256: string;
      }
    >
  >;
}

async function readJson(relativePath: string): Promise<unknown> {
  const filePath = resolve(dataDirectory, relativePath);
  const contents = await readFile(filePath, "utf8");

  return JSON.parse(contents) as unknown;
}

async function validateBundleManifest(): Promise<number> {
  const manifest = JSON.parse(
    await readFile(resolve(bundleDirectory, "manifest.json"), "utf8"),
  ) as BundleManifest;

  if (manifest.formatVersion !== 1 || !manifest.files) {
    throw new Error("Unsupported or invalid PvPoke bundle manifest.");
  }

  const bundlePrefix = `${bundleDirectory}${sep}`;
  for (const [relativePath, expected] of Object.entries(manifest.files)) {
    const filePath = resolve(bundleDirectory, relativePath);
    if (!filePath.startsWith(bundlePrefix)) {
      throw new Error(`Bundle manifest path escapes its root: ${relativePath}`);
    }

    const contents = await readFile(filePath);
    const digest = createHash("sha256").update(contents).digest("hex");
    if (
      contents.byteLength !== expected.bytes ||
      digest !== expected.sha256
    ) {
      throw new Error(`Bundle manifest mismatch for ${relativePath}.`);
    }
  }

  return Object.keys(manifest.files).length;
}

const [gameMaster, rankings, metaGroup, bundledFileCount] = await Promise.all([
  readJson("gamemaster.min.json").then((data) => gameMasterSchema.parse(data)),
  readJson("rankings/all/overall/rankings-1500.json").then((data) =>
    rankingCollectionSchema.parse(data),
  ),
  readJson("groups/great.json").then((data) => metaGroupSchema.parse(data)),
  validateBundleManifest(),
]);

const catalog = buildPokemonCatalog(gameMaster, rankings, metaGroup);
const diagnosticCount = countCatalogDiagnostics(catalog.diagnostics);

console.log(
  [
    `Game Master: ${gameMaster.title} (${gameMaster.timestamp})`,
    `Pokémon: ${gameMaster.pokemon.length}`,
    `Moves: ${gameMaster.moves.length}`,
    `Open Great League rankings: ${rankings.length}`,
    `Great League meta entries: ${metaGroup.length}`,
    `Bundled files: ${bundledFileCount} (hashes valid)`,
    `Normalized catalog entries: ${catalog.entries.length}`,
    `Non-fatal catalog diagnostics: ${diagnosticCount}`,
  ].join("\n"),
);

const ultraRankings = rankingCollectionSchema.parse(await readJson("rankings/all/overall/rankings-2500.json"));
const ultraMeta = metaGroupSchema.parse(await readJson("groups/ultra.json"));
const ultraCatalog = buildPokemonCatalog(gameMaster, ultraRankings, ultraMeta, 2500);
console.log(`Open Ultra League rankings: ${ultraRankings.length}\nUltra League meta entries: ${ultraMeta.length}\nUltra catalog diagnostics: ${countCatalogDiagnostics(ultraCatalog.diagnostics)}`);

const masterRankings = rankingCollectionSchema.parse(await readJson("rankings/all/overall/rankings-10000.json"));
const masterMeta = metaGroupSchema.parse(await readJson("groups/master.json"));
const masterCatalog = buildPokemonCatalog(gameMaster, masterRankings, masterMeta, 10000);
console.log(`Open Master League rankings: ${masterRankings.length}\nMaster League meta entries: ${masterMeta.length}\nMaster catalog diagnostics: ${countCatalogDiagnostics(masterCatalog.diagnostics)}`);

for (const [name, cp, group, id] of [["Great", 1500, "megagreat", "mega-great-league"], ["Ultra", 2500, "megaultra", "mega-ultra-league"], ["Master", 10000, "mega", "mega-master-league"]] as const) {
  const rankings = rankingCollectionSchema.parse(await readJson(`rankings/mega/overall/rankings-${cp}.json`));
  const meta = metaGroupSchema.parse(await readJson(`groups/${group}.json`));
  const megaCatalog = buildPokemonCatalog(gameMaster, rankings, meta, cp, id);
  console.log(`Mega ${name} League rankings: ${rankings.length}\nMega ${name} League meta entries: ${meta.length}\nMega ${name} catalog diagnostics: ${countCatalogDiagnostics(megaCatalog.diagnostics)}`);
}

const dashboardData = dashboardDataSchema.parse(await readJson("dashboard.json"));
const dashboardLeaders = Object.values(dashboardData.leaders).flat();
const gameMasterNames = new Map(gameMaster.pokemon.map(pokemon => [pokemon.speciesId, pokemon.speciesName]));
for (const leader of dashboardLeaders) {
  if (leader.speciesName !== gameMasterNames.get(leader.speciesId)) {
    throw new Error(`Dashboard leader ${leader.speciesId} does not use its Game Master name.`);
  }
}
console.log(`Dashboard species names: ${Object.keys(dashboardData.speciesNames).length}\nDashboard leaders: ${dashboardLeaders.length}`);
const updateReview = updateReviewSchema.parse(await readJson("update-review.json"));
if (updateReview.toVersion !== gameMaster.timestamp) throw new Error("Roster update review does not match the current Game Master.");
console.log(`Roster update comparison: ${updateReview.fromVersion} → ${updateReview.toVersion}`);
