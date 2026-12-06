# TIA Gateway D (v1.6.0)

把 A / B / C / W 四套 TIA Portal MCP 收进**一个** stdio MCP 服务器，并内置完全离线的工程分析与整站综合套件 `d_analyze`。宿主只认 D，D 内部按版本、工程后缀与环境能力路由（目录名保持 `TIA-MCP-Gateway-D-v1.4.3` 以兼容已有宿主 MCP 路径配置）。

```text
AI 客户端（Antigravity / Claude Desktop / Claude Code / Cursor / VS Code / Codex / Gemini CLI / WorkBuddy / opencode / DeepSeek Harness）
        │  stdio (MCP)
        ▼
   ┌──────────┐
   │    D     │  17 个 d_* 工具（只读 11 个）+ d_call 全量透传 + 6 个 MCP Prompts（1+13 零依赖）
   └────┬─────┘
        ├── 内置离线  d_analyze (audit / db_layout / impact / decode_xml / redteam_audit / cpu_select / validate_spec / preview_lad / validate_io_excel / plan_station)
        ├── A  tia-portal-mcp v1.4.1   HTTP 127.0.0.1:8000   47 工具            V15–V21.1
        ├── B  TIA_MCP_Delivery v2.7.11 stdio 子进程          238 工具(lite 65)   V20/V21
        ├── C  Czarnak tia-portal-mcp v4.5.0+ (可选自装)      21 工具(只读 9)     V21
        └── W  asckye Workbench v4.1.2+ (可选自装)            288–519 工具        V14 SP1–V21
```

零第三方 npm 依赖，仅需 Node 18+（包内自带 `runtime/node.exe`）。可旁挂官方只读文档服务器 `siemens-docs-mcp`（实时查询 `docs.tia.siemens.cloud`）与本地 Skills 互补。

## 为什么要有 D

三套 MCP 各管一段：A 会写紧凑 LAD、B 能建整套工程和 HMI、C 有内容哈希和跨引用。但它们是**互斥**的——同一时刻只能有一个进程 attach TIA Openness，否则抢会话报随机 rc 错误。

D 把会话与事务护栏收进代码：切上游自动断开上一个受管会话、跨进程锁与失锁停机、8000 端口指纹守卫、只读硬门禁与绑定预设、`OUTCOME_UNKNOWN` 禁重放、SCL 删前备份与编译门回滚、收尾防脏保存，以及 UTF-8/BOM 编码与落盘校验兜底。

## 模块结构（`1+13` 零第三方依赖）

