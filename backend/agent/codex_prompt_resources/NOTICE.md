Official OpenAI Codex prompt resources copied from https://github.com/openai/codex.

Source revision verified on 2026-12-08: `37103d7f01e82162472c6fba7b4088d5a1303321`.
Originally imported from `822e58cc3d666166c7446c5b1ea2e52f5d09594c` (2026-10-06);
all 12 decoded model templates and the listed Markdown resources were compared
with immutable git blobs at the verified revision.

Source: `codex-rs/models-manager/prompt.md` and `models.json`.
`multi-agent-mode.json` preserves the bundled mode strings from `codex-rs/prompts/src/model_messages/multi_agent.rs` and any catalog mode overrides. Ultra selection follows `ModelInfo::resolve_reasoning_effort` and the source's proactive mode selection; it is retained locally while the ordinary inference request uses the model-owned wire effort.
`prompt.md` is copied byte for byte. Catalog instruction templates are preserved verbatim after JSON decoding.
This revision supplies literal templates; the old `instructions_variables` personality fields are no longer present.

Selection follows `codex-rs/prompts/src/model_instructions.rs::render_model_instructions`; unknown-model fallback and explicit personality disabling follow `codex-rs/models-manager/src/model_info.rs`.

Copyright OpenAI. Licensed under the Apache License, Version 2.0; see LICENSE.txt.

`realtime-backend.md` preserves
`codex-rs/prompts/templates/realtime/backend_prompt.md` byte for byte at the same
revision. Realtime startup/end contextual fragments follow the public
`codex-rs/core/src/context/realtime_*instructions.rs` consumers; explicit
configuration, a request prompt and an explicit null retain Source precedence.

`collaboration-plan.md` and `collaboration-default.md` preserve the source files
`codex-rs/collaboration-mode-templates/templates/plan.md` and `default.md` byte for byte.
Their developer-role injection follows
`codex-rs/core/src/context/world_state/collaboration_mode.rs`.
Rendering preserves `request_user_input` verbatim. Permissions precede
collaboration-mode fragments as in `core/src/context/world_state/mod.rs`.

`persistent_mode.md` is the unmodified `codex-rs/prompts/templates/persistent_mode.md`
from that revision (SHA-256 `03ff9da48abb85425514c42dad1b742312bc7e2d978d2941e9d2fd90560c2a27`).
The Python adaptation in `persistent_mode_world_state.py` and `context.py`
follows `core/src/context/world_state/{persistent_mode,mod}.rs` for developer
fragments and retained history, `core/src/session/{step_settings,world_state}.rs`
for captured model and root capabilities, `features/src/lib.rs` for effort
selection and `prompts/src/model_messages.rs` for catalog overrides.

`compact-prompt.md` and `compact-summary-prefix.md` preserve the source
`prompts/templates/compact/prompt.md` and `summary_prefix.md` bytes, including LF
line endings. The compact-prompt SHA-256 is
`ab0c334d4faca17e3afbb9b16967c1b2fdcc7242a9a0880af57949fa236d6d07`.

`desktop-review-guidelines.md` preserves the decoded `M` prompt from installed
Codex desktop `26.1007.2314.0`, `webview/assets/code-review-aae677399d79.js`
(asset SHA-256 `bee20a5cfea1d5fa4f628cfeb6fcad9b74d50ae47604d4130a591a832ea80119`).
It belongs to the ordinary Markdown review turn path, independently of the
Rust `ReviewTask` JSON rubric.

`desktop-thread-coordination.md` is the literal assembled non-WSL result of
`rJ({threadToolsEnabled: true, isWslConnection: false})` in installed desktop
`app.asar/.vite/build/early-bootstrap-404-dd4d5648f2632cdc.js` (2026-12-08).
Asset SHA-256: `a642b7494b4662b54a41e4370003d87ae9c4c0690bbc8229fb569fbd9548ba4e`.
The `rz` base section starts at UTF-8 byte 616167. Source `rJ` joins it with
`wait_threads`, `create_thread`, and multi-agent guidance using single spaces,
then includes it in `<app-context>`. MiniCode adapts the source host capability
gate to its admitted desktop MCP tools; ordinary third-party leaf names and
policy-hidden tools do not establish that capability. WSL-specific desktop
fallback and instructionOverrides are not inferred from server names.

