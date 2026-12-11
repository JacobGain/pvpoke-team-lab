// The active bundle is pinned independently of upstream's production/preview switch.
export const ACTIVE_SEASON = {
  number: 29,
  title: "Daydream Destinations",
  upstreamBranch: "master",
  upstreamCommit: "1f32c43c31d7beb7c88889c9f1bd7504921d6a80",
} as const;

// Keep the outgoing pin when advancing upstream so roster changes are reproducible.
export const UPSTREAM_COMPARISON_COMMIT = "5d4008db9147b78bfb744ea8e51341347890a0b7";
