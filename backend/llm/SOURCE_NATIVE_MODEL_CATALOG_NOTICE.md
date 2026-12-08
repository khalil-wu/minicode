# Native model catalog provenance

`source_models_catalog.json` is an unmodified byte copy of OpenAI Codex
`codex-rs/models-manager/models.json` at commit
`37103d7f01e82162472c6fba7b4088d5a1303321`.

SHA-256: `3daa693c554ad0f76456359f3358cbcde7b73e2ac8fd49bc8e3b67d160acff8f`.

OpenAI Codex, Copyright 2025 OpenAI. Distributed under Apache License 2.0.
The included license is `../agent/guardian/resources/LICENSE`.

The native `ModelsResponse` decoder selects the bundled fallback and preserves
model-owned prompts and tool metadata. Explicit provider catalogs remain
exclusive. Existing static `models.json` catalogs retain their own source.
