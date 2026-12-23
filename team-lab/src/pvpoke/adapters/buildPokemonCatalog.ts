import type {
  CatalogIvSpread,
  CatalogMove,
  CatalogRanking,
  PokemonCatalog,
  PokemonCatalogDiagnostics,
  PokemonCatalogEntry,
} from "../../domain/pokemon/catalog.ts";
import type {
  GameMasterData,
  MetaGroupEntry,
  MoveData,
  PokemonData,
  Ranking,
} from "../types/schemas.ts";
import type { LeagueId } from "../../domain/leagues.ts";

const MISSING_MOVE_ID = "none";

export class CatalogIdentityError extends Error {
  readonly diagnostics: PokemonCatalogDiagnostics;

  constructor(diagnostics: PokemonCatalogDiagnostics) {
    super(
      "PvPoke contains duplicate identity keys that TeamLab cannot safely normalize.",
    );
    this.name = "CatalogIdentityError";
    this.diagnostics = diagnostics;
  }
}

function findDuplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  for (const value of values) {
    if (seen.has(value)) {
      duplicates.add(value);
    } else {
      seen.add(value);
    }
  }

  return [...duplicates].sort();
}

function asSortedArray(values: ReadonlySet<string>): string[] {
  return [...values].sort();
}

function createMove(
  move: MoveData,
  kind: "fast" | "charged",
  pokemon: PokemonData,
): CatalogMove {
  return Object.freeze({
    id: move.moveId,
    name: move.name,
    type: move.moveId === "MULTI_ATTACK" ? (pokemon.types[0] ?? move.type) : move.type,
    kind,
    power: move.power,
    energy: move.energy,
    energyGain: move.energyGain,
    turns: move.turns ?? Math.max(move.cooldown / 500, 1),
    isLegacy: pokemon.legacyMoves?.includes(move.moveId) ?? false,
    isElite: pokemon.eliteMoves?.includes(move.moveId) ?? false,
    isMegaMove: move.isMegaMove ?? false,
  });
}

function createDefaultIvs(
  pokemon: PokemonData,
  cpCap: number,
): CatalogIvSpread | undefined {
  // Match Pokemon.js gamemaster defaults for the uncapped league.
  if (cpCap === 10000) {
    return Object.freeze({
      level: Math.min(pokemon.levelCap ?? 50, 50),
      attack: 15,
      defense: 15,
      hp: 15,
    });
  }
  const spread = pokemon.defaultIVs?.[`cp${cpCap}`];

  if (!spread) {
    return undefined;
  }

  return Object.freeze({
    level: spread[0],
    attack: spread[1],
    defense: spread[2],
    hp: spread[3],
  });
}

function createRanking(
  ranking: Ranking | undefined,
  rank: number | undefined,
): CatalogRanking | undefined {
  if (!ranking || rank === undefined) {
    return undefined;
  }

  return Object.freeze({
    rank,
    score: ranking.score,
    rating: ranking.rating,
    recommendedMoveIds: Object.freeze(
      ranking.moveset.filter((moveId) => moveId !== MISSING_MOVE_ID),
    ),
    moveUsage: ranking.moves
      ? Object.freeze({
          fastMoves: Object.freeze(
            ranking.moves.fastMoves.map((move) =>
              Object.freeze({
                moveId: move.moveId,
                uses: move.uses ?? undefined,
              }),
            ),
          ),
          extraChargedMoves: Object.freeze((ranking.moves.extraChargedMoves ?? []).map(move => Object.freeze({
            moveId: move.moveId, uses: move.uses ?? undefined,
          }))),
          chargedMoves: Object.freeze(
            ranking.moves.chargedMoves.map((move) =>
              Object.freeze({
                moveId: move.moveId,
                uses: move.uses ?? undefined,
              }),
            ),
          ),
        })
      : undefined,
    editorScore: ranking.editorScore,
    editorNotes: ranking.editorNotes,
    stats: ranking.stats
      ? Object.freeze({
          statProduct: ranking.stats.product,
          attack: ranking.stats.atk,
          defense: ranking.stats.def,
          hp: ranking.stats.hp,
        })
      : undefined,
    matchups: Object.freeze(
      ranking.matchups.map((matchup) =>
        Object.freeze({
          speciesId: matchup.opponent,
          rating: matchup.rating,
        }),
      ),
    ),
    counters: Object.freeze(
      ranking.counters.map((counter) =>
        Object.freeze({
          speciesId: counter.opponent,
          rating: counter.rating,
        }),
      ),
    ),
    roleScores: Object.freeze({
      lead: ranking.scores[0] ?? 0,
      closer: ranking.scores[1] ?? 0,
      switch: ranking.scores[2] ?? 0,
      charger: ranking.scores[3] ?? 0,
      attacker: ranking.scores[4] ?? 0,
      consistency: ranking.scores[5] ?? 0,
    }),
  });
}

