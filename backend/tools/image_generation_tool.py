"""Optional OpenAI-compatible Images API tool for text/agent models."""

from __future__ import annotations

from dataclasses import asdict, replace
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

from backend.config import LLMSettings, get_image_generation_settings
from backend.llm.errors import classify_llm_error
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.openai_errors import _clean_error_message
from backend.permissions.context import ToolExecutionContext
from backend.secret_redaction import redact_secrets
from backend.tools.base import (
    TOOL_SIDE_EFFECT_EXTERNAL,
    BaseTool,
    PermissionLevel,
    ToolResult,
    ToolSchema,
)
from backend.tools.contracts import ToolSpec


class GenerateImageTool(BaseTool):
    """Generate an image through an OpenAI-compatible Images API."""

    name = "generate_image"
    description = Path(__file__).with_name("source-imagegen_description.md").read_text()
    permission = PermissionLevel.AUTO
    read_only = False
    open_world = True
    always_load = True
    mutates_workspace = True
    requires_execution_environment = True
    workspace_path_fields = ("referenced_image_paths", "input_images", "output_path")
    mutates_external_state = True
    side_effect_kind = TOOL_SIDE_EFFECT_EXTERNAL
    idempotent = False
    timeout_seconds = 180.0
    result_kind = "image_generation"
    activity_kind = "imageGeneration"
    display_label = "Generate image"

    @staticmethod
    def _provider_for_context(context: ToolExecutionContext | None) -> str | None:
        if context is None:
            return None
        metadata = context.metadata if isinstance(context.metadata, dict) else {}
        snapshot = context.model_execution
        if snapshot is not None:
            provider = snapshot.provider.strip().lower()
            return provider if provider in {"openai", "anthropic", "custom"} else None
        candidates = []
        candidates.append(metadata.get("provider"))
        llm_settings = getattr(getattr(context, "llm", None), "_settings", None)
        candidates.append(getattr(llm_settings, "provider", None))
        for candidate in candidates:
            provider = str(candidate or "").strip().lower()
            if provider in {"openai", "anthropic", "custom"}:
                return provider
        return None

    def _settings_for_context(
        self,
        context: ToolExecutionContext | None = None,
        *,
        model_override: str | None = None,
        api_key_override: str | None = None,
    ) -> dict[str, Any]:
        provider = self._provider_for_context(context)
        if context is not None and provider is None:
            return {
                "enabled": False,
                "provider": "",
                "reason": (
                    "The active runtime provider has no explicit MiniCode image "
                    "channel; refusing to borrow another provider's credentials."
                ),
            }
        snapshot = context.model_execution if context is not None else None
        if snapshot is None:
            return get_image_generation_settings(provider, model_override=model_override, api_key_override=api_key_override)
        stack = snapshot.config.config_layer_stack
        settings_data = (
            stack.effective_config() if stack is not None
            else {"llm": {"provider": provider, provider: {
                **asdict(snapshot.config.llm),
                "default_headers": dict(snapshot.config.llm.default_headers),
            }}}
        )
        return get_image_generation_settings(provider, settings_data=settings_data,
            model_override=model_override, api_key_override=api_key_override)

    def get_spec(self) -> ToolSpec:
        return ToolSpec(
            name=self.name,
            capability="image.generate",
            toolset="core",
            exposure="core",
            always_load=True,
            required_args=("prompt",),
        )

    def _source_schema(self, gif_enabled: bool) -> ToolSchema:
        # Source tool.rs:707 uses Schemars then the tools JsonSchema subset.
        # Unsupported min/max/default metadata is not part of that serialized subset.
        properties = {
            "prompt": {"type": "string"},
            "transparent_background": {"type": "boolean",
                "description": "Whether the output should have a transparent background. Defaults to false."},
            "referenced_image_paths": {"type": ["array", "null"], "items": {"type": "string"}},
            "num_last_images_to_include": {"type": ["integer", "null"]},
        }
        if gif_enabled:
            properties["gif"] = {"type": ["object", "null"],
                "description": "Set this to create a simple looping GIF with 2–16 frames. Use {} for defaults.",
                "properties": {
                    "frame_count": {"type": ["integer", "null"], "description": "Number of frames (2–16). Defaults to 9."},
                    "frame_duration_ms": {"type": ["integer", "null"], "description": "Duration of each frame in milliseconds (20–2000). Defaults to 200."},
                }}
        from backend.tools.base import default_namespace_description
        description = self.description
        if gif_enabled:
            description += "\n" + Path(__file__).with_name("source-imagegen_gif_description.md").read_text()
        return ToolSchema(name=self.name, description=description, namespace="image_gen",
            namespace_tool_name="imagegen", namespace_description=default_namespace_description("image_gen"),
            parameters={"type": "object", "properties": properties, "required": ["prompt"], "additionalProperties": False},
            output_schema={"type": "object", "properties": {"image_url": {"type": "string"}, "output_hint": {"type": "string"}},
                "required": ["image_url"], "additionalProperties": False})

    def get_schema(self) -> ToolSchema:
        return self._source_schema(False)

    def model_schema(self) -> ToolSchema:
        return self._source_schema(False)

    def get_execution_schema(self) -> ToolSchema:
        return self._source_schema(True)

    def model_schema_for_policy(self, policy) -> ToolSchema:
        return self._source_schema(policy.imagegen_gif_enabled)

    def model_description_for_policy(self, policy) -> str:
        return self._source_schema(policy.imagegen_gif_enabled).description

    async def _emit_progress(
        self,
        context: ToolExecutionContext | None,
        *,
        progress_id: str,
        status: str,
        message: str,
        detail: str = "",
        count: int | None = None,
    ) -> None:
        emitter = getattr(context, "emit_event", None) if context is not None else None
        if not callable(emitter):
            return
        tool_call_id = str(context.tool_call_id or "").strip()
        payload: dict[str, Any] = {
            "id": progress_id,
            "stage": "image_generation",
            "phase": "image_generation",
            "status": status,
            "message": message,
            "label": "图像生成",
            "summary": message,
            "visibility": "timeline",
            "tool_name": self.name,
            "ephemeral": status == "running",
        }
        if detail:
            payload["detail"] = detail
        if count is not None:
            payload["count"] = max(0, int(count))
        if tool_call_id:
            payload["tool_call_id"] = tool_call_id
            payload["step_id"] = tool_call_id
        await emitter("agent.progress", payload)

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        from backend.agent.model_execution import ModelExecutionSnapshot
        from backend.tools.native_image_generation import image_generation_available
        snapshot = context.model_execution if context is not None else None
        native = isinstance(snapshot, ModelExecutionSnapshot)
        prompt = str(args.get("prompt") or "")
        if not native:
            prompt = prompt.strip()
        if not prompt:
            return ToolResult(
                content="Image generation failed: prompt must be a non-empty string.",
                is_error=True,
                result_kind=self.result_kind,
                error_kind="validation_error",
                user_summary="图像生成提示词不能为空。",
                developer_detail="prompt must be a non-empty string",
                recoverable=False,
                projection="error",
            )
        if native and not image_generation_available(snapshot.config, snapshot.model_info, snapshot.model_runtime, snapshot.provider):
            return ToolResult(content="Image generation is unavailable in this session.", is_error=True,
                result_kind=self.result_kind, error_kind="configuration_error")
        explicit_base_url = str(args.get("api_base_url") or "").strip()
        if native:
            active = snapshot.config.llm
            settings = {"enabled": True, "provider": snapshot.provider, "model": "gpt-image-2"}
        elif explicit_base_url:
            parsed_url = urlsplit(explicit_base_url)
            for endpoint in ("/images/generations", "/images/edits"):
                if parsed_url.path.rstrip("/").endswith(endpoint):
                    base_path = parsed_url.path.rstrip("/").removesuffix(endpoint) or "/"
                    explicit_base_url = urlunsplit(parsed_url._replace(path=base_path))
                    break
            active_settings = context.model_execution.config.llm if context is not None and context.model_execution is not None else None
            settings = {
                "enabled": True,
                "provider": "custom",
                "base_url": explicit_base_url,
                "api_key": str(args.get("api_key") or ""),
                "model": str(args.get("model") or "gpt-image-2"),
                "proxy_mode": active_settings.proxy_mode if active_settings is not None else "inherit",
                "default_headers": (),
                "auth_header": bool(args.get("api_key")),
                "size": "auto",
                "quality": "auto",
            }
        else:
            settings = self._settings_for_context(context,
                model_override=str(args["model"]) if args.get("model") else None,
                api_key_override=str(args["api_key"]) if args.get("api_key") else None)
        metadata = context.metadata if context is not None else {}
        turn_context = (
            context.run_context.llm_turn_context
            if context is not None and context.run_context is not None else None
        )
        tool_call_id = str(
            getattr(context, "tool_call_id", "") or ""
        ).strip()
        progress_id = f"image-generation:{tool_call_id or uuid4().hex[:16]}"

        if not settings.get("enabled"):
            reason = redact_secrets(str(settings.get("reason") or "Image generation is not configured."))[:400]
            await self._emit_progress(
                context,
                progress_id=progress_id,
                status="failed",
                message="图像生成失败",
                detail=reason,
            )
            return ToolResult(
                content=f"Image generation is unavailable: {reason}",
                is_error=True,
                result_kind=self.result_kind,
                provider=str(settings.get("provider") or "image"),
                provider_error_type="configuration",
                error_kind="configuration_error",
                user_summary="当前没有可用的图像生成接口。",
                developer_detail=reason,
                recoverable=False,
                projection="error",
                model_observation=(
                    "No usable image API was available for this request. Use a suitable "
                    "user-provided API or another available workflow; do not claim an image was generated."
                ),
            )

        adapter = OpenAIAdapter(replace(active, model="gpt-image-2", image_model="gpt-image-2", image_size="auto", image_quality="auto"),
            network_policy=getattr(snapshot.llm, "_application_network", snapshot.config.application_network_policy),
            request_auth=getattr(snapshot.llm, "_provider_request_auth", None)) if native else OpenAIAdapter(
            LLMSettings(
                api_key=str(settings["api_key"]),
                provider=str(settings.get("provider") or "custom"),
                base_url=str(settings["base_url"]),
                model=str(settings["model"]),
                wire_api="chat",
                proxy_mode=str(settings.get("proxy_mode") or "inherit"),
                default_headers=tuple(settings.get("default_headers") or ()),
                auth_header=bool(settings.get("auth_header", False)),
                image_size=str(settings.get("size") or "1024x1024"),
                image_quality=str(settings.get("quality") or ""),
            )
        )
        try:
            from pathlib import Path
            from backend.tools.image_generation_io import (
                detect_generated_image_format,
                image_generation_output_hint,
                prepare_image_output,
                read_recent_images,
                read_reference_images_with_identities,
                save_default_generated_image,
                save_image_output,
            )

            gif_options = args.get("gif")
            if gif_options is not None:
                if not isinstance(gif_options, dict):
                    raise ValueError("gif must be an object with optional frame_count and frame_duration_ms")
                if context is not None and context.model_execution is not None:
                    flags = getattr(getattr(context.model_execution, "config", None), "feature_flags", None)
                    if flags is not None and callable(getattr(flags, "enabled", None)):
                        if not flags.enabled("image_generation_animation", True):
                            raise ValueError("GIF output is unavailable in this session.")
                if native:
                    # GifOptions deserializes optional u32 values and ignores other keys.
                    gif_options = {key: gif_options[key] for key in ("frame_count", "frame_duration_ms") if key in gif_options}
                    for key, value in gif_options.items():
                        if value is not None and (isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 2**32 - 1):
                            raise ValueError(f"{key} must be an unsigned 32-bit integer")
            reference_paths = (args.get("referenced_image_paths") or []) if native else args.get("input_images", [])
            if native and len(reference_paths) > 5:
                raise ValueError("`referenced_image_paths` must contain at most 5 paths")
            recent_count = args.get("num_last_images_to_include")
            output_path = args.get("output_path")
            save_error = ""
            saved_path: str | None = None
            saved_dir: str | None = None
            input_image_identities: list[dict[str, str]] = []
            response_meta: dict[str, Any] = {}
            if reference_paths and recent_count is not None:
                raise ValueError("provide only one of `referenced_image_paths` or `num_last_images_to_include`")
            if recent_count is not None and (not isinstance(recent_count, int) or isinstance(recent_count, bool) or not 1 <= recent_count <= 5):
                raise ValueError("`num_last_images_to_include` must be between 1 and 5")
            if (reference_paths or recent_count is not None or output_path) and context is None:
                raise ValueError("Image file inputs and outputs require an accepted execution context.")
            if output_path:
                await prepare_image_output(output_path, context)
            if reference_paths:
                input_images, input_image_identities = await read_reference_images_with_identities(reference_paths, context)
            elif recent_count is not None:
                input_images = await read_recent_images(context, recent_count)
            else:
                input_images = None
        except (ValueError, PermissionError, FileExistsError, FileNotFoundError, OSError) as input_exc:
            await adapter.aclose()
            detail = redact_secrets(_clean_error_message(input_exc) or str(input_exc)).strip()[:400]
            detail = detail or "Invalid image generation input."
            is_perm = isinstance(input_exc, PermissionError)
            await self._emit_progress(
                context,
                progress_id=progress_id,
                status="failed",
                message="图像生成参数无效",
                detail=detail,
            )
            return ToolResult(
                content=f"Image generation failed: {detail}",
                is_error=True,
                result_kind=self.result_kind,
                provider=str(settings.get("provider") or "image"),
                provider_error_type="permission" if is_perm else "invalid_request",
                error_kind="permission_error" if is_perm else "validation_error",
                user_summary="图像生成输入校验失败。",
                developer_detail=detail,
                recoverable=False,
                projection="error",
                runtime_metadata={
                    "image_generation": {
                        "status": "failed",
                        "revisedPrompt": prompt or None,
                        "result": "",
                        "transparentBackground": None,
                        "failure": None,
                        "savedPath": None,
                        "inputImages": [],
                        "generationId": None,
                    }
                },
            )

        try:
            await self._emit_progress(context, progress_id=progress_id, status="running",
                message="正在生成图像", detail="正在发送图像请求")
            generate_kwargs: dict[str, Any] = {
                "size": str(args.get("size") or settings.get("size") or "1024x1024"),
                "quality": str(args.get("quality") or settings.get("quality") or ""),
                "input_images": input_images,
                "background": "transparent" if args.get("transparent_background") is True else None,
                "metadata": metadata,
                "turn_context": turn_context,
            }
            if gif_options is not None:
                generate_kwargs["gif"] = gif_options
            if isinstance(adapter, OpenAIAdapter):
                generate_kwargs["response_meta_sink"] = response_meta
            if native:
                from backend.tools.native_image_generation import native_image_request
                images = await native_image_request(adapter, prompt, input_images=input_images,
                    transparent_background=args.get("transparent_background") is True, gif=gif_options,
                    context=context, response_meta_sink=response_meta)
            else:
                images = await adapter.generate_images(prompt, **generate_kwargs)
            if not images or not isinstance(images[0], (tuple, list)) or len(images[0]) < 2 or not images[0][0]:
                raise ValueError("image generation returned no image data")
            primary_b64, primary_media_type = images[0]
            _fmt_ext, detected_mime = detect_generated_image_format(primary_b64)
            if detected_mime == "image/gif" and primary_media_type != "image/gif":
                primary_media_type = "image/gif"
                images = [(primary_b64, primary_media_type), *images[1:]]
            if output_path:
                try:
                    saved_path = await save_image_output(output_path, primary_b64, context)
                    saved_dir = str(Path(saved_path).parent)
                except Exception as save_exc:
                    # The generation succeeded even when the requested file
                    # write collided; keep the result and the user's file.
                    save_error = (redact_secrets(_clean_error_message(save_exc) or str(save_exc)).strip()[:400]
                        or "the image file could not be saved")
            elif context is not None:
                raw_save_root = metadata.get("image_save_root") if isinstance(metadata, dict) else None
                save_root_path = Path(str(raw_save_root)).expanduser() if isinstance(raw_save_root, str) and raw_save_root.strip() else None
                session_id = str(getattr(context, "conversation_id", "") or "session").strip() or "session"
                effective_call_id = tool_call_id or uuid4().hex[:16]
                default_saved = await save_default_generated_image(
                    primary_b64,
                    context,
                    session_id=session_id,
                    call_id=effective_call_id,
                    save_root=save_root_path,
                )
                if default_saved is not None:
                    saved_dir, saved_path = default_saved
        except Exception as exc:
            classification = classify_llm_error(exc)
            detail = redact_secrets(_clean_error_message(exc) or str(exc)).strip()[:400]
            detail = detail or "Provider image request failed."
            usage_failure: dict[str, Any] | None = None
            raw_limit_id = str(getattr(exc, "limit_id", "") or "").strip()
            if classification.provider_error_type == "rate_limit" and raw_limit_id in {"image_gen", "imagegen_premium"}:
                raw_resets = getattr(exc, "resets_at", None)
                usage_failure = {
                    "type": "usageLimitExceeded",
                    "limitId": raw_limit_id,
                    "resetsAt": int(raw_resets) if isinstance(raw_resets, (int, float)) and not isinstance(raw_resets, bool) else None,
                }
            await self._emit_progress(
                context,
                progress_id=progress_id,
                status="failed",
                message="图像生成失败",
                detail=detail,
            )
            return ToolResult(
                content=f"Image generation failed: {detail}",
                is_error=True,
                result_kind=self.result_kind,
                provider=str(settings.get("provider") or "image"),
                provider_error_type=classification.provider_error_type,
                error_kind=classification.error_type,
                user_summary="图像生成失败。",
                developer_detail=detail,
                recoverable=classification.retryable,
                projection="error",
                runtime_metadata={
                    "image_generation": {
                        "status": "failed",
                        "revisedPrompt": prompt or None,
                        "result": "",
                        "transparentBackground": None,
                        "failure": usage_failure,
                        "savedPath": None,
                        "inputImages": [],
                        "generationId": None,
                        **({"imagegenRequestId": response_meta["imagegen_request_id"]} if response_meta.get("imagegen_request_id") else {}),
                    }
                },
                model_observation=(
                    "Image generation failed. Do not claim success. Tell the user whether "
                    "retrying is appropriate based on the error."
                ),
            )
        finally:
            await adapter.aclose()

        output_hint = (
            image_generation_output_hint(saved_dir, saved_path)
            if saved_dir and saved_path and not save_error
            else None
        )
        file_id: str | None = None
        if (
            context is not None
            and getattr(context, "artifact_store", None) is not None
            and getattr(context, "result_sink", None) is None
        ):
            try:
                from backend.tools.base import artifact_owner_workspace_root

                file_id = context.artifact_store.save(
                    primary_b64,
                    source=self.name,
                    type="image",
                    media_type=primary_media_type,
                    conversation_id=context.conversation_id,
                    workspace_root=artifact_owner_workspace_root(context),
                )
            except Exception:
                file_id = None
        resp_bg = response_meta.get("background")
        if resp_bg == "transparent":
            transparent_bg: bool | None = True
        elif resp_bg == "opaque":
            transparent_bg = False
        elif not native and args.get("transparent_background") is True:
            transparent_bg = True
        elif not native and args.get("transparent_background") is False:
            transparent_bg = False
        else:
            transparent_bg = None
        revised_prompt = response_meta.get("revised_prompt") or prompt or None
        generation_id = response_meta.get("generation_id")
        code_mode_result: dict[str, Any] = {
            "image_url": f"data:{primary_media_type};base64,{primary_b64}",
        }
        if output_hint:
            code_mode_result["output_hint"] = output_hint
        image_generation_meta: dict[str, Any] = {
            "status": "completed",
            "revisedPrompt": revised_prompt,
            **({"fileId": file_id} if file_id else {"result": primary_b64}),
            "transparentBackground": transparent_bg,
            "failure": None,
            "savedPath": saved_path,
            "inputImages": input_image_identities,
            "generationId": generation_id,
        }
        if response_meta.get("imagegen_request_id"):
            image_generation_meta["imagegenRequestId"] = response_meta["imagegen_request_id"]

        await self._emit_progress(
            context,
            progress_id=progress_id,
            status="completed",
            message="图像生成完成",
            detail=(f"已生成 {len(images)} 张图片" if not save_error
                else f"已生成 {len(images)} 张图片，但保存到目标路径失败：{save_error}"),
            count=len(images),
        )
        return ToolResult(
            content=(
                f"Generated {len(images)} validated image(s). "
                + ("Use generatedImage(result) to display the selected image."
                   if context is not None and context.result_sink is not None
                   else "The host attached the image artifact to this assistant turn.")
                + (f" Saved image to {output_path}." if output_path and not save_error
                   else f" The image file could not be saved to {output_path} ({save_error}); the original file was left unchanged and the generated image is still attached." if save_error
                   else (f"\n{output_hint}" if output_hint else ""))
            ),
            images=[
                {"data": image_data, "media_type": media_type}
                for image_data, media_type in images
            ],
            artifact_id=file_id,
            artifact_kind="image" if file_id else None,
            artifact_media_type=primary_media_type if file_id else None,
            result_kind=self.result_kind,
            display_summary=f"Generated {len(images)} image(s)",
            provider=str(settings.get("provider") or "image"),
            status="partial" if save_error else "success",
            recoverable=True,
            user_summary="图像已生成，但无法保存到指定路径；原文件保持不变。" if save_error else None,
            developer_detail=save_error or None,
            runtime_metadata={
                "code_mode_result": code_mode_result,
                "image_generation": image_generation_meta,
            },
        )
