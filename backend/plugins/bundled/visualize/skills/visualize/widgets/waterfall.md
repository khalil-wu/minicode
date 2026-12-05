# Request Waterfall Widget (`widgets/waterfall.md`)

- Always use `"mode":"wide"` (up to 1,024px) for timed network or RPC span waterfalls.
- Align every span on a common millisecond timeline starting at `t = 0ms`, showing phase segments (DNS/connect/TLS/TTFB/download or queue/exec/flush), total duration in `.tabular-nums`, and status badges.
- Provide click/keyboard selection revealing exact start/end/duration metadata in one compact detail row.
