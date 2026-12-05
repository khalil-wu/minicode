---
name: aspnet-core
description: Build, review, refactor, or architect ASP.NET Core web applications using current official guidance for .NET web development. Use when working on Blazor Web Apps, Razor Pages, MVC, Minimal APIs, controller-based Web APIs, SignalR, gRPC, middleware, dependency injection, configuration, authentication, authorization, testing, performance, deployment, or ASP.NET Core upgrades.
---

# ASP.NET Core

> **Offline preview note:** Companion files under `scripts/`, `references/`, and `assets/` are bundled when the full skill package is installed into MiniCode.

## Overview

Choose the right ASP.NET Core application model, compose the host and request pipeline correctly, and implement features in the framework style Microsoft documents today.

Load the smallest set of references that fits the task. Do not load every reference by default.

## Workflow

1. Confirm the target framework, SDK, and current app model.
2. Open `references/stack-selection.md` (bundled after install) first for new apps or major refactors.
3. Open `references/program-and-pipeline.md` (bundled after install) next for `Program.cs`, DI, configuration, middleware, routing, logging, and static assets.
4. Open exactly one primary app-model reference:
   - `references/ui-blazor.md` (bundled after install)
   - `references/ui-razor-pages.md` (bundled after install)
   - `references/ui-mvc.md` (bundled after install)
   - `references/apis-minimal-and-controllers.md` (bundled after install)
5. Add cross-cutting references only as needed:
   - `references/data-state-and-services.md` (bundled after install)
   - `references/security-and-identity.md` (bundled after install)
   - `references/realtime-grpc-and-background-work.md` (bundled after install)
   - `references/testing-performance-and-operations.md` (bundled after install)
6. Open `references/versioning-and-upgrades.md` (bundled after install) before introducing new platform APIs into an older solution or when migrating between major versions.
7. Use `references/source-map.md` (bundled after install) when you need the Microsoft Learn section that corresponds to a task not already covered by the focused references.

## Default Operating Assumptions

- Prefer the latest stable ASP.NET Core and .NET unless the repository or user request pins an older target.
- As of March 2026, prefer .NET 10 / ASP.NET Core 10 for new production work. Treat ASP.NET Core 11 as preview unless the user explicitly asks for preview features.
- Prefer `WebApplicationBuilder` and `WebApplication`. Avoid older `Startup` and `WebHost` patterns unless the codebase already uses them or the task is migration.
- Prefer built-in DI, options/configuration, logging, ProblemDetails, OpenAPI, health checks, rate limiting, output caching, and Identity before adding third-party infrastructure.
- Keep feature slices cohesive so the page, component, endpoint, controller, validation, service, data access, and tests are easy to trace.
- Respect the existing app model. Do not rewrite Razor Pages to MVC or controllers to Minimal APIs without a clear reason.

## Reference Guide

- `references/_sections.md` (bundled after install): Quick index and reading order.
- `references/stack-selection.md` (bundled after install): Choose the right ASP.NET Core application model and template.
- `references/program-and-pipeline.md` (bundled after install): Structure `Program.cs`, services, middleware, routing, configuration, logging, and static assets.
- `references/ui-blazor.md` (bundled after install): Build Blazor Web Apps, choose render modes, and use components, forms, and JS interop correctly.
- `references/ui-razor-pages.md` (bundled after install): Build page-focused server-rendered apps with handlers, model binding, and conventions.
- `references/ui-mvc.md` (bundled after install): Build controller/view applications with clear separation of concerns.
- `references/apis-minimal-and-controllers.md` (bundled after install): Build HTTP APIs with Minimal APIs or controllers, including validation and response patterns.
- `references/data-state-and-services.md` (bundled after install): Use EF Core, `DbContext`, options, `IHttpClientFactory`, session, temp data, and app state responsibly.
- `references/security-and-identity.md` (bundled after install): Apply authentication, authorization, Identity, secrets, data protection, CORS, CSRF, and HTTPS guidance.
- `references/realtime-grpc-and-background-work.md` (bundled after install): Use SignalR, gRPC, and hosted services.
- `references/testing-performance-and-operations.md` (bundled after install): Add integration tests, browser tests, caching, compression, health checks, rate limits, and deployment concerns.
- `references/versioning-and-upgrades.md` (bundled after install): Handle target frameworks, breaking changes, obsolete APIs, and migrations.
- `references/source-map.md` (bundled after install): Map the official ASP.NET Core documentation tree to the references in this skill.

## Execution Notes

- When generating new code, start from the correct `dotnet new` template and keep the generated structure recognizable.
- When editing an existing solution, follow the solution's conventions first and use these references to avoid framework misuse or outdated patterns.
- When a task mentions "latest", verify the feature on Microsoft Learn or the ASP.NET Core docs repo before relying on memory.