MCP namespace descriptions follow `codex-mcp/src/rmcp_client.rs`'s regular and
Apps conversion and `core/src/tools/handlers/mcp.rs::create_tool_spec` at the
verified revision. They belong to tool namespace/search/Code Mode metadata,
not an additional hand-written developer instruction block. The previous
`tool_runtime_context` generator is removed; typed old history is retained on
disk while its retired guidance is omitted from new provider projections.

Agent Plugin namespace descriptions follow
`core/src/tools/handlers/mcp.rs::effective_namespace_description` at the same
revision: truncate to 1,000 UTF-8 bytes at a character boundary before trimming,
for both namespace and search consumers. The format flag comes from the loaded
plugin manifest and is captured with the admitted server contract; ordinary
MCP servers, including legacy plugins, retain the ordinary namespace behavior.
Agent Plugin model-visible tool descriptions also follow
`tools/src/mcp_tool.rs::parse_agent_plugin_mcp_tool`: truncate to 1,000 UTF-8
bytes without trimming. Search text and approval metadata retain the original
admitted description, as in `build_mcp_search_text`. Direct tools, deferred
search results and Code Mode all consume the same model description.

MCP plugin membership notes follow
`codex-mcp/src/rmcp_client.rs::add_plugin_provenance_to_tool` at the same
revision. Complete captured plugin display names remain search metadata while
the appended note reserves its ending within 1,024 UTF-8 bytes and retains
whole names. Apps membership uses the captured connector ID, falling back to
server membership only when that ID is absent; ordinary MCP uses its admitted
installed server attribution. Descriptions, approval metadata and model
projection consume that same retained result, before Agent Plugin byte limits.
Raw listing definitions and execution arguments are unchanged.

`backend/mcp/codex_json_schema.py` ports `tools/src/json_schema.rs` and
`tools/src/json_schema/{types,compaction,traversal}.rs` at the verified revision.
Model parameters follow root properties insertion, schema sanitization,
reachable root-definition pruning, the ordered 5,000-byte best-effort compaction
passes, and the limited serialized `JsonSchema` representation. Byte accounting
uses compact UTF-8 JSON after projection; ignored metadata and unreachable
definitions do not count. Traversal leaves enum instance data intact. The
existing Pydantic Core Rust JSON encoder supplies compact JSON byte measurement.

Agent Plugin model parameters then follow
`tools/src/responses_api.rs::agent_plugin_mcp_tool_to_responses_api_tool`: measure
the renamed `ResponsesApiTool` (name, description, strict, parameters), excluding
the type discriminator, namespace wrapper, and output schema. More than 8,000
bytes replaces parameters with an open object. Ordinary/legacy MCP retains
the shared best-effort normalization without that final fallback. The immutable
admitted input schema remains the execution and approval contract. Failed
conversion skips the individual tool, following the `Err`/`continue` consumer
in `core/src/mcp_tool_exposure.rs::append_mcp_tools`.

Agent Plugin exposure follows the separate full-spec 8,000-byte and aggregate
64,000-byte budgets in `core/src/mcp_tool_exposure.rs::append_mcp_tools`. Each
handler's single-tool namespace is measured before merging namespaces or adding
search/Code Mode metadata; both type discriminators and the namespace description
count. Raw tool identity order is retained, ordinary MCP is uncharged, and an
over-budget item consumes no aggregate budget. Hidden handlers retain their raw
execution contract and dispatch registration while direct exposure, deferred
search, Code Mode and parallel support omit them. Catalog republication and
server removal calculate the budget again without changing admitted owner forks.

Ordinary MCP's admitted `tool_input_schema_max_bytes` overrides the shared
5,000-byte best-effort model projection threshold. Discovery and execution
validation keep their original schema; Agent Plugin conversion ignores this
ordinary server setting. `tools/src/responses_api.rs` keeps the budget as skipped
schema metadata, and `tools/src/code_mode.rs` uses the largest of the 16,000-byte
default, Code Mode limit and ordinary MCP limit when rendering declarations.
MiniCode carries this value inside its existing local namespace metadata;
provider JSON and deferred HTTP search results omit it. Nested Code Mode search
renders the admitted runtime definition with its retained budget, following
`core/src/tools/handlers/tool_search.rs::search_code_mode`. Reconfiguration
derives a new model projection while already-admitted owner forks keep theirs.
The budget is publication metadata, excluded from the live connection identity
in `codex-mcp/src/server.rs`; changing it keeps the existing stdio/HTTP client.