- `gateway.js`：薄入口，唯一持有 `{ active, upstreams, callQueue }`、`buildTools` / `TOOLS` schema、`statusSnapshot`、`ensureUpstream` / `deactivate` / `setActive` / `callAnyTool`、轻处理器、MCP `tools/*` & `prompts/*` 调度，`module.exports` 透传纯函数供单测。
- `lib/utils.js`：无状态常量与纯函数（`slug`、`stripRoot`、`writeBlockFile`、`compileHasErrors`、`normalizeBlockTarget`、`versionFromPath` 等；`collectBlockFiles` 支持超预算文档整项省略而非静默截断；`fail()` 自动挂接人工介入分类）。
- `lib/upstreams.js`：`Upstream` / `HttpUpstream`（A）/ `StdioUpstream`（B/C/W，向 B/W 传播 `--read-only` 与 `TIA_MCP_READ_ONLY=1`，向 C v4.5.0+ 传播 `--access-mode read-only`）、`killTree` 与 `probePort8000` 端口指纹探测。
- `lib/lock.js`：`createLockManager`，管理 `active.lock`、`d.log` 审计与 `pending_recovery.json` 恢复挂起标记。
- `lib/connect.js`：`probeLocalTia`（单次 PowerShell 零进程采集注册表/PublicAPI/Portal/Openness 组，缓存 60s）、`checkIntegrityAndAssemblies`（Windows Low 完整性级别与 Openness 程序集实体检验）、`TargetInvocationException` 瞬时忙 3×1.5s 重试、`routeCandidates`、`handleDoctor`、`handleVersions`、`handleConnect`。
- `lib/blocks.js`：`handleReadBlock`（带 `diskVerification` 落盘检验与超限整项省略）、`handleWriteBlock`（支持 A/B 双上游 `lad-spec`、`.s7dcl` 静态防崩守卫、Know-How/库实例/F-Safety(G5) 防覆写守卫、Phase 0 预检 + XML 备份 + `CompileAndDiagnosePlc` 编译门 + 自动 XML 回滚 Saga）、`runPlan`（带 `OUTCOME_UNKNOWN` 标志）与纯函数导出。
- `lib/diag.js`：`d_diag` 统一诊断面板（TIA 在线状态探测 / 可选 PLC Web API `/api/jsonrpc` 含 `PlcProgram.Browse`·`PlcProgram.Read`·`Alarms.Browse` 及 IP 白名单守卫 / `pending_recovery.json` 与 `d.log` 审计尾部及 `usageSummary` 调用统计）。
- `lib/user_actions.js`：结构化「人工介入」错误分类器（11 类 Openness 无法自动处理的场景，命中时附加 `needs_user_action: true` 与 `user_action.steps`）。
- `lib/lad_builder.js`：LAD 紧凑规格编译器（`renderLadBlock` / `validateLadSpec` / `renderLadAsciiPreview`）、V20/V21 双栈方言与 V20 中文标题 `MultilingualText` 注入/回读（`injectSimaticMlMultilingualTexts` / `extractSimaticMlMultilingualTexts`），以及 `.s7dcl` 静态防崩溃守卫（`validateS7dclSource`）。
- `lib/safety.js`：只读模式（`--read-only` / `D_READ_ONLY=1` / `config.readOnly`）硬拦截与 `CallTool` 递归解包、绑定预设（`presets`）冲突检查、在线/下载 IP 白名单（`allowedOnlineTargets` / `D_ALLOWED_ONLINE_TARGETS`）、`OUTCOME_UNKNOWN` 禁重放判定、危险导出路径校验、以及 `.xml` / `.s7res` 落盘可读性检验。
- `lib/prompts.js`：原生 MCP Workflow Prompts（`tia_audit_project` / `tia_safe_edit_block` / `tia_block_impact` / `tia_diagnose_plc` / `tia_code_review` / `tia_handoff_deploy`），供不含本地 Skills 的客户端通过 `prompts/list` 与 `prompts/get` 调用。
- `lib/analyzer.js`：完全离线只读工程分析与综合套件 `d_analyze`（`audit` / `db_layout` / `impact` / `decode_xml` / `redteam_audit` / `cpu_select` / `validate_spec` / `preview_lad` / `validate_io_excel` / `plan_station`）。
- `lib/xlsx_io.js`：零依赖 OOXML `.xlsx`/`.csv` 读写器与 14 类点表/工艺步序表前置防呆校验器（含模糊表头/封面页跳过、`%IX`/`%QX` 位地址支持与 Excel「工艺步序」页解析）。
- `lib/station_gen.js`：通用步序表驱动的 S7-1500 整站综合生成器（工艺互锁 + 多步分支/单步超时 V20 中文 LAD `FB_StationSeq_LAD` + 生产零 `bSimMode` 旁路 + 黄金 UDT/FB + WinCC Unified 离散报警 + PLCSIM 验收 Harness）。

## 工具面（17 个，只读模式 11 个）

