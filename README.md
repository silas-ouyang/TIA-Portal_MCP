# TIA-MCP-Gateway (v1.6.0)

把几套常用的西门子 TIA Portal MCP 收进同一个 stdio 网关，并附带一组不依赖博途运行的离线分析、XML 解码和整站生成工具，方便在 Antigravity、Claude、Cursor、VS Code、Codex、WorkBuddy 等客户端里读写、编译和仿真调试 S7-1200/1500 程序。

A single stdio MCP gateway that coordinates multiple Siemens TIA Portal MCP upstreams (V15–V21.1), adds cross-process locking, backup/rollback on block writes, and ships an offline analysis and station-generation suite (`d_analyze`) with zero npm dependencies.

[中文说明](#中文说明) · [English](#english) · [更新记录](CHANGELOG.md) · [快速开始](delivery/TIA-MCP-Gateway-D-v1.4.3/快速开始.md) · [交付包文档](delivery/TIA-MCP-Gateway-D-v1.4.3/README.md)

> 目录兼容性说明：为了不破坏本机已有 AI 客户端的 MCP 路径配置和 Windows Openness 授权，交付目录与压缩包名称仍保持为 `delivery/TIA-MCP-Gateway-D-v1.4.3/`（`TIA-MCP-Gateway-D-v1.4.3.zip`），内部网关运行时已升级至 **v1.6.0**。

---

## 中文说明

### 为什么做这层网关

用 Openness 自动化操作博途时，最容易遇到两个麻烦：

1. **同一时间只能有一个客户端连上去**：两个进程同时 attach 到 TIA Openness 会互相抢会话，报出各种随机的 RPC 或 HRESULT 异常。
2. **各家开源 MCP 侧重点不同**：上游 A 兼容老版本（V15–V19）和紧凑 LAD 写法；上游 B 覆盖 V20/V21 和整站/HMI 细粒度操作；上游 C/W 分别擅长 V21 内容哈希和 Workbench 全量调用。

网关 D 把这些后端收进一个入口：切换后端时自动清理上一个受管会话，用跨进程锁 `active.lock` 防止多个 AI 客户端互抢，顺带把中文 BOM 编码、删前备份与编译失败回滚、只读拦截和离线体检做成默认行为。

### 连接关系

```mermaid
flowchart TB
    Hosts["AI 客户端 (10 类宿主)"]
    GwD["网关 D v1.6.0 (17 个 d_* 工具 / 离线 d_analyze)"]
    UpA["上游 A · HTTP :8000 (V15–V21.1, 47 工具)"]
    UpB["上游 B · stdio v2.7.11 (V20/V21, 238 工具)"]
    UpCW["可选上游 C / W (V14 SP1–V21)"]
    TIA["TIA Portal Openness"]
    Sim["PLCSIM Advanced V7.0 + plcsim-adv-bridge"]
    FIO["Factory I/O 3D 场景 (:7410)"]

    Hosts -->|stdio MCP| GwD
    GwD --> UpA
    GwD --> UpB
    GwD --> UpCW
    UpA --> TIA
    UpB --> TIA
    UpCW --> TIA
    TIA -->|编译下载| Sim
    Sim <-->|S7-PLCSIM / Sharp7| FIO
```

### TIA V20 实测记录

以下数据均来自本仓库 [`benchmarks/logs/`](benchmarks/logs/) 下的实机运行日志（Windows + TIA Portal V20 + PLCSIM Advanced V7.0，`6ES7 513-1AM03-0AB0` 固件 `V3.1` + Factory I/O）：

| 测试项 | 结果 | 报告 |
|---|---|---|
| 基础黄金块 + LAD XML 闭环 | 19/19 块编译 `0E/0W`，PLCSIM **138/138** 用例通过（15 黄金 SCL + 4 LAD XML） | [`plcsim_e2e_report.md`](benchmarks/logs/plcsim_e2e_report.md) |
| 上游 B `v2.7.11` PLCSIM 能力前移 | 合入仿真支持、PLC 保护、IP 设置与硬件+软件下载，C# 单测 **641/641** 通过 | [`lad_industrial_eval_report.md`](benchmarks/logs/lad_industrial_eval_report.md) |
| 工业 LAD 功能块闭环与中文标题 | 从 0/10 基线提升到 3 个工业 LAD FB **24/24 用例、97/97 步**通过（`0E/0W`），V20 中文网络标题回读 100% 一致，故障注入回滚通过 | [`lad_industrial_plcsim_report.json`](benchmarks/logs/lad_industrial_plcsim_report.json) |
| Excel 点表 → 4 步标准工位 | 48 点 [`sample_line_io.xlsx`](benchmarks/station_builder/sample_line_io.xlsx) 生成 4 模块 + 5 变量表 + 14 条 WinCC Unified 报警，编译 `0E/0W`，PLCSIM **7/7** 场景通过（`0x0002`） | [`excel_station_e2e_report.md`](benchmarks/logs/excel_station_e2e_report.md) |
| 通用工艺步序 → 6 步新工艺整站 | 支持 JSON / Excel「工艺步序」页，生产代码无 `bSimMode` 旁路，含分支、并行动作与单步超时保护 `bSeqTimeoutFault`；6 步 [`smart_sort_process.json`](benchmarks/station_builder/smart_sort_process.json) 48 点 + 15 报警 `0E/0W`，PLCSIM **9/9** 场景通过 | [`generic_seq_station_e2e_report.md`](benchmarks/logs/generic_seq_station_e2e_report.md) |
| Factory I/O 3D 物理联调 | `Sorting by Height` 生产编译 `0E/0W`，V20 中文 LAD 回读一致；**9/9** 真实分拣（高件 5、低件 4，柜门计数 `%QW30 = 9`）+ 3 类故障注入全过（拍急停 `0x8402`、8 秒超时 `0x8401`、信号冲突拒复位 `0x8403`），记录 184 帧遥测 | [`fio_sorting_cosim_report.md`](benchmarks/logs/fio_sorting_cosim_report.md) |
| 真机 V20 XML 解码与红队体检 | 导出 `DB_ShowcaseIO`、`FC_HelperCalc`、`FB_DecodeShowcase_LAD`（4 段）、`Main`（2 段）编译 `0E/0W`，`decode_xml` 折叠还原 `unfoldedParts = 0`；`redteam_audit` 评级 `LOW` | [`v20_xml_decode_report.md`](benchmarks/logs/v20_xml_decode_report.md) |
| 5 套离线门禁 | `test-gateway-offline.js` **34/34** · `smoke-test.js` **90/90** · `test-lad-harness.js` **9/9** · `validate-vectors.js --strict` **15 块 / 135 用例 / 236 步 (`0E/0W`)** · `install.js --dry-run` **16/16** | — |

### 主要功能

- **进程与连接管理**：用 `active.lock` 做跨进程独占锁，掉锁自动停掉受管子进程；默认零拉起探测本机 TIA 版本与 Openness 权限组（`d_doctor` / `d_versions`）；8000 端口先探测指纹再决定启动或拒接；连接 B 在进入 `OpenProject` 前遇环境故障可保锁回退到 A。
- **只读、白名单与工程锁定**：支持 `--read-only`（只暴露 11 个只读工具，拦截所有写透传并向 B/C/W 传递只读标志）、`allowedOnlineTargets` IPv4 白名单、`presets` 锁定目标工程路径和 PLC 名称，以及 6 个内置 MCP Prompts。
- **写块保护与自动回滚**：`d_write_block` 默认只返回计划，传 `confirm: true` 才改写；支持 `edits` 局部补丁 diff、`expected_hash` 防覆盖冲突、`read_back` 写后比对，以及 Know-How / 库实例 / F-Safety（G5）保护；写 SCL 失败自动按备份 XML 回滚，连回滚都失败会生成 `pending_recovery.json` 并锁死 `d_save` / `d_finish` 防覆盖。
- **离线分析与整站生成（`d_analyze`）**：不连博途就能跑 10 项静态工程任务，包括 `audit`（块静态隐患检查）、`db_layout`（非优化 DB 偏移表）、`impact`（跨块调用与读写追踪）、`decode_xml`（SimaticML FlgNet 转带 UId 溯源的伪 SCL）、`redteam_audit`（存量工程目录体检）、`cpu_select`、`validate_spec`、`preview_lad`、`validate_io_excel`（支持 Excel「工艺步序」页）和 `plan_station`。
- **随包 8 套工程 Skill**：涵盖多上游操作规则、V20 坑位避让、西门子编程风格指南、通用 IEC 61131-3 逻辑库、15 个黄金块模板、先规格后编写流程、离线代码审计和选型安全门控。

### 常用工具一览（17 个 `d_*` 工具）

| 工具 | 用途 |
|---|---|
| `d_status` | 查看当前连接的上游、独占锁和 `pending_recovery.json` 状态 |
| `d_doctor` | 环境体检（锁、8000 端口、TIA 版本、Openness 组、完整性级别、B/C/W 运行时）；默认不拉起进程 |
| `d_versions` | 零进程扫描本机已安装的博途版本与可用路由 |
| `d_use` | 手动切换活动上游（`a` / `b` / `c` / `w`）并清理上一个受管会话 |
| `d_connect` | 按版本号或 `.apXX` 工程路径自动选后端并连接 |
| `d_tree` | 递归读取 PLC 设备树、程序块分组和硬件结构 |
| `d_read_block` | 读取块逻辑（默认骨架、`s7dcl` 或 `xml`），返回 `content_hash` 与落盘校验结果，V20 SCL 可选回退 XML |
| `d_write_block` | 写 `scl` / `s7dcl` / `xml` / `lad-spec`（默认 dry-run，自动处理 BOM；支持 V20 中文网络标题 XML 回填与编译失败回滚） |
| `d_compile` | 触发 PLC 编译并返回结构化诊断 |
| `d_save` | 保存当前工程（存在未处理的 `pending_recovery.json` 时默认拦截） |
| `d_offline` | 将 PLC 会话切回离线状态 |
| `d_download` | 下载到 PLC 或 PLCSIM（需 `confirm: true`，不猜测网卡和 IP，受白名单约束） |
| `d_finish` | 固定收尾动作：转离线 → 编译（要求 0 错误）→ 保存 |
| `d_diag` | 汇总在线状态、可选 PLC Web API（`/api/jsonrpc`）以及 SHA-256 哈希链审计日志 `runtime/d.log` |
| `d_analyze` | 10 项纯离线工具：`audit`、`db_layout`、`impact`、`decode_xml`、`redteam_audit`、`cpu_select`、`validate_spec`、`preview_lad`、`validate_io_excel`、`plan_station` |
| `d_list_tools` | 列出当前可见工具，支持在 B 上按关键字检索全量 238 个工具 |
| `d_call` | 透传调用底层上游的任意工具（含 B 不在 lite 档的工具；变更操作超时后禁止自动重放） |

### 安装与使用

#### 1. 环境准备
- Windows 10 / 11（64 位），已安装 TIA Portal V15–V21.1（使用上游 B 需 V20 或 V21）。
- 当前 Windows 用户必须在 **`Siemens TIA Openness`** 用户组中（计算机管理 → 本地用户和组 → 组，添加后需注销重登生效）。

#### 2. 运行安装器（支持 10 类宿主）
把仓库克隆或解压到不含空格的固定路径（例如 `D:\TIA_MCP`），双击 `delivery\TIA-MCP-Gateway-D-v1.4.3\安装.bat`（或先跑 `gateway\runtime\node.exe install.js --dry-run` 预演）：
- 自动识别并安全合并本机已安装的 **Antigravity、Gemini CLI、Claude Desktop、Claude Code、Cursor、VS Code、Codex、WorkBuddy、opencode、DeepSeek Harness** 配置文件，改前自动备份；
- 同步 8 个 Skill 到用户目录，并在 `生成的配置/` 下生成全部 10 份配置模板与 16 项自检报告。

<details>
<summary>手动配置示例（以 Google Antigravity 为例）</summary>

Antigravity 的活跃配置文件在 `%USERPROFILE%\.gemini\config\mcp_config.json`（注意不要和 Gemini CLI 的 `.gemini\settings.json` 混用）。直接指向随包自带的 `node.exe`：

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

#### 3. 常见用法示例

```text
# 在线读写与编译保存
"用 D 体检环境并连接 V20，看一下工程结构。"
-> d_doctor() -> d_connect(version: "V20") -> d_tree()

"给 PLC_1 写一个带急停和过载保护的 LAD 电机块，确认没问题再编译保存。"
-> d_write_block(block: "FB_MotorCtrl_LAD", format: "lad-spec", content: "...")
-> d_write_block(block: "FB_MotorCtrl_LAD", format: "lad-spec", content: "...", confirm: true)
-> d_finish()

# 纯离线体检与整站生成（不用开博途）
"把导出的老项目目录做一次红队体检，并把里面的 LAD XML 翻成伪 SCL。"
-> d_analyze(action: "redteam_audit", dir: "D:\\exports\\legacy_line")

"校核 48 点 Excel 点表和工艺步序页，生成 S7-1500 整站方案。"
-> d_analyze(action: "validate_io_excel", file_path: "D:\\line_io.xlsx")
-> d_analyze(action: "plan_station", file_path: "D:\\line_io.xlsx", out_dir: "D:\\station_out")
```

#### 4. 运行 5 套离线自检

```powershell
$node = ".\delivery\TIA-MCP-Gateway-D-v1.4.3\gateway\runtime\node.exe"
$env:D_RUNTIME_DIR = "$env:TEMP\tia_offline_gate"
& $node .\delivery\TIA-MCP-Gateway-D-v1.4.3\gateway\test-gateway-offline.js
& $node .\delivery\TIA-MCP-Gateway-D-v1.4.3\gateway\smoke-test.js
& $node .\benchmarks\runner\test-lad-harness.js
& $node .\benchmarks\runner\validate-vectors.js --strict
& $node .\delivery\TIA-MCP-Gateway-D-v1.4.3\install.js --dry-run
```

### PLCSIM Advanced V7.0 桥接与常见坑

- **生命周期与网关分离**：虚拟 PLC 实例启停、网络模式切换和 DB 读写由独立工具 [`plcsim-adv-bridge/bin/plcsim-adv-bridge.exe`](plcsim-adv-bridge/README.md)（CLI 或 `--mcp` 13 工具）负责，网关 D 不直接管理仿真器进程。
- **短连接 CLI 退出回退**：如果没有 `--mcp` 常驻进程或 PLCSIM GUI 保持运行时句柄，短命 CLI 退出后实例会释放且网络模式回退到 `Softbus`。
- **S7-102 读回条件**：通过 `Sharp7` 读 DB 需要 `TCPIPSingleAdapter` 模式、目标 DB 关闭「优化的块访问」、打开 `Put/Get` 访问权限。
- **网卡冲突与 V20 固件 V4.0 安全默认项**：若宿主机已有其他网卡占用了 `192.168.0.0/24`，TIA 默认 IP `192.168.0.1` 会能扫到设备但 TCP 建连失败，建议给虚拟网卡（管理员权限 `netsh`）和仿真 PLC 分配隔离网段（如 `192.168.250.0/24`）；V20 默认 V4.0 固件 CPU 还会启用机密组态保护、安全通信和 UMAC 访问控制，需一并处理。

### 目录结构

| 路径 | 说明 |
|---|---|
| `delivery/TIA-MCP-Gateway-D-v1.4.3/` | 网关 D **v1.6.0**（`1+13` 零依赖模块）、内置 Node 22、上游 A/B、可选 C/W 路由、10 宿主安装器与 8 个 Skill |
| `delivery/TIA-MCP-Gateway-D-v1.4.3.zip` | 清理完运行日志与临时锁文件的离线分发包 |
| `plcsim-adv-bridge/` | x64 C#/.NET PLCSIM Advanced V7.0 桥接程序（`Sharp7.dll`） |
| `benchmarks/` | 15 个黄金 SCL 块、`UDT_HMI_*`、`lad_test/`、`lad_industrial/`、`station_builder/`、`factoryio_cosim/` 与实测报告 |
| `CHANGELOG.md` | `v1.4.3` 到 `v1.6.0` 的版本变更记录 |
| `THIRD_PARTY_NOTICES.md` | 内置上游与参考开源项目的 MIT / Apache-2.0 声明 |

---

## English

### Overview

Siemens TIA Portal Openness only allows one external client per session at a time, while community MCP servers solve different pieces of the workflow (Upstream A handles V15–V19 and compact LAD specs; Upstream B focuses on V20/V21 and fine-grained project/HMI calls; optional Upstreams C and W cover V21 hashing and broad Workbench APIs).

`TIA-MCP-Gateway` puts them behind one zero-dependency Node 22 stdio server (`gateway/gateway.js` + 13 modules in `gateway/lib/`):
- **Single-writer locking & session control**: `active.lock` heartbeat locking, zero-spawn TIA/Openness discovery (`d_doctor`, `d_versions`), Port 8000 fingerprinting before launching A, and pre-`OpenProject` `B -> A` fallback (`d_connect`).
- **Write safety & recovery**: dry-run plan by default on `d_write_block`, automatic UTF-8 BOM handling, `edits` unified-diff patching, `expected_hash` conflict checks, Know-How / library / G5 F-Safety guards, XML backup + compile-gate auto-rollback on SCL writes, and `pending_recovery.json` save blocking.
- **10-action offline suite (`d_analyze`)**: `audit`, `db_layout`, `impact`, `decode_xml`, `redteam_audit`, `cpu_select`, `validate_spec`, `preview_lad`, `validate_io_excel` (`.xlsx` I/O + process-step sheets), and `plan_station` — all runnable without TIA Portal or under `--read-only`.
- **17 `d_*` tools + `d_call` passthrough + 6 MCP Prompts + 8 engineering skills**.

### Verified Results (TIA Portal V20 + PLCSIM Advanced V7.0 + Factory I/O)

- **Golden SCL + LAD XML Baseline** ([`plcsim_e2e_report.md`](benchmarks/logs/plcsim_e2e_report.md)): **19/19** blocks, **138/138** test cases passed, `0E/0W` compile on `6ES7 513-1AM03-0AB0` V3.1 via `sharp7-s7-102`.
- **Upstream B `v2.7.11` PLCSIM Forward-Port & Industrial LAD** ([`lad_industrial_eval_report.md`](benchmarks/logs/lad_industrial_eval_report.md)): Forward-ported `supportSimulation`, `SetPlcProtection`, `SetDeviceIpAddress`, and `DownloadToPlc(hardware_and_software)` (**641/641** C# unit tests passed); V20/V21 LAD dual-stack + V20 Chinese network title XML round-trip 100% consistent; **3/3** industrial LAD FBs (**24/24** cases, **97/97** steps passed, `0E/0W`).
- **Excel `.xlsx` & Generic Process-Step Station Synthesis** ([`excel_station_e2e_report.md`](benchmarks/logs/excel_station_e2e_report.md), [`generic_seq_station_e2e_report.md`](benchmarks/logs/generic_seq_station_e2e_report.md)): Supports JSON `sequence` and Excel「工艺步序」sheets with branching, parallel actions, per-step timeout (`bSeqTimeoutFault`), and zero `bSimMode` bypass in production code. Verified on 48-pt 6-step `SmartSort_Inspect_S7_1500` (**9/9** PLCSIM scenarios passed, 15 WinCC Unified alarms, `0E/0W`) and backward-compatible 4-step `AutoLine_Assembly_S7_1500` (**7/7** scenarios passed, `0E/0W`).
- **Factory I/O 3D Live Co-Simulation** ([`fio_sorting_cosim_report.md`](benchmarks/logs/fio_sorting_cosim_report.md)): `Sorting by Height (Basic)`, `0E/0W` compile, V20 Chinese LAD round-trip, **9/9** physical sorting cycles (`high=5`, `low=4`, `Counter %QW30 = 9`), and **3/3** fault injections (`0x8402` E-Stop, `0x8401` 8s jam/load timeout, `0x8403` sensor conflict reset block & recovery) across 184 telemetry frames.
- **Real V20 SimaticML XML Decoding & Red-Team Audit** ([`v20_xml_decode_report.md`](benchmarks/logs/v20_xml_decode_report.md)): Real V20 exported blocks decoded with **`unfoldedParts = 0`**, plus `redteam_audit` (`LOW`, `0E/0W/0I`).
- **Offline Quality Gates**: `test-gateway-offline.js` **34/34**, `smoke-test.js` **90/90**, `test-lad-harness.js` **9/9**, `validate-vectors.js --strict` **15 blocks / 135 cases / 236 steps (`0E/0W`)**, `install.js --dry-run` **16/16**.

### Quick Setup

1. Ensure Windows 10/11 x64, TIA Portal V15–V21.1 (`V20`/`V21` for B), and membership in the `Siemens TIA Openness` Windows group.
2. Run `delivery\TIA-MCP-Gateway-D-v1.4.3\安装.bat` (or `gateway\runtime\node.exe install.js --dry-run`) to sync the 8 skills and merge MCP settings for any installed clients among Antigravity, Gemini CLI, Claude Desktop, Claude Code, Cursor, VS Code, Codex, WorkBuddy, opencode, and DeepSeek Harness.
3. Keep the folder name `TIA-MCP-Gateway-D-v1.4.3` intact if you configure MCP manually so host paths and Openness approvals stay unchanged.

### License

MIT License. See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for bundled upstream and third-party attributions.
