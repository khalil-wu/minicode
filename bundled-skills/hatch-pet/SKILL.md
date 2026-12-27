---
name: hatch-pet
description: Create, repair, validate and publish animated MiniCode pets from a concept or reference art, with nine standard animation rows and sixteen look directions.
---

# Hatch Pet

Create a complete v2 pet for MiniCode's Mini window. The final transparent PNG or WebP atlas is exactly 1536×2288, with eight columns, eleven rows and 192×208 cells. Preserve the user's intended style and the same pet identity across the full animation.

Read [the generation and QA workflow](references/hatch-workflow.md) before starting. It includes the row contract, reference grounding, deterministic processing commands, look-direction review, independent visual worker prompts and repair workflow. Read [the pet contract](references/codex-pet-contract.md) when inspecting an existing pet.

Use the runtime values returned when preparing Hatch Pet (`POST /api/pets/hatch/prepare` / `prepare_hatch_pet`: `runtime.python`, `runtime.pillow_version`, `runtime.skill_directory`, and `runtime.pet_directory`) as `PYTHON`, `SKILL_DIR`, and `PET_DIR`. When already installed in the local config directory, `SKILL_DIR` defaults to `${MINICODE_CONFIG_DIR:-$HOME/.minicode}/skills/.bundled/hatch-pet`. All work stays in the accepted conversation workspace. The workflow's shell examples use these values; translate shell syntax to PowerShell when that is the selected shell.

Use `generate_image` with `transparent_background: true` explicitly set for every base, row, cardinal, and repair request. Preserve each original output before deterministic extraction. If a generated image has no encoded alpha channel or lacks a transparent four-corner background, preserve it untouched and stop for user approval before requesting a replacement with `transparent_background: true`. Every row request supplies every listed `input_images`, including the same approved base image and its layout guide. Set a fresh `output_path` for each generated result so the deterministic scripts can consume the actual bytes. Do not replace missing generated rows with drawings or transforms from another state. Only the documented running-left mirror derivation is allowed.

After deterministic validation and independent visual QA pass, run `"$PYTHON" "$SKILL_DIR/scripts/publish_pet.py" --run-dir "$RUN_DIR"` (optionally passing `--pet-dir "$PET_DIR"`). This re-validates the atlas and QA evidence and atomically writes `spritesheet.webp` and `pet.json` into MiniCode's private pets folder (`${MINICODE_CONFIG_DIR:-$HOME/.minicode}/pets/<pet-id>/`). The desktop discovers custom pets on startup or when refreshed via Settings / `minicode:pets:refresh` (it does not watch the directory for live filesystem changes). Do not write into Codex's user folders or install cloud plugins. Keep the run's generated sources and review evidence available for later repair.