| 工具 | 作用与关键参数 |
|---|---|
| `d_status` | 查看启动状态、独占锁、外部接管标记（`external`）、`pendingRecovery` 与版本信息 |
| `d_doctor` | 一次性体检（`exclusive-lock`、`pending-recovery`、`port-8000`、`tia-installed`、`openness-group`、`integrity-level`、`openness-assemblies`、`running-portals`、`upstream-a/b/c`）。默认快速零拉起；支持 `deep`（实起 A）、`refresh`（跳过 60s 缓存）、`with_server_info`（探 MCP `serverInfo` 并配对 `DELETE` 清会话）、`clear_pending_recovery` |
| `d_versions` | 零进程探测已装 TIA 版本与路由建议；支持 `refresh` |
| `d_use` | 强制切到 `a` / `b` / `c`，自动断开上一个受管会话 |
| `d_list_tools` | 列出某上游的可见工具；B 上带 `filter` 时同时调 `FindTools` 查全量 238 工具 |
| `d_call` | **透传任意上游工具**；B 不在 lite 档的工具自动走 `CallTool` 转发；支持 `timeoutMs`、`retries` 指数退避（但变更类工具遇超时/断连按 `OUTCOME_UNKNOWN` 禁止自动重试）；前置校验危险导出路径；自动剥离 A `archive_project` 的 `.zap*` 后缀并在失败时附带 `needs_user_action` |
| `d_connect` | 按 `version` 或 `project_file_path`（`.apXX`）自动路由并连接；`TargetInvocationException` 瞬时忙自动 3×1.5s 重试；B 在进入 `OpenProject` 前遇基础设施失败自动保锁回落 A（传 `fallback: false` 可禁用）；支持 `plc_name` |
| `d_tree` | 读工程结构（`get_plc_inventory` / `GetProjectTree` / `browse_project_tree`） |
| `d_read_block` | 读块逻辑：`block`、`group`、`plc`、`format`、`fallback_to_xml`，返回 `content_hash`（SHA-256 乐观并发锁指纹，格式前缀如 `xml:`/`s7dcl:`/`logic:`/`a:`）与 `diskVerification`（非空及 `.xml`/`.s7res` 格式校验）。单文件超 `maxItemChars`（默认 `120000`，可用 `D_MAX_ITEM_CHARS` 调整）时整项省略（`omitted: true, content: null`, `content_hash: null`）避免静默截断。B 默认走 `DescribeBlockLogic`；传 `format: "s7dcl"` 时自动用 `GetBlocksWithHierarchy` 定位子组并导回，遇 V20 SCL 抛 `EngineeringNotSupportedException` 默认报错引导改用 `xml`（或传 `fallback_to_xml: true` 自动回退 `ExportBlock`） |
| `d_write_block` | 写块：支持 `block`、`format`（`scl`/`s7dcl`/`xml`/`lad-spec`）、`content`/`source_path`、`edits`（手术式局部补丁数组 `[{ old_text, new_text, replace_all? }]`，干跑与实写均返回 unified diff）、`res_content`、`inject_v20_titles`（V20 `lad-spec` 默认 `true`，自动回填中文网络标题/注释）、`plc`、`group`、`overwrite`、`read_back`（写后回读比对归一化差异）、`allow_protected_overwrite`、`allow_library_instance_overwrite`、`allow_ob_source`、`allow_unbacked_overwrite`、`allow_multi_block`、`on_compile_error`（`rollback` \| `keep`）、`confirm`。`lad-spec` 同时支持 A 与 B（B 自动编译为 `.s7dcl` + `<root />` `.s7res`），`.s7dcl`/`lad-spec` 内置防崩静态校验。默认 dry-run；支持 `expected_hash`（取自 `d_read_block.content_hash` 或 `"absent"`，不匹配按 `state_changed` 拒写并返回 `written_source_hash`/`written_hash`）；B 侧 `.scl` 与 `transactional: true` 下 `confirm: true` 走全事务备份与回滚 |
| `d_compile` | 编译并返回诊断（A: `compile_plc` / B: `CompileAndDiagnosePlc` / C: `compile_check`）；`plc` |
| `d_save` | 保存工程；存在 `pending_recovery.json` 时默认阻断以免覆盖磁盘旧块；支持 `allow_dirty_save` 与 `clear_pending_recovery` |
| `d_offline` | 转离线（`plc`） |
| `d_download` | 下载到 PLC（缺网卡/IP 直接报错；A 需 `allow_physical_plc: true`；支持 `allow_cpu_stop`、`start_cpu_after_download` 及可选 `password` / `plc_master_secret_password` / `module_read_password` / `module_write_password` 透传，`confirm`） |
| `d_finish` | 收尾三连：转离线 → 编译（`requireZeroErrors` 默认 `true`）→ 保存；存在 `pending_recovery.json` 时默认阻断保存（支持 `allow_dirty_save`） |
| `d_diag` | 统一诊断面板：`mode`（`all` \| `online` \| `plc_web` \| `audit`）。聚合 (1) TIA 上游在线状态（已连接时）；(2) 可选 PLC Web API `https://<plc_ip>/api/jsonrpc`（显式传 `plc_ip` 才调用且受 `allowedOnlineTargets` 约束，支持 `read_vars` / `browse_var` / `include_alarms`）；(3) `pending_recovery.json` 与 `runtime/d.log` 哈希链完整性（`chainIntegrity`）、审计尾部及 `usageSummary`。无需先 `d_connect` |
| `d_analyze` | 完全离线只读分析与整站综合套件（支持 `--read-only`）：`audit`（语义与安全审计）、`db_layout`（标准访问 DB 绝对偏移表）、`impact`（调用图与 XML 写追踪）、`decode_xml`（SimaticML `FlgNet` 折叠伪 SCL + `UId` 溯源）、`redteam_audit`（存量目录一键红队体检）、`cpu_select`（S7-1200/1500 选型）、`validate_spec`（工程 Spec 规则 + G5 安全门控）、`preview_lad`、`validate_io_excel`、`plan_station` |

