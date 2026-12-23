// The active bundle is pinned independently of upstream's production/preview switch.
export const ACTIVE_SEASON = {
  number: 29,
  title: "Daydream Destinations",
  upstreamBranch: "master",
  upstreamCommit: "0af1aa7832c1ac5b26343037ade2a4fbe7194fbb",
} as const;

// Keep the outgoing pin when advancing upstream so roster changes are reproducible.
export const UPSTREAM_COMPARISON_COMMIT = "175bbf4794ca925842c0f65d02f71ffd24e22a1d";
