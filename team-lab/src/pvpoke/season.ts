// The active bundle is pinned independently of upstream's production/preview switch.
export const ACTIVE_SEASON = {
  number: 29,
  title: "Daydream Destinations",
  upstreamBranch: "master",
  upstreamCommit: "a977965d47354ab67c060e4c5941a56e5d13c4f6",
} as const;

// Keep the outgoing pin when advancing upstream so roster changes are reproducible.
export const UPSTREAM_COMPARISON_COMMIT = "797820327642f49deb8e9706492090ccac680bc7";