`d_call` 是全功能的保证，B 维持默认 **`lite` 档（65 个可见工具）**：不在 lite 档的绝大多数 L2 工具会通过 B 的 `CallTool` 转发；但 B 源码 `McpServer.ToolBridge.cs` 会拒绝经 `CallTool` 转发 `InvokeObject`/`InvokeService(..., allowWrite: true)`，且编译门始终使用 `lite` 档内置的 `CompileAndDiagnosePlc`。

## 编码由网关兜住

`.scl` 含中文不加 BOM 会被博途按 GBK 读成乱码 + 假语法错误。`d_write_block` 按规则自动处理：

| 格式 | 规则 |
|---|---|
| `.scl` 纯 ASCII | 不加 BOM |
| `.scl` 含中文 | 自动加 BOM（`utf-8-sig`） |
| `.s7dcl` / `.s7res` / `.xml` | 一律加 BOM |

文件落在 `runtime/inbox/<时间戳>_<块名>/<块名>.<ext>`，块名保留单点（如 `FB_Motor.V2`）并用 `stripRoot()` 剥除 `Program blocks`/`程序块` 根前缀。

## 事务回滚、端口守卫与无人值守保护

- **跨进程独占锁** `runtime/active.lock`：原子创建（`O_EXCL` + Windows `renameSync` 短重试）+ 30 秒心跳续期（5 分钟无心跳判过期）。检测到失锁时，立即通过 `onLockLost` 清空 `active` 并停掉本进程托管的所有子进程。
- **SCL 覆盖事务与 `pending_recovery.json`**：
  1. B 侧 `.scl` `confirm: true` 先做 Phase 0 探测（`GetBlocksWithHierarchy` + `GetBlockInfo` + `DeletePlcBlock(dryRun: true)` + `parseSclDeclarations`），拦截 `Software units/`、`OB1/Main`、声明块名不匹配及多块源；若旧块 `IsConsistent=false` 默认 fail-closed（除非 `allow_unbacked_overwrite: true`）；手动固定块号会给出重置提示。
  2. 删前用 `ExportBlock` 导出 XML 备份至 `runtime/outbox/<stamp>_<slug>_backup/` 并校验 `<Document` 与 `sha256`；写入后用 `CompileAndDiagnosePlc` 验收；失败按 `on_compile_error`（默认 `rollback`）清残片并用备份 XML `ImportBlock` 恢复原组（组不存在先 `CreatePlcBlockGroup`，仍失败则退回根目录 `restored_to_root`）。
  3. 若连回滚都失败或中途失锁，落盘 `runtime/pending_recovery.json`（含 `manualRecovery` 指引），自动阻断 `d_save` 与 `d_finish`，直到同块重新写通自动清理、或人工恢复后传 `clear_pending_recovery: true`。