Apps metadata extraction and namespace/name/title conversion follow
`rmcp-client/src/rmcp_client.rs::list_tools_with_connector_ids`,
`codex-mcp/src/rmcp_client.rs::tool_info_from_listed_tool`,
`codex-mcp/src/codex_apps.rs`, and `utils/plugins/src/mcp_connector.rs`
at the same pinned revision. Only the five source-listed reserved connector
metadata keys are removed from ordinary MCP's model metadata; raw protocol
catalogs remain separate. Apps policy and installed runtime consumers use the
normalized top-level tool title, retaining raw tool names for policy lookup
and protocol calls. Callable collision identities, prefix handling, trailing
namespace delimiter hashing, concatenated-part uniqueness and 128-byte limits
follow `codex-mcp/src/tools.rs`. The Responses name sanitizer also follows
`codex-mcp/src/mcp/mod.rs`, including hyphen and empty-name behavior.
Metadata extraction, title normalization and search text use Rust Unicode
White_Space, preserving U+001C through U+001F rather than Python's broader
whitespace set. Source test vectors and actual stdio-to-provider request chains
cover this port. The original name/title/namespace normalization functions and
metadata string extractor have been compiled with minimal data carriers and
compared directly; a differential run of the full source runtime remains
unperformed.

Previous-model compaction fallback's necessary provider gate follows
`core/src/compact_model_fallback.rs::should_retry_with_current_model` and
`model-provider-info/src/lib.rs::ModelProviderInfo::is_openai` at the same
revision. Both local and native compact consumers reuse the captured
`LLMSettings.is_openai_provider()` projection of the exact configured provider
name (`OpenAI`); provider IDs, endpoints and compact capabilities do not replace
that check. The complete source fallback remains unclosed: the shared cached
`AuthManager` consumer, Cyber program equality and typed source-error ownership
require their real production owners. Actual localhost failure/fallback and
durable snapshot/cold-request chains cover the provider gate independently.

Manual compaction environment ownership follows
`core/src/tasks/compact.rs::CompactTask::run` and
`core/src/session/mod.rs::capture_step_context_inner` at revision
`37103d7f01e82162472c6fba7b4088d5a1303321`. The admitted store/thread runtime
supplies the existing `ThreadEnvironments` snapshot to the real compaction
operation's `RunContext`. The transaction clone rebinds this process-local
authority after decoding durable history, and uses the existing environment
context refresh for the source task's `new_window=true` preparation. No controller
OS, shell or project fallback replaces an empty captured environment. The real
operation releases the snapshot after request, commit and projection consumers
finish; cancelling only its WebSocket waiter does not release it early.

The opaque-only fallback context insertion follows
`core/src/compact.rs::insert_initial_context_before_last_real_user_or_summary`:
canonical context precedes the last compaction item. Composite provider-native
windows, complete initial-context installation, retained output classification
and full World State metadata remain unclosed. Generic environment guidance
uses the source `include_environment_context && Feature::DeferredExecutor` gate
in `core/src/session/world_state.rs`; `DeferredExecutor` defaults to false in
`features/src/lib.rs`. The lifecycle test fixture explicitly disables the two
source-supported environment context flags and retains its exact wire assertions;
real selected and empty environment owners are checked with default-on flags,
actual localhost HTTP, durable cold history and request/cancellation lifetimes.
The original environment rendering, fragment grouping and opaque-only insertion
functions have been compiled with minimal carriers; this is not a differential
run of the complete Rust Session, AuthManager or provider runtime.
Actual captured environment fields match the isolated source renderer inputs,
but the current XML still has a `system-reminder` wrapper, a `platform` element
and different filesystem formatting. These text and metadata differences remain
unclosed alongside complete initial-context installation.

Desktop catalog update for ChatGPT 26.1218.102019 (49173)

The bundled Codex CLI 0.180.0-alpha.5.1 contains the models-manager JSON.
The copy in backend/llm/source_models_catalog.json has SHA-256
46a084eb29fd60c0c70794695f30cf0a427f02622e5c5888001bd010de64d8cb (LF).
The context, admission, request and model-instructions tables project the
same 15 records. The source identifier desktop-49173 denotes the app build.
The earlier Git revisions above document the original imports.
