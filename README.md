# TIA-MCP-Gateway (`TIA-Protal_MCP`) — v1.6.0

**中英双语说明 | Bilingual (中文 / English)** — A unified, zero-dependency Model Context Protocol (MCP) gateway and offline engineering suite bridging **10 AI clients** (Google Antigravity, Claude Desktop, Claude Code, Cursor, VS Code, Codex, Gemini CLI, WorkBuddy, opencode, DeepSeek Harness) with **Siemens TIA Portal (V15–V21.1)**, **PLCSIM Advanced V7.0**, and **Factory I/O**.

> **Compatibility Notice / 目录兼容性说明**
> To avoid breaking existing AI host MCP paths and Windows Openness registry authorizations, the delivery package keeps the folder & archive name `delivery/TIA-MCP-Gateway-D-v1.4.3/` (`TIA-MCP-Gateway-D-v1.4.3.zip`), while the bundled **Gateway D runtime is upgraded to `v1.6.0`** (`1+13` zero-dependency Node architecture).
>
> **Quick Navigation / 快速导航**
> [中文快速开始](delivery/TIA-MCP-Gateway-D-v1.4.3/快速开始.md) · [交付包文档 (v1.6.0)](delivery/TIA-MCP-Gateway-D-v1.4.3/README.md) · [网关架构说明](delivery/TIA-MCP-Gateway-D-v1.4.3/gateway/README.md) · [CHANGELOG](CHANGELOG.md) · [Factory I/O 3D 联调报告](benchmarks/logs/fio_sorting_cosim_report.md) · [通用步序 6 步工位报告 (9/9)](benchmarks/logs/generic_seq_station_e2e_report.md) · [Excel 整站报告 (7/7)](benchmarks/logs/excel_station_e2e_report.md) · [工业 LAD 闭环报告 (24/24)](benchmarks/logs/lad_industrial_eval_report.md) · [V20 XML 解码与红队报告](benchmarks/logs/v20_xml_decode_report.md) · [PLCSIM 基础全集报告 (19/19)](benchmarks/logs/plcsim_e2e_report.md) · [PLCSIM Bridge 说明](plcsim-adv-bridge/README.md)

---

## 全链路架构 / Full-Chain Architecture

```mermaid
flowchart TB
    Hosts["AI Clients (10 Hosts: Antigravity / Claude / Cursor / VS Code / Codex / Gemini CLI / WorkBuddy / opencode / DSH)"]
    GwD["Gateway D v1.6.0 (1+13 Zero-Dep Node, 17 d_* Tools, 6 MCP Prompts, active.lock + d.log SHA-256)"]
    Analyze["d_analyze Offline Suite (10 Actions: audit / db_layout / impact / decode_xml / redteam_audit / cpu_select / validate_spec / preview_lad / validate_io_excel / plan_station)"]
    UpA["Upstream A: tia-portal-mcp v1.4.1 (HTTP :8000, 47 tools, V15-V21.1)"]
    UpB["Upstream B: TIA_MCP_Delivery v2.7.11 + PLCSIM V7.0 (stdio, 238 tools / lite 65, V20/V21)"]
    UpCW["Optional Upstreams: C (Czarnak v4.5.0+, V21) & W (asckye v4.1.2+, V14SP1-V21)"]
    TIA["Siemens TIA Portal Openness (V15 - V21.1)"]
    Sim["PLCSIM Advanced V7.0 + plcsim-adv-bridge.exe (Sharp7 S7-102 Telemetry)"]
    FIO["Factory I/O 3D Physics Scene (Web API 127.0.0.1:7410)"]

    Hosts -->|"stdio JSON-RPC"| GwD
    GwD --> Analyze
    GwD --> UpA
    GwD --> UpB
    GwD --> UpCW
    UpA --> TIA
    UpB --> TIA
    UpCW --> TIA
    TIA -->|"DownloadToPlc (HW + SW)"| Sim
    Sim <-->|"Siemens S7-PLCSIM + Sharp7"| FIO
```

---

