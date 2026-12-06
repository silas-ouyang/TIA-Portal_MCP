# Changelog / 版本演进日志

All notable milestones for **TIA-MCP-Gateway (`TIA-Protal_MCP`)** are documented here.
Note: The delivery folder & archive name `delivery/TIA-MCP-Gateway-D-v1.4.3/` (`TIA-MCP-Gateway-D-v1.4.3.zip`) is intentionally preserved so existing AI host MCP configs continue working without breaking path bindings or re-triggering TIA Openness authorization.

---

## [1.6.0] - 2026-12-06

### Added & Verified (Real TIA Portal V20 + PLCSIM Advanced V7.0 + Factory I/O)
- **TIA V20 × PLCSIM Advanced V7.0 × Factory I/O 3D Live Physical Co-Simulation** (`benchmarks/logs/fio_sorting_cosim_report.md`):
  - Full live closed-loop on `Sorting by Height (Basic)` (`6ES7 513-1AM03-0AB0` V3.1, `0E/0W` compile, `d_finish=true`).
  - **9/9** real 3D physical sorting cycles (`high=5`, `low=4`, 3D cabinet `Counter %QW30 = 9`) and **3/3 fault injection scenarios PASS**:
    - `0x8402` E-Stop pressed during motion (immediate output drop, no auto-restart on release, reset recovery);
    - `0x8401` Jam / load-sensor wire-break 8s timeout protection & recovery;
    - `0x8403` Sensor logic conflict (refuses unsafe reset while fault persists, recovers after clearing).
  - 184 live telemetry frames captured (`Sharp7` S7-102 DB2 + Factory I/O Web API `127.0.0.1:7410`).
- **Generic Process-Step V20 Chinese LAD Station Synthesizer** (`station_gen.js`, `xlsx_io.js`, `benchmarks/logs/generic_seq_station_e2e_report.md`):
  - Supports both JSON `sequence` and Excel `.xlsx`「工艺步序」sheets (sensor triggers, timed transitions, conditional branching, parallel multi-actuator/aux outputs, per-step timeout `bSeqTimeoutFault`, batch counting, reverse step transition + `#tempCurStep` anti-cascade).
  - Removed production `bSimMode` bypasses; added `%IX`/`%QX` bit-address support and cylinder role inference.
  - Verified on 6-step `SmartSort_Inspect_S7_1500` (48 I/O points, 15 WinCC Unified V20 alarms, `0E/0W`, V20 Chinese LAD round-trip across `FB_StationInterlock_LAD` 4 nets / `FB_StationSeq_LAD` 20 nets / `Main` 6 nets, **9/9** PLCSIM V7.0 scenarios PASS) and 100% backward-compatible 4-step `AutoLine_Assembly_S7_1500` (**7/7** PLCSIM V7.0 scenarios PASS, `benchmarks/logs/excel_station_e2e_report.md`).
