import { describe, expect, it } from "vitest";
import gameMaster from "../../public/vendor/pvpoke/data/gamemaster.min.json";
import manifest from "../../public/vendor/pvpoke/manifest.json";
import megaGreat from "../../public/vendor/pvpoke/data/rankings/mega/overall/rankings-1500.json";
import great from "../../public/vendor/pvpoke/data/rankings/all/overall/rankings-1500.json";
import ultra from "../../public/vendor/pvpoke/data/rankings/all/overall/rankings-2500.json";
import master from "../../public/vendor/pvpoke/data/rankings/all/overall/rankings-10000.json";
import { ACTIVE_SEASON } from "./season";
import { UPSTREAM_COMPARISON_COMMIT } from "./season";
import updateReview from "../../public/vendor/pvpoke/data/update-review.json";
import { buildPokemonCatalog } from "./adapters/buildPokemonCatalog";
import { gameMasterSchema, rankingCollectionSchema } from "./types/schemas";
import { updateReviewSchema } from "./types/updateReview";

describe("active Season 29 bundle", () => {
  it("ships the roster comparison for the exact outgoing and current pins", () => {
    expect(updateReviewSchema.parse(updateReview)).toMatchObject({
      fromCommit: UPSTREAM_COMPARISON_COMMIT,
      toCommit: ACTIVE_SEASON.upstreamCommit,
      toVersion: gameMaster.timestamp,
    });
  });
  it("identifies the pinned Daydream Destinations revision", () => {
    expect(manifest.season).toEqual(ACTIVE_SEASON);
    expect(gameMaster.timestamp).toBe("2026-12-23 01:49:20");
    expect(manifest.dataVersion).toBe(gameMaster.timestamp);
  });

  it("includes the Daydream Destinations move rebalance", () => {
    const moves = new Map(gameMaster.moves.map((move) => [move.moveId, move]));
    expect(moves.get("BITE")).toMatchObject({ power: 2, energyGain: 4 });
    expect(moves.get("BODY_SLAM")).toMatchObject({ power: 65, energy: 40 });
    expect(moves.get("BULLDOZE")).toMatchObject({ power: 80, energy: 55 });
    expect(moves.get("MOONBLAST")).toMatchObject({ power: 90, energy: 50 });
    expect(moves.get("MIRROR_COAT")).toMatchObject({ energy: 45 });
    expect(moves.get("SHADOW_FORCE")).toMatchObject({ energy: 65 });
    expect(moves.get("SYNCHRONOISE")).toMatchObject({ power: 65, energy: 35 });
    expect(moves.get("MUD_BOMB")).toMatchObject({ power: 75, energy: 50 });
    expect(moves.get("CHILLING_WATER_PLUS")).toMatchObject({ isMegaMove: true });
  });

  it("includes the October species, releases, and Zoroark move update", () => {
    const pokemon = new Map(gameMaster.pokemon.map((entry) => [entry.speciesId, entry]));
    for (const speciesId of [
      "zekrom_shadow", "pancham_shadow", "pangoro_shadow", "fomantis_shadow",
      "lurantis_shadow", "wimpod_shadow", "golisopod_shadow", "sandygast_shadow",
      "palossand_shadow", "sliggoo_hisuian", "goodra_hisuian",
    ]) {
      expect(pokemon.has(speciesId), speciesId).toBe(true);
    }
    for (const speciesId of ["bramblin", "brambleghast", "camerupt_mega"]) {
      expect(pokemon.get(speciesId)?.released, speciesId).toBe(true);
    }
    expect(pokemon.get("zoroark")?.fastMoves).toContain("SUCKER_PUNCH");
    expect(pokemon.get("zoroark")?.eliteMoves).toContain("SUCKER_PUNCH");
  });

  it("releases Minior with the upstream battle-start and HP form transitions", () => {
    const core = gameMaster.pokemon.find((entry) => entry.speciesId === "minior_core");
    const meteor = gameMaster.pokemon.find((entry) => entry.speciesId === "minior_meteor");
    expect(core).toMatchObject({ released: true, formChange: { trigger: "battle_start", alternativeFormId: "minior_meteor" } });
    expect(meteor).toMatchObject({ released: false, formChange: { trigger: "hp", amount: 0.5, alternativeFormId: "minior_core" }, defaultIVs: { cp1500: [44, 5, 14, 13] } });
    expect(great.some((entry) => entry.speciesId === "minior_core")).toBe(true);
    expect(ultra.some((entry) => entry.speciesId === "minior_core")).toBe(true);
  });

  it("includes the November Mega forms and move definitions without dropping special move data", () => {
    const chandelure = gameMaster.pokemon.find((entry) => entry.speciesId === "chandelure_mega");
    const sableye = gameMaster.pokemon.find((entry) => entry.speciesId === "sableye_mega");
    expect(chandelure).toMatchObject({
      released: true,
      baseStats: { atk: 335, def: 227, hp: 155 },
      extraChargedMoves: ["OMINOUS_WIND_PLUS"],
    });
    expect(sableye).toMatchObject({ extraChargedMoves: ["NIGHT_SHADE_PLUS"] });
    expect(sableye?.tags).toContain("supermega");
    expect(gameMaster.moves.find((move) => move.moveId === "KOWTOW_CLEAVE")).toBeDefined();
    expect(gameMaster.moves.find((move) => move.moveId === "OMINOUS_WIND_PLUS")).toBeDefined();
    expect(gameMaster.moves.find((move) => move.moveId === "NIGHT_SHADE_PLUS")).toBeDefined();
    expect(megaGreat.find((entry) => entry.speciesId === "sableye_mega")?.moveset).toContain("NIGHT_SHADE_PLUS");
    expect(megaGreat.find((entry) => entry.speciesId === "chandelure_mega")?.moveset).toContain("OMINOUS_WIND_PLUS");
  });

  it("retains the Mega Clefable and Pyukumuku releases", () => {
    expect(gameMaster.pokemon.find((entry) => entry.speciesId === "clefable_mega")).toMatchObject({
      released: true,
      types: ["fairy", "flying"],
      extraChargedMoves: ["MOONBLAST_PLUS"],
    });
    expect(gameMaster.moves.find((move) => move.moveId === "MOONBLAST_PLUS")).toMatchObject({ isMegaMove: true });
    expect(gameMaster.pokemon.find((entry) => entry.speciesId === "pyukumuku")).toMatchObject({
      released: true,
      fastMoves: ["COUNTER", "SOAK"],
      chargedMoves: ["MIRROR_COAT"],
    });
  });

  it("includes Super Mega Slowbro and its extra attack", () => {
    const slowbro = gameMaster.pokemon.find((entry) => entry.speciesId === "slowbro_mega");
    expect(slowbro?.tags).toContain("supermega");
    expect(slowbro?.extraChargedMoves).toEqual(["CHILLING_WATER_PLUS"]);
    expect(megaGreat.find((entry) => entry.speciesId === "slowbro_mega")?.moveset).toContain("CHILLING_WATER_PLUS");
  });

  it("records Mega Absol's Mega Master League ranking change", () => {
    expect(updateReview.species.absol_mega).toMatchObject({
      rankings: {
        "mega-master-league": { before: 279, after: 283 },
      },
    });
  });

  it("preserves the EUIC Swalot variant in the bundle and exposes canonical Swalot in TeamLab", () => {
    expect(gameMaster.pokemon.find(entry => entry.speciesId === "swalotm")?.tags).toContain("duplicateeuic");
    const catalog = buildPokemonCatalog(gameMasterSchema.parse(gameMaster), rankingCollectionSchema.parse(great), []);
    expect(catalog.entries.filter(entry => entry.speciesName === "Swalot").map(entry => entry.speciesId)).toEqual(["swalot"]);
  });

  it("shows Multi-Attack with each Silvally form's battle type", () => {
    const catalog = buildPokemonCatalog(gameMasterSchema.parse(gameMaster), rankingCollectionSchema.parse(great), []);
    for (const [speciesId, type] of [["silvally", "normal"], ["silvally_bug", "bug"]]) {
      const entry = catalog.entries.find(pokemon => pokemon.speciesId === speciesId);
      expect(entry?.chargedMoves.find(move => move.id === "MULTI_ATTACK")?.type).toBe(type);
    }
  });

  it("ships the matching rankings for every supported league", () => {
    expect(great[0]?.speciesId).toBe("melmetal");
    expect(ultra[0]?.speciesId).toBe("tinkaton");
    expect(master[0]?.speciesId).toBe("palkia_origin");
    expect(master.find((entry) => entry.speciesId === "metagross")?.moveset).toContain("SHADOW_CLAW");
    expect(gameMaster.pokemon.find((entry) => entry.speciesId === "staraptor_mega")).toBeDefined();
  });
});