## 真机实测战绩汇总 / Verified Real-Machine Benchmarks (through `v1.6.0`)

All numbers below are taken directly from [`benchmarks/logs/`](benchmarks/logs/) and live test runs on Windows + TIA Portal V20 + PLCSIM Advanced V7.0 (`6ES7 513-1AM03-0AB0` FW `V3.1`) + Factory I/O.

| 维度 / Dimension | 实测结果 / Verified Result | 证据报告 / Evidence |
|---|---|---|
| **Gateway D v1.6.0 核心与安全** | `1+13` 零第三方依赖 Node；17 个 `d_*` 工具（`--read-only` 暴露 11 个）；6 个 MCP Prompts；`d_analyze` 10 项全离线套件；IPv4 白名单 (`allowedOnlineTargets`)；G5 F-Safety 人工门控；XML 备份自动回滚与 `pending_recovery.json`；SHA-256 哈希链 `d.log` | [`gateway/README.md`](delivery/TIA-MCP-Gateway-D-v1.4.3/gateway/README.md) |
| **TIA V20/V21 LAD 双栈 & 工业 LAD 闭环** | 从升级前基线 `0/10` 提升至 **3/3 工业 LAD FB**（`FB_DualPumpControl_LAD` 8 用例/28 步、`FB_LiquidMixer_LAD` 12 网络 8 用例/37 步、`FB_MultiStationSort_LAD` 11 网络 8 用例/32 步）= **24/24 用例、97/97 步 PASS**，`0E/0W`；V20 中文网络标题 XML 注入回读 **100% 一致**（3 个 FB + `Main` 4 段）；事务写+故障注入自动回滚 PASS | [`lad_industrial_eval_report.md`](benchmarks/logs/lad_industrial_eval_report.md) · [`lad_industrial_plcsim_report.json`](benchmarks/logs/lad_industrial_plcsim_report.json) |
| **正式版 Upstream B v2.7.11 PLCSIM 能力前移** | 无冲突前移 `supportSimulation`、`SetPlcProtection`、`SetDeviceIpAddress`、`DownloadToPlc(hardware_and_software)` 至正式版 `v2.7.11`；C# 单测 `TiaMcpServer.Tests` **641 passed / 0 failed / 0 skipped** | [`lad_industrial_eval_report.md`](benchmarks/logs/lad_industrial_eval_report.md) |
| **Excel `.xlsx` 点表 → 4 步模板整站** | 48 点 [`sample_line_io.xlsx`](benchmarks/station_builder/sample_line_io.xlsx) (`DI=28, DO=16, AI=3, AO=1`) → 4 硬件模块 + 5 分组变量表 + 黄金 UDT/FB + V20 中文 LAD (`FB_StationInterlock_LAD` 4 段 / `FB_StationSeq_LAD` 11 段 / `Main` 6 段) + 14 条 WinCC Unified 报警；**`0E/0W`**；PLCSIM V7.0 **7/7 场景 PASS** (`0x0002`) | [`excel_station_e2e_report.md`](benchmarks/logs/excel_station_e2e_report.md) |
| **通用工艺步序（JSON / Excel「工艺步序」页）→ 6 步新工艺整站** | **生产代码零 `bSimMode` 旁路**，支持多步分支、并行动作、单步超时保护 `bSeqTimeoutFault` 与 `#tempCurStep` 防连跳；6 步 `SmartSort_Inspect_S7_1500`（[`smart_sort_process.json`](benchmarks/station_builder/smart_sort_process.json)）48 点 + 15 条 HMI 报警 + V20 中文 LAD (`20` 段顺控) **`0E/0W`**；PLCSIM V7.0 **9/9 场景 PASS** (`0x0002`)；收尾 `d_finish=true` | [`generic_seq_station_e2e_report.md`](benchmarks/logs/generic_seq_station_e2e_report.md) |
| **TIA V20 × PLCSIM Adv V7.0 × Factory I/O 3D 物理联调** | `Sorting by Height (Basic)` 真机 3D 联调：生产编译 **`0E/0W`**，V20 中文 LAD 回读一致（4 段 + 6 段），**9/9 真实 3D 分拣**（高件=5, 低件=4, 3D 柜门 `Counter %QW30 = 9`）+ **3 类故障注入 PASS**（`0x8402` 拍急停、`0x8401` 8s 卡料/断线超时、`0x8403` 传感器逻辑冲突带病拒复位与恢复），累计采集 **184 帧** 遥测 | [`fio_sorting_cosim_report.md`](benchmarks/logs/fio_sorting_cosim_report.md) |
| **真机 V20 SimaticML XML 逆向解码与红队体检** | 真机导出 `DB_ShowcaseIO`、`FC_HelperCalc`、`FB_DecodeShowcase_LAD`（4 段）、`Main`（2 段，含 FB/FC Call 实参绑定），编译 **`0E/0W`**，`decode_xml` 折叠还原 **`unfoldedParts = 0`**；`redteam_audit` 风险评级 `LOW`（`0E/0W/0I`） | [`v20_xml_decode_report.md`](benchmarks/logs/v20_xml_decode_report.md) |
| **基础黄金库 + LAD XML 全集 E2E** | **19/19 块 PASS**（15 个黄金 SCL FB/FC + 4 个 LAD SimaticML XML 块），**138/138 测试用例 PASS**，`0E/0W`（`sharp7-s7-102`） | [`plcsim_e2e_report.md`](benchmarks/logs/plcsim_e2e_report.md) |
| **5 套全自动离线验收门禁** | `test-gateway-offline.js` **34/34** · `smoke-test.js` **90/90** · `test-lad-harness.js` **9/9** · `validate-vectors.js --strict` **15 块 / 135 用例 / 236 步 (0E/0W)** · `install.js --dry-run` **16/16 自检全过** | — |