- **Upstream B `v2.7.11` PLCSIM V7.0 Forward-Port & Industrial LAD Hardening** (`benchmarks/logs/lad_industrial_eval_report.md`, `benchmarks/logs/lad_industrial_plcsim_report.json`):
  - Forward-ported `supportSimulation`, `SetPlcProtection` / `GetPlcProtection` / `SetOnlinePlcMasterSecret`, `SetDeviceIpAddress`, and `DownloadToPlc(hardware_and_software)` into official Upstream B `v2.7.11` (**641/641** C# unit tests passed).
  - V20/V21 LAD dual-stack (`lad_builder.js`), transactional XML rollback (`d_write_block(format: 'lad-spec', transactional: true)`), ASCII preview (`preview_lad`), and automated V20 Chinese `MultilingualText` network title XML injection + read-back verification (100% consistent).
  - Upgraded from `0/10` baseline to **3/3** industrial LAD FBs (`FB_DualPumpControl_LAD` 8 cases / 28 steps, `FB_LiquidMixer_LAD` 8 cases / 37 steps, `FB_MultiStationSort_LAD` 8 cases / 32 steps) = **24/24 cases, 97/97 steps PASS**, `0E/0W`.
- **Real V20 SimaticML XML Reverse Decoding (`decode_xml`) & Red-Team Audit (`redteam_audit`)** (`analyzer.js`, `benchmarks/logs/v20_xml_decode_report.md`):
  - Folds timers (`TON`/`TOF`/`TP`/`TONR`), counters (`CTU`/`CTD`/`CTUD`), math/move/convert, scaling (`Normalize`/`Norm_X`/`Scale_X`), comparators (`pre` chaining), edges/SR-RS, and FB/FC `<Call>` bindings with `UId` traceability (**`unfoldedParts = 0`** on real V20 exported `FB_DecodeShowcase_LAD.xml` & `Main.xml`).
  - Added one-shot `redteam_audit` legacy directory health check (`LOW`, 0E/0W/0I on clean showcase).

### Fixed
- `analyzer.js` (`decode_xml`): Fixed `<IdentCon>` / `<OpenCon>` boolean-pin resolution on `TONR.R`, `CTUD.CD`, and `<Call>` optional inputs so wired variables resolve accurately and unwired optional pins are omitted cleanly instead of printing `:= ?`; prevented duplicate `// Network N: Network N:` title prefixes via `formatNetworkHeader`.
- `utils.js`: Stripped existing `\uFEFF` before BOM emission in `writeBlockFile` to avoid double-BOM XML import errors.
- `blocks.js`: Auto-paginated `GetExport` responses exceeding 20k chars on Upstream B (`GetBlocksWithHierarchy`).

---

## [1.5.0] - 2026-12-05

### Added
- **`d_analyze` Offline Engineering Suite (`analyzer.js`)**: `audit`, `db_layout`, `impact`, `decode_xml`, `cpu_select`, `validate_spec` runnable completely offline and under `--read-only`.
- **Multi-Upstream & Security Controls**: Added Upstream C (`Czarnak v4.5.0+`, `--access-mode read-only` propagation) and optional Upstream W (`asckye v4.1.2+`); added IPv4 `allowedOnlineTargets` / `D_ALLOWED_ONLINE_TARGETS` allowlist for `d_download` and `d_diag(plc_ip)`; added G5 F-Safety (`allow_safety_overwrite`) overwrite guard.
- **Skills & MCP Prompts**: Bundled `plc-code-analysis` and `tia-cpu-and-spec` (8 skills total) and expanded native MCP Workflow Prompts to 6 (`tia_code_review`, `tia_handoff_deploy` added).

---

## [1.4.4] - 2026-11-28

### Added
- **Surgical Patching & Verification (`blocks.js`)**: `d_write_block` `edits` array with unified diff preview/apply, `read_back: true` post-write normalization comparison, Know-How / library-instance overwrite guards, and `expected_hash` optimistic concurrency control (`content_hash` / `written_hash`).
- **Tamper-Evident Audit & Web Diagnostics (`lock.js`, `diag.js`)**: SHA-256 hash-chained `runtime/d.log` with `chainIntegrity` verification and `usageSummary`; PLC Web API JSON-RPC (`PlcProgram.Browse`, `PlcProgram.Read`, `Alarms.Browse`) inside `d_diag`.
- **10-Host Installer (`install.js`)**: Safe detection and BOM-aware idempotent merging across Antigravity, Gemini CLI, Claude Desktop, Claude Code, Cursor, VS Code, Codex, WorkBuddy, opencode, and DeepSeek Harness.

---

## [1.4.3] - 2026-11-13 ~ 2026-11-21

### Added
- **Gateway D (`1+10` Zero-Dependency Architecture) & Upstream B `v2.7.11`**: Cross-process `active.lock`, Port 8000 fingerprinting (`probePort8000`), pre-`OpenProject` `B -> A` fallback, transactional SCL XML backup & auto-rollback, `pending_recovery.json` dirty-save lock, `--read-only` mode, `presets` schema locking, `OUTCOME_UNKNOWN` no-replay guard, and 11-category `needs_user_action` diagnostics.
- **Golden Library & PLCSIM E2E Baseline (`benchmarks/`)**: 15 Golden SCL blocks + `UDT_HMI_*` + 4 LAD XML blocks verified end-to-end on TIA V20 + PLCSIM Advanced V7.0 (**19/19 blocks**, **138/138 test cases PASS**, `0E/0W`).