- **端口 8000 精确区分（`probePort8000`）**：`HttpUpstream` 启动前做 600ms TCP + `netsh excludedportrange` + `Win32_Process`/`netstat` + 无副作用 `POST /mcp` 指纹探测，区分 `free` / `excluded_by_os` / `own_managed` / `own_orphan` / `foreign_mcp` / `foreign_non_mcp`。非 MCP 占用或系统保留端口 `<2s` 早失败；外部 MCP 默认 fail-closed 拒接管，仅配置 `adoptExternal: true` 时接管（标 `external: true`，断开与清理时绝不 `killTree`）。
- **离线工程分析与整站综合套件（`d_analyze`）**：不连 TIA 即可离线运行，包含 `audit`（SCL/S7DCL/XML 语义与安全审计）、`db_layout`（标准访问 DB 绝对偏移）、`impact`（跨块调用图与 XML 写追踪）、`decode_xml`（SimaticML LAD/FBD 含定时器/计数器/算术定标/Sr-Rs/FB与FC Call 逆向折叠为伪 SCL + `UId`）、`redteam_audit`（存量老项目混合目录一键红队体检与中文报告）、`cpu_select`、`validate_spec`、`preview_lad`、`validate_io_excel`（含 Excel「工艺步序」页）与 `plan_station`（通用步序表驱动 V20 中文 LAD + 生产零 `bSimMode` 整站生成，100% 向后兼容 4 步模板）。
- **只读模式与安全护栏（`lib/safety.js` + `lib/prompts.js`）**：
  - 传入 `--read-only`、设 `D_READ_ONLY=1` 或在配置中设 `readOnly: true` 时，`tools/list` 隐藏 6 个写入工具（仅暴露 11 个只读工具），`d_call` 按分级表+`CallTool` 递归解包硬拒绝一切变更操作，并向 B/W 传播 `--read-only` / `TIA_MCP_READ_ONLY=1`、向 C 传播 `--access-mode read-only`。
  - 支持 `OUTCOME_UNKNOWN` 禁重放：写透传遇超时或断连立刻中止重试（哪怕传入 `retries > 0`），返回 `outcome_unknown: true, retry_prohibited: true`，强制先查现状。
  - 危险导出路径拦截（盘符根、`Windows`、`Program Files`、TIA 安装目录、`..` 穿越）与 `diskVerification` 导出落盘校验。
  - 暴露 6 个标准 MCP Workflow Prompts（`tia_audit_project`、`tia_safe_edit_block`、`tia_block_impact`、`tia_diagnose_plc`、`tia_code_review`、`tia_handoff_deploy`）。
- **哈希链审计日志** `runtime/d.log`：每行 JSON 带 SHA-256 `prev_hash` / `entry_hash` 哈希链，记录调用、锁失能、回退与恢复状态；超 5MB 自动轮转 `d.log.1`，并由 `d_diag(mode:'audit')` 的 `chainIntegrity` 自动验链。

## 配置（`d.config.json`）

- `defaultVersion` — B 的默认运行时版本（`"20"` / `"21"`）
- `readOnly`（可选）— 布尔值；设 `true`（或 `D_READ_ONLY=1` / `--read-only`）启动网关只读巡检模式
- `allowedOnlineTargets`（可选）— IPv4 字符串数组（或环境变量 `D_ALLOWED_ONLINE_TARGETS="ip1,ip2"`）；非空时限制 `d_download` 与 `d_diag(plc_ip)` 目标 IP
- `presets`（可选）— `{ "project_file_path": "...", "plc": "...", "export_dir": "..." }`：将 `project_file_path` / `plc` 从工具 schema 中移除并由网关硬注入，传入冲突值按 `preset_violation: true` 拒绝
- `limits.maxItemChars`（可选）— 响应单文件字符上限（默认 `120000`，亦可用 `D_MAX_ITEM_CHARS` 覆盖），超限整项省略且不返回 `content_hash`
- `upstreams.a` — HTTP 端口 8000 与 `spawn` 配置；可选 `"adoptExternal": true`（接管已有外部 MCP A）或 `"reclaimOrphan": true`
- `upstreams.b.byVersion` — 按版本选 `runtime/v20` 或 `runtime/v21`（保持默认 `lite` 模式，不传 `--profile full`）
- `upstreams.c.installed` — 装好 V21 + C (`Czarnak v4.5.0+`) 之后改成 `true`，命令为 `TiaMcpServer`
- `upstreams.w.installed` — 装好 `asckye/automation-engineering-workbench v4.1.2+` 后改成 `true`，命令指向 `TiaMcp.FoundationHost.exe`
- `preferences`（可选）— `{ "preferredLanguage": "LAD|SCL", "preferredBlock": "MAIN|FB_FC", "note": "..." }`，启动时动态注入 `d_connect` / `d_write_block` 的 `tools/list` 描述，便于不读 Skills 的宿主遵循工程规范