---

## 核心能力 / What Gateway D v1.6.0 Solves

1. **Session, Port & Exclusive Lock Arbitration / 会话、端口与跨进程独占锁**：
   - Single-writer TIA Openness lock (`active.lock`) with heartbeat renewal & `onLockLost` kill-switch; zero-spawn registry/PublicAPI/Portal/Openness-group discovery (`d_doctor`, `d_versions`); Port 8000 fingerprinting (`probePort8000`, fail-closed unless `adoptExternal: true`); `TargetInvocationException` 3×1.5s retry; pre-`OpenProject` `B -> A` infrastructure fallback (`d_connect`).
2. **Unified Tool Surface (`d_*`), Read-Only Mode, IP Allowlist & Presets / 工具面、只读硬门禁与白名单**：
   - `1+13` zero-dependency Node architecture: `gateway.js` + `gateway/lib/{utils,upstreams,lock,connect,blocks,diag,user_actions,lad_builder,safety,prompts,analyzer,xlsx_io,station_gen}.js`.
   - Exposes **17** curated `d_*` tools (**11** under `--read-only` / `D_READ_ONLY=1` / `config.readOnly`, propagated to B/W as `--read-only` and C as `--access-mode read-only`), **6** native MCP Workflow Prompts (`prompts/list`, `prompts/get`), `config.presets` hard-binding, `allowedOnlineTargets` / `D_ALLOWED_ONLINE_TARGETS` IPv4 allowlist, `OUTCOME_UNKNOWN` no-replay guard on mutating timeouts, unsafe export-path blocking, and 11-category `needs_user_action` diagnostics.
