# Third-Party Notices & Upstream Attribution

This project (`TIA-Portal_MCP` / `TIA-MCP-Gateway`) integrates or adapts design patterns, rulebooks, and offline engineering capabilities from the following open-source repositories. All bundled runtime binaries and adapted skills preserve their original licenses.

## 1. Bundled & Supported Upstreams

- **`tia-portal-mcp` (Upstream A, v1.4.1)**
  - Prebuilt HTTP MCP runtime (`upstreams/a/`) supporting Siemens TIA Portal V15–V21.1 with compact LAD generation.
- **`bulaofen0036-coder/TIA_Portal_Openness_MCP` (Upstream B, v2.7.11)** — MIT License
  - Repository: https://github.com/bulaofen0036-coder/TIA_Portal_Openness_MCP
  - Copyright (c) 2026 bulaofen0036-coder
  - Bundled in `upstreams/b/` (238 tools, V20/V21 dual runtimes, verified 19/19 PLCSIM Advanced V7.0 E2E).
- **`Czarnak/tia-portal-mcp` (Upstream C, v4.5.0+)** — MIT License
  - Repository: https://github.com/Czarnak/tia-portal-mcp
  - Copyright (c) 2026 Łukasz Czarnacki
  - Integrated as pluggable V21 upstream (`c`) with `--access-mode read-only` propagation and `bind_project` fallback.
- **`asckye/automation-engineering-workbench` (Optional Upstream W, v4.1.2+)** — MIT License
  - Repository: https://github.com/asckye/automation-engineering-workbench
  - Copyright (c) 2026 bulaofen0036-coder, Copyright (c) 2026 asckye
  - Direct continuation of `TIA_Portal_Openness_MCP`. Supported as optional pluggable upstream (`w`, V14 SP1–V21). Its offline semantic audit rules (`stateful-on-temp`, `state-machine-deadend`) and standard-DB absolute offset layout (`db_layout`) are re-implemented cleanly in zero-dependency Node.js (`gateway/lib/analyzer.js`).

## 2. Companion & Stitched Ecosystem Projects

- **`Czarnak/simaticml-decoder`** — MIT License
  - Repository: https://github.com/Czarnak/simaticml-decoder
  - Copyright (c) 2026 Łukasz Czarnacki
  - Inspired the zero-dependency SimaticML `FlgNet` XML → pseudo-SCL decoder (`d_analyze(action: "decode_xml")`) with `UId` traceability and explicit `unfoldedParts` warnings.
- **`Czarnak/totally-integrated-claude` (v4.6.1)** — MIT License
  - Repository: https://github.com/Czarnak/totally-integrated-claude
  - Copyright (c) 2026 Łukasz Czarnacki
  - Adapted into `skills/plc-code-analysis/SKILL.md` and `tia_code_review` MCP prompt.
- **`Czarnak/siemens-docs-mcp` (v0.2.0)** — MIT License
  - Repository: https://github.com/Czarnak/siemens-docs-mcp
  - Copyright (c) 2026 Łukasz Czarnacki
  - Companion live documentation MCP (`tia:<mapId>/<contentId>`, `iox:...`, `scope` search).
- **`renanlido/tia-harness` (v0.3.9)** — MIT License
  - Repository: https://github.com/renanlido/tia-harness
  - Copyright (c) 2026 Renan Oliveira
  - Adapted into `d_analyze(action: "cpu_select" | "validate_spec")`, `skills/tia-cpu-and-spec/SKILL.md`, `tia_handoff_deploy` MCP prompt, and the G5 F-Safety block overwrite guard (`allow_safety_overwrite`).
- **`BetterTIA/watch`** — MIT License
  - Repository: https://github.com/BetterTIA/watch
  - Copyright (c) 2026 HonzaT
  - Inspired the IPv4 online/download allowlist guard (`allowedOnlineTargets` / `D_ALLOWED_ONLINE_TARGETS`) and online snapshot safety notes in `skills/tia-cpu-and-spec/SKILL.md`.
- **`Sparkz400/TIA_MCP` (v0.9.0)** — Apache License 2.0
  - Repository: https://github.com/Sparkz400/TIA_MCP
  - Inspired the offline multi-file call graph and transitive change-impact analysis (`d_analyze(action: "impact")`).
- **`MIGO-OvO/plc-skill`** — MIT License
  - Repository: https://github.com/MIGO-OvO/plc-skill
  - Bundled in `skills/plc-skill/`.
- **`siemens/tia-portal-ai-extensions`** — MIT License
  - Repository: https://github.com/siemens/tia-portal-ai-extensions
  - Official V21 Openness guidelines referenced in `skills/siemens-v20-ops/SKILL.md`.