`runtime/node.exe` 为随包携带的 Node 22，宿主不需要系统装 Node。可通过环境变量 `D_GATEWAY_CONFIG` 与 `D_RUNTIME_DIR` 覆盖配置与运行期目录（便于测试隔离）。

## 宿主接入（10 类客户端）

包根目录 `install.js`（由 `安装.bat` 调用）支持 10 类主流客户端，防父目录误报、剥离 UTF-8 BOM、路径未变不写多余 `.bak-*`、更新时保留原有 `env` 并用临时文件 + `rename` 原子写：

| 宿主 ID | 客户端 | Windows 配置文件路径 | 格式风格 |
|---|---|---|---|
| `antigravity` | Antigravity | `%USERPROFILE%\.gemini\config\mcp_config.json`（兼容旧版 `.gemini\antigravity\mcp_config.json`） | `mcpServers` + 同步 skills |
| `gemini-cli` | Gemini CLI | `%USERPROFILE%\.gemini\settings.json`（仅文件存在时探测） | `mcpServers` |
| `claude-desktop` | Claude Desktop | `%APPDATA%\Claude\claude_desktop_config.json` | `mcpServers` |
| `claude-code` | Claude Code | `%USERPROFILE%\.claude.json`（仅查 `.claude.json` 或 `.claude` 目录） | `mcpServers`（可选同步 skills） |
| `cursor` | Cursor | `%USERPROFILE%\.cursor\mcp.json` | `mcpServers` |
| `vscode` | VS Code | `%APPDATA%\Code\User\mcp.json` | `servers`（含 `type: "stdio"`） |
| `codex` | Codex | `%USERPROFILE%\.codex\config.toml` | TOML `[mcp_servers.tia-gateway]`（单引号字面量 + `startup_timeout_sec = 120`） |
| `workbuddy` | WorkBuddy | `%USERPROFILE%\.workbuddy-ai\mcp.json` | `mcpServers` + 同步 skills（需界面点「信任」） |
| `opencode` | opencode | `%XDG_CONFIG_HOME%\opencode\opencode.json` / `%USERPROFILE%\.config\opencode\opencode.json` | `mcp.servers.tia` |
| `dsh` | DeepSeek Harness | `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` | YAML `- insert` (`id: mcp-tia-gateway`) |

常用安装器命令：
```powershell
.\runtime\node.exe ..\install.js --list
.\runtime\node.exe ..\install.js --dry-run
.\runtime\node.exe ..\install.js --host cursor,vscode --update
```

## 测试

```powershell
$env:D_RUNTIME_DIR = "$env:TEMP\tia_smoke"
.\runtime\node.exe .\smoke-test.js
```

全量运行**纯函数单测**（`utils`/`connect`/`blocks`）、**`F1–F14` Mock 故障注入矩阵**（基于临时 `D_RUNTIME_DIR`、临时 `D_GATEWAY_CONFIG` 与 `127.0.0.1:0` Mock StreamableHTTP/Mock B，覆盖事务回滚、`pending_recovery`、`B -> A` 回落、端口 8000 探测、`F12–F14` 编译/s7dcl/多块边界）以及 **B 离线校验**，**不需要 TIA 正在运行且不干扰宿主机 8000 端口**（具体断言总数与通过情况以脚本末尾输出为准）。

## 已知边界

- **C 没装**：本机没有 TIA V21 并完成启用时，`d_call('c', …)` 会明确报"未安装"。
- **不合并语义**：A 的 LAD spec、B 的 S7DCL、C/SimaticML 的 XML 是不同表达，D 不做互转；仅当 `d_read_block` 显式传 `fallback_to_xml: true` 且 B 在 V20 下读 SCL 命中 `EngineeringNotSupportedException` 时回退 `ExportBlock(xml)`。
- **独占是约定**：D 只在切服务器时主动断开受管会话。用户在 TIA 界面里手动开工程，D 不会去抢。
- **写块默认 dry-run**：`d_write_block` 不给 `confirm: true` 只返回计划，避免误写。
