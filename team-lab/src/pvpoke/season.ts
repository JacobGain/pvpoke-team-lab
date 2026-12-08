// The active bundle is pinned independently of upstream's production/preview switch.
export const ACTIVE_SEASON = {
  number: 29,
  title: "Daydream Destinations",
  upstreamBranch: "master",
  upstreamCommit: "5d4008db9147b78bfb744ea8e51341347890a0b7",
} as const;

// Keep the outgoing pin when advancing upstream so roster changes are reproducible.
export const UPSTREAM_COMPARISON_COMMIT = "a977965d47354ab67c060e4c5941a56e5d13c4f6";