export function buildPokemonCatalog(
  gameMaster: GameMasterData,
  rankings: readonly Ranking[],
  metaGroup: readonly MetaGroupEntry[],
  cpCap = 1500,
  formatId?: LeagueId,
): PokemonCatalog {
  const duplicatePokemonIds = findDuplicates(
    gameMaster.pokemon.map((pokemon) => pokemon.speciesId),
  );
  const duplicateMoveIds = findDuplicates(
    gameMaster.moves.map((move) => move.moveId),
  );
  const duplicateRankingIds = findDuplicates(
    rankings.map((ranking) => ranking.speciesId),
  );

  const moveMap = new Map(
    gameMaster.moves.map((move) => [move.moveId, move]),
  );
  const pokemonIds = new Set(
    gameMaster.pokemon.map((pokemon) => pokemon.speciesId),
  );
  const rankingMap = new Map(
    rankings.map((ranking, index) => [
      ranking.speciesId,
      { ranking, rank: index + 1 },
    ]),
  );
  const metaIds = new Set(metaGroup.map((entry) => entry.speciesId));

  const danglingPokemonMoveIds = new Set<string>();
  const rankingSpeciesNotInGameMaster = new Set<string>();
  const rankingMoveIdsNotInGameMaster = new Set<string>();
  const metaSpeciesNotInGameMaster = new Set<string>();
  const metaMoveIdsNotInGameMaster = new Set<string>();

  for (const ranking of rankings) {
    if (!pokemonIds.has(ranking.speciesId)) {
      rankingSpeciesNotInGameMaster.add(ranking.speciesId);
    }

    for (const moveId of ranking.moveset) {
      if (moveId !== MISSING_MOVE_ID && !moveMap.has(moveId)) {
        rankingMoveIdsNotInGameMaster.add(moveId);
      }
    }
  }

  for (const metaEntry of metaGroup) {
    if (!pokemonIds.has(metaEntry.speciesId)) {
      metaSpeciesNotInGameMaster.add(metaEntry.speciesId);
    }

    const moveIds = [
      ...(metaEntry.fastMove ? [metaEntry.fastMove] : []),
      ...(metaEntry.chargedMoves ?? []),
    ];

    for (const moveId of moveIds) {
      if (!moveMap.has(moveId)) {
        metaMoveIdsNotInGameMaster.add(moveId);
      }
    }
  }

  // PvPoke uses this variant only for EUIC 2027, outside TeamLab’s six formats.
  const supportedPokemon = gameMaster.pokemon.filter(pokemon => !pokemon.tags?.includes("duplicateeuic"));
  const entries = supportedPokemon.map((pokemon): PokemonCatalogEntry => {
    const fastMoves = pokemon.fastMoves.flatMap((moveId) => {
      const move = moveMap.get(moveId);

      if (!move) {
        danglingPokemonMoveIds.add(moveId);
        return [];
      }

      return [createMove(move, "fast", pokemon)];
    });

    const chargedMoves = pokemon.chargedMoves.flatMap((moveId) => {
      const move = moveMap.get(moveId);

      if (!move) {
        danglingPokemonMoveIds.add(moveId);
        return [];
      }

      return [createMove(move, "charged", pokemon)];
    });

    const rankingData = rankingMap.get(pokemon.speciesId);
    const extraChargedMoves = (pokemon.extraChargedMoves ?? []).flatMap(moveId => {
      const move = moveMap.get(moveId);
      if (!move) {
        danglingPokemonMoveIds.add(moveId);
        return [];
      }
      return [createMove(move, "charged", pokemon)];
    });
    const tags = Object.freeze([...(pokemon.tags ?? [])]);
    const specialChargedMoveIds = [
      ...(tags.includes("shadoweligible") ? ["RETURN"] : []),
      ...(tags.includes("shadow") ? ["FRUSTRATION"] : []),
    ];

    for (const moveId of specialChargedMoveIds) {
      const move = moveMap.get(moveId);

      if (move && !chargedMoves.some((entry) => entry.id === moveId)) {
        chargedMoves.push(
          Object.freeze({
            ...createMove(move, "charged", pokemon),
            isLegacy: true,
          }),
        );
      }
    }

    return Object.freeze({
      cpCap,
      speciesId: pokemon.speciesId,
      speciesName: pokemon.speciesName,
      dex: pokemon.dex,
      types: Object.freeze([...pokemon.types]),
      tags,
      isReleased: pokemon.released,
      isShadow:
        tags.includes("shadow") || pokemon.speciesId.endsWith("_shadow"),
      isShadowEligible: tags.includes("shadoweligible"),
      baseStats: Object.freeze({
        attack: pokemon.baseStats.atk,
        defense: pokemon.baseStats.def,
        hp: pokemon.baseStats.hp,
      }),
      levelFloor: pokemon.levelFloor ?? 1,
      levelCap: pokemon.levelCap ?? 50,
      evolutionIds: Object.freeze([...(pokemon.family?.evolutions ?? [])]),
      fastMoves: Object.freeze(fastMoves),
      chargedMoves: Object.freeze(chargedMoves),
      extraChargedMoves: Object.freeze(extraChargedMoves),
      defaultLeagueIvs: createDefaultIvs(pokemon, cpCap),
      defaultIvsByCp: Object.freeze({
        1500: createDefaultIvs(pokemon, 1500),
        2500: createDefaultIvs(pokemon, 2500),
        10000: createDefaultIvs(pokemon, 10000),
      }),
      ranking: createRanking(
        rankingData?.ranking,
        rankingData?.rank,
      ),
      isMeta: metaIds.has(pokemon.speciesId),
    });
  });

  entries.sort((left, right) => {
    const leftRank = left.ranking?.rank ?? Number.POSITIVE_INFINITY;
    const rightRank = right.ranking?.rank ?? Number.POSITIVE_INFINITY;

    return (
      leftRank - rightRank ||
      left.speciesName.localeCompare(right.speciesName)
    );
  });

  const diagnostics: PokemonCatalogDiagnostics = Object.freeze({
    duplicatePokemonIds: Object.freeze(duplicatePokemonIds),
    duplicateMoveIds: Object.freeze(duplicateMoveIds),
    duplicateRankingIds: Object.freeze(duplicateRankingIds),
    danglingPokemonMoveIds: Object.freeze(
      asSortedArray(danglingPokemonMoveIds),
    ),
    rankingSpeciesNotInGameMaster: Object.freeze(
      asSortedArray(rankingSpeciesNotInGameMaster),
    ),
    rankingMoveIdsNotInGameMaster: Object.freeze(
      asSortedArray(rankingMoveIdsNotInGameMaster),
    ),
    metaSpeciesNotInGameMaster: Object.freeze(
      asSortedArray(metaSpeciesNotInGameMaster),
    ),
    metaMoveIdsNotInGameMaster: Object.freeze(
      asSortedArray(metaMoveIdsNotInGameMaster),
    ),
  });

  if (
    duplicatePokemonIds.length > 0 ||
    duplicateMoveIds.length > 0 ||
    duplicateRankingIds.length > 0
  ) {
    throw new CatalogIdentityError(diagnostics);
  }

  return Object.freeze({
    cpCap,
    formatId,
    dataVersion: gameMaster.timestamp,
    entries: Object.freeze(entries),
    diagnostics,
  });
}