3. **Offline Engineering Analysis & Whole-Station Synthesis (`d_analyze`) / 离线分析与整站综合套件**：
   - Runs 100% offline (and under `--read-only`) without TIA Portal:
     - `audit` (`stateful-on-temp`, `state-machine-deadend`, `case-missing-else`, `unbounded-loop`, `direct-io-in-fb-fc`, `duplicate-output-write`, `.s7dcl` guards)
     - `db_layout` (exact `DBn.DBX/DBB/DBW/DBD` byte/bit offsets for Standard DBs with UDT expansion)
     - `impact` (cross-file call graph, XML `Coil`/`Move`/`Call` write-target tracking & transitive blast radius)
     - `decode_xml` (SimaticML `FlgNet` → readable pseudo-SCL with `UId` traceability across timers, counters, math/scaling, edges/SR-RS, and FB/FC `<Call>` bindings)
     - `redteam_audit` (legacy project directory one-shot audit + Chinese risk report)
     - `cpu_select` (S7-1200/1500 MLFB selector) & `validate_spec` (project JSON validator + G5 F-Safety human gate)
     - `preview_lad` (ASCII ladder preview)
     - `validate_io_excel` (zero-dep `.xlsx`/`.csv` parser supporting「工艺步序」sheets & 14 pre-flight checks)
     - `plan_station` (generic step-table-driven V20 Chinese LAD + WinCC Unified alarm + PLCSIM verification harness synthesizer with zero `bSimMode` in production code)
4. **Transactional Block Writes & Atomic Finish / 事务性写块与收尾原子门**：
   - `d_write_block` previews a dry-run plan by default (`confirm: true` to execute); supports `edits` surgical patching with unified diff, `read_back: true` comparison, `expected_hash` optimistic concurrency (`content_hash` / `written_hash`), Know-How / Library Instance / **G5 F-Safety (`allow_safety_overwrite`)** guards, `lad-spec` V20/V21 dual-stack with automatic V20 Chinese `MultilingualText` XML round-trip (`inject_v20_titles: true`), and pre-delete XML backup + `CompileAndDiagnosePlc` compilation gate + auto-rollback (`pending_recovery.json` on double failure).
   - `d_save` and `d_finish` refuse disk saves when `pending_recovery.json` exists (`allow_dirty_save` / `clear_pending_recovery`), and `d_finish` requires 0 compilation errors before saving.
5. **8 Bundled Engineering Skills / 内置 8 套工程规范 Skill**：
   - `tia-portal-ops`, `siemens-v20-ops`, `siemens-s7-1200-1500-programming`, `plc-skill`, `tia-golden-blocks`, `tia-spec-first`, `plc-code-analysis`, and `tia-cpu-and-spec`.

---

## 工具速查 / Tool Overview (`17 d_* Tools`)

| Tool | Description / 功能说明 |
|---|---|
| `d_status` | Active engine, exclusive `active.lock`, `external` adoption state, and `pendingRecovery` status. |
| `d_doctor` | Zero-spawn diagnostics by default (`exclusive-lock`, `pending-recovery`, `port-8000`, TIA registry/Openness group, integrity level, assemblies, B/C/W runtimes); `deep: true` spawns A; supports `refresh`, `with_server_info`, `clear_pending_recovery`. |
| `d_versions` | Zero-spawn discovery of installed Siemens TIA Portal versions (`refresh` bypasses 60s cache) and routing candidates. |
| `d_use` | Switch active upstream (`a` / `b` / `c` / `w`) with automatic cleanup of the previous managed session. |
| `d_connect` | Auto-route by `version` or `.apXX` path and attach/open project; supports pre-`OpenProject` `B -> A` fallback (`fallback: false` to disable) and `TargetInvocationException` retries. |
| `d_tree` | Recursively read PLC device structure, block groups, and hardware layout. |
| `d_read_block` | Read block logic (`DescribeBlockLogic` default on B, or `format: "s7dcl"` / `"xml"` / `"simaticml"`). Returns SHA-256 `content_hash` and `diskVerification`; omits items exceeding `maxItemChars` (default 120k) cleanly (`omitted: true, content: null, content_hash: null`); supports `fallback_to_xml: true` on V20 SCL. |
| `d_write_block` | Write block (`scl` / `s7dcl` / `xml` / `lad-spec`) with auto-BOM, dry-run default (`confirm: true`), `edits` unified diff, `read_back: true`, `expected_hash`, `inject_v20_titles` (V20 Chinese LAD round-trip), Know-How / Library / G5 F-Safety guards, and XML backup + compile gate + auto-rollback. |
| `d_compile` | Trigger PLC compilation and retrieve structured diagnostic errors (`CompileAndDiagnosePlc` on B). |
| `d_save` | Save active TIA project; blocked if `pending_recovery.json` exists (`allow_dirty_save`, `clear_pending_recovery`). |
| `d_offline` | Switch PLC session offline before block or hardware edits. |
| `d_download` | Download to PLC / PLCSIM (`confirm: true`, explicit IP/interface, respects `allowedOnlineTargets`; A: PLC IP on V15–V20 or interface name on V21; B: always PLC IP on V20/V21; optional password passthrough). |
| `d_finish` | Atomic finalization: switch offline → compile (requires 0 errors by default) → save project. |
| `d_diag` | Unified diagnostics (`mode: all \| online \| plc_web \| audit`): TIA online state + optional PLC Web API (`/api/jsonrpc`, requires explicit `plc_ip` & allowlist, `read_vars`/`browse_var`/`include_alarms`) + `pending_recovery.json` & SHA-256 hash-chained `runtime/d.log` (`chainIntegrity`, `usageSummary`). |
| `d_analyze` | 10-action offline read-only engineering & synthesis suite: `audit`, `db_layout`, `impact`, `decode_xml`, `redteam_audit`, `cpu_select`, `validate_spec`, `preview_lad`, `validate_io_excel`, `plan_station`. |
| `d_list_tools` | Query visible tools and B's full 238-tool roster (`FindTools` when `filter` is provided). |
| `d_call` | Forward arbitrary tool invocations to active upstream (`CallTool` passthrough on B/W; `OUTCOME_UNKNOWN` no-replay on mutating timeout; unsafe export-path guard; `.zap*` stripping on A; `needs_user_action` hints). |

