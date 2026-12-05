# Calendar Widget (`widgets/calendar.md`)

- Use for day, week, or month schedules; use `"mode":"wide"` for week and month calendars, regular width for day views.
- Keep time zones, all-day events, and overlapping blocks clearly labeled with semantic colors (`--viz-series-1..6`) and accessible keyboard selection (`aria-selected`, `aria-live="polite"`).
- Standalone asset helper: `<skill-dir>/assets/calendar.js` supplies deterministic grid generation (`buildMonthGrid`, `formatEventRange`).
