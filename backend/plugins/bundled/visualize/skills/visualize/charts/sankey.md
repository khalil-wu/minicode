# Sankey Diagrams (`sankey`)

- `spec`: `{ type: "sankey", stages: [s1, s2] | [s1, s2, s3] | [s1, s2, s3, s4], value, colorByColumn?: false }`.
- Each row represents a positive finite flow volume moving across the ordered `stages` tuple (2–4 stages).
- Ensure stage labels are unambiguous across columns and drop zero/negative flows before mounting.