---

## 快速上手 / Quick Start & Examples

### 1. 前置条件 / Prerequisites
- **OS**: Windows 10 / 11 (64-bit)
- **Siemens TIA Portal**: V15–V21.1 installed (`V20`/`V21` for Upstream B)
- **Permissions**: Current Windows user must be in the **`Siemens TIA Openness`** user group (*Computer Management → Local Users and Groups → Groups*), then log out and back in.

### 2. 一键安装（支持 10 类客户端）/ 10-Host Installer
1. Clone or extract this repo to a permanent path without spaces (e.g. `D:\TIA_MCP`).
2. Double-click `delivery\TIA-MCP-Gateway-D-v1.4.3\安装.bat` (or run `gateway\runtime\node.exe install.js --dry-run` first to preview).
   - Auto-detects & idempotently merges MCP configs for **Antigravity**, **Gemini CLI**, **Claude Desktop**, **Claude Code**, **Cursor**, **VS Code**, **Codex**, **WorkBuddy**, **opencode**, and **DeepSeek Harness**, syncs all 8 skills, generates 10 templates under `生成的配置/`, and runs 16 integrity self-checks.

<details>
<summary>手动 MCP 配置示例（Google Antigravity）/ Manual MCP Config Example</summary>

For **Google Antigravity**, edit `%USERPROFILE%\.gemini\config\mcp_config.json` (do not confuse with Gemini CLI's `.gemini\settings.json`). Point `command` to the bundled `node.exe`:

```json
{
  "mcpServers": {
    "tia-gateway": {
      "command": "D:\\TIA_MCP\\delivery\\TIA-MCP-Gateway-D-v1.4.3\\gateway\\runtime\\node.exe",
      "args": ["D:\\TIA_MCP\\delivery\\TIA-MCP-Gateway-D-v1.4.3\\gateway\\gateway.js"],
      "env": {}
    }
  }
}
```

</details>

### 3. 典型交互示例 / Typical Agent Prompts

```text
# 1) 在线工程读写与闭环收尾 / Live TIA Portal session
"用 D 体检环境并连接 V20，查看工程树。"
-> d_doctor() -> d_connect(version: "V20") -> d_tree()

"给 PLC_1 写一个带急停和过载联锁的 LAD 电机控制块，检查无误后编译保存。"
-> d_write_block(block: "FB_MotorCtrl_LAD", format: "lad-spec", content: "...")
-> d_write_block(block: "FB_MotorCtrl_LAD", format: "lad-spec", content: "...", confirm: true)
-> d_finish()

# 2) 纯离线分析与整站生成（无需打开 TIA）/ Offline Analysis & Station Synthesis
"对导出的老项目目录做一次红队体检并解码所有 LAD XML。"
-> d_analyze(action: "redteam_audit", dir: "D:\\exports\\legacy_line")

"校核 48 点 Excel 点表与工艺步序页，并生成 S7-1500 V20 整站工程蓝本。"
-> d_analyze(action: "validate_io_excel", file_path: "D:\\line_io.xlsx")
-> d_analyze(action: "plan_station", file_path: "D:\\line_io.xlsx", out_dir: "D:\\station_out")
```

### 4. 运行 5 套离线门禁 / Run the 5 Offline Quality Gates

```powershell
$node = ".\delivery\TIA-MCP-Gateway-D-v1.4.3\gateway\runtime\node.exe"
$env:D_RUNTIME_DIR = "$env:TEMP\tia_offline_gate"
& $node .\delivery\TIA-MCP-Gateway-D-v1.4.3\gateway\test-gateway-offline.js
& $node .\delivery\TIA-MCP-Gateway-D-v1.4.3\gateway\smoke-test.js
& $node .\benchmarks\runner\test-lad-harness.js
& $node .\benchmarks\runner\validate-vectors.js --strict
& $node .\delivery\TIA-MCP-Gateway-D-v1.4.3\install.js --dry-run
```

---

## PLCSIM Advanced V7.0 桥接说明 / Simulation Bridge Notes

- **Separation from Gateway D**: Virtual CPU lifecycle (`register`, `power-on`, `run`, `stop`, `network-mode`, `delete-storage`) and `Sharp7` S7-102 DB readback are handled by [`plcsim-adv-bridge/bin/plcsim-adv-bridge.exe`](plcsim-adv-bridge/README.md) (CLI or `--mcp` 13 tools).
- **Host NIC & FW V4.0 Pitfalls**: Short-lived CLI exits revert `NetworkMode` to `Softbus` if no persistent holder (`--mcp` or PLCSIM GUI) remains; S7-102 readback requires `TCPIPSingleAdapter`, a **non-optimized DB**, `Put/Get` enabled, and an isolated subnet (e.g. `192.168.250.0/24`) when host NICs already occupy `192.168.0.0/24`.

---

## 仓库目录结构 / Repository Layout

| Path | Description |
|---|---|
| `delivery/TIA-MCP-Gateway-D-v1.4.3/` | Gateway D **v1.6.0** (`1+13` modules), bundled Node 22 runtime, Upstreams A (`v1.4.1`) & B (`v2.7.11` + PLCSIM V7.0), optional C/W routing, 10-host `install.js`, startup scripts, and 8 `skills/`. |
| `delivery/TIA-MCP-Gateway-D-v1.4.3.zip` | Clean release archive ready for single-file distribution (no lock/log/trash residues). |
| `plcsim-adv-bridge/` | Standalone x64 C#/.NET PLCSIM Advanced V7.0 CLI & `--mcp` bridge (`Sharp7.dll`). |
| `benchmarks/` | 15 Golden SCL blocks, `UDT_HMI_*`, `lad_test/`, `lad_industrial/`, `station_builder/` (Excel `.xlsx` + generic step-table fixtures), `factoryio_cosim/`, test vectors, E2E runners, and verified logs. |
| `CHANGELOG.md` | Milestone changelog (`v1.4.3` → `v1.4.4` → `v1.5.0` → `v1.6.0`). |
| `THIRD_PARTY_NOTICES.md` | MIT / Apache-2.0 attribution for bundled upstreams and open-source integrations. |

---

## License

This project is licensed under the MIT License. See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for bundled upstream & ecosystem notices.
