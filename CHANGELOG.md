# 更新记录 / Changelog

记录 **TIA-MCP-Gateway (`TIA-Protal_MCP`)** 各里程碑版本的主要改动与实测情况。
说明：为了保持现有 AI 客户端 MCP 路径和 Windows Openness 授权有效，交付目录与压缩包名称仍保持为 `delivery/TIA-MCP-Gateway-D-v1.4.3/`（`TIA-MCP-Gateway-D-v1.4.3.zip`）。

---

## [1.6.0] - 2026-12-06

### 新增与实测
- **TIA V20 × PLCSIM Advanced V7.0 × Factory I/O 3D 联合仿真**（`benchmarks/logs/fio_sorting_cosim_report.md`）：
  - 在 `Sorting by Height (Basic)` 场景完成闭环验证（CPU `6ES7 513-1AM03-0AB0` V3.1，生产编译 `0E/0W`，`d_finish=true`）。
  - 完成 **9/9** 次真实 3D 分拣（高件 5、低件 4，3D 柜门计数 `%QW30 = 9`），并跑通 **3 类故障注入**：运行中拍急停（`0x8402`，输出立即清零且松开不自启）、8 秒卡料/断线超时保护（`0x8401`）、传感器逻辑冲突（`0x8403`，未排除故障前拒绝复位，排除后恢复），全程记录 184 帧遥测数据。
- **Excel 点表与通用工艺步序 V20 中文 LAD 整站生成**（`station_gen.js`、`xlsx_io.js`、`benchmarks/logs/generic_seq_station_e2e_report.md`）：
  - 支持读取 JSON `sequence` 或 Excel `.xlsx`「工艺步序」页，自动生成支持传感器触发、定时跳转、条件分支、并行输出、单步超时保护（`bSeqTimeoutFault`）、批次计数及 `#tempCurStep` 防连跳的 `FB_StationSeq_LAD`。
  - 移除生产代码中的 `bSimMode` 旁路，补齐 `%IX`/`%QX` 位地址解析并修正气缸角色推断。
  - 在 48 点 6 步新工艺 `SmartSort_Inspect_S7_1500` 上编译 `0E/0W`（15 条 WinCC Unified 报警，中文 LAD 标题回读一致），PLCSIM V7.0 **9/9** 场景通过；同时保持原有 4 步模板 `AutoLine_Assembly_S7_1500` 兼容（**7/7** 通过，`benchmarks/logs/excel_station_e2e_report.md`）。
- **上游 B `v2.7.11` 补齐 PLCSIM V7.0 能力 & 工业 LAD 闭环**（`benchmarks/logs/lad_industrial_eval_report.md`、`benchmarks/logs/lad_industrial_plcsim_report.json`）：
  - 将 `supportSimulation`、`SetPlcProtection`/`GetPlcProtection`、`SetDeviceIpAddress` 与 `DownloadToPlc(hardware_and_software)` 前移合入正式版 B `v2.7.11`，C# 单测 `TiaMcpServer.Tests` **641/641** 通过。
  - 新增 V20/V21 LAD 方言双栈（`lad_builder.js`）、`d_write_block(format: 'lad-spec', transactional: true)` 失败自动回滚、`preview_lad` ASCII 预览，以及 V20 中文 `MultilingualText` 网络标题 XML 注入回读验证（100% 一致）。
  - 3 个工业 LAD 功能块（`FB_DualPumpControl_LAD`、`FB_LiquidMixer_LAD`、`FB_MultiStationSort_LAD`）在 PLCSIM V7.0 上 **24/24 用例、97/97 步**通过，`0E/0W`。
- **真机 V20 SimaticML XML 逆向解码与红队体检**（`analyzer.js`、`benchmarks/logs/v20_xml_decode_report.md`）：
  - `decode_xml` 支持折叠 `TON`/`TOF`/`TP`/`TONR`、`CTU`/`CTD`/`CTUD`、四则运算/Move/Convert、`Normalize`/`Norm_X`/`Scale_X`、比较器串联、边沿/SR-RS 与 FB/FC `<Call>` 调用，真机导出块解码 `unfoldedParts = 0`。
  - 新增 `redteam_audit` 一键扫描存量工程目录并生成中文体检摘要报告（示教工程 `LOW`，`0E/0W/0I`）。

### 修复
- `analyzer.js`（`decode_xml`）：修复 `TONR.R`、`CTUD.CD` 及 `<Call>` 引脚连接 `<IdentCon>` 变量或 `<OpenCon>` 时的解析逻辑，实连变量正常还原、未连线可选引脚直接省略（不再输出 `:= ?`）；新增 `formatNetworkHeader` 避免 `// Network N: Network N:` 重复前缀。
- `utils.js`：修复 `writeBlockFile` 重复叠加 UTF-8 BOM 导致 XML 导入第 1 行报错的问题。
- `blocks.js`：为上游 B 超过 20k 字符的 `GetExport` 响应增加自动翻页拼接。

---

## [1.5.0] - 2026-12-05

- 新增完全离线的 `d_analyze` 工具集（`audit`、`db_layout`、`impact`、`decode_xml`、`cpu_select`、`validate_spec`），可在 `--read-only` 或无博途环境下运行。
- 增加上游 C（Czarnak `v4.5.0+`，传播 `--access-mode read-only`）与可选上游 W（asckye `v4.1.2+`）路由。
- 新增 `allowedOnlineTargets` / `D_ALLOWED_ONLINE_TARGETS` 在线 IP 白名单、F-Safety（G5）覆写门控、2 个审查/选型 Skill（`plc-code-analysis`、`tia-cpu-and-spec`）以及共 6 个原生 MCP Prompts。

---

## [1.4.4] - 2026-11-28

- `d_write_block` 新增 `edits` 局部补丁与 unified diff 预览、`read_back` 写后比对、`expected_hash` 乐观并发锁及 Know-How / 库实例保护拦截。
- `lock.js` / `diag.js` 增加 SHA-256 哈希链审计日志 `runtime/d.log`（含 `chainIntegrity` 验链与 `usageSummary`），`d_diag` 支持读取 PLC Web API（`PlcProgram.Browse` / `Read`、`Alarms.Browse`）。
- 完善 `install.js` 对 10 类 AI 客户端的无损检测与幂等合并配置。

---

## [1.4.3] - 2026-11-13 ~ 2026-11-21

- 完成网关 D（`1+10` 零依赖架构）与上游 B `v2.7.11` 整合：跨进程 `active.lock`、8000 端口指纹探测、进入 `OpenProject` 前 `B -> A` 保锁回退、SCL 写前 XML 备份与编译失败自动回滚、`pending_recovery.json` 保护、只读模式、`presets` 锁定、`OUTCOME_UNKNOWN` 禁重放与 11 类 `needs_user_action` 指引。
- 完成 15 个黄金 SCL 块 + `UDT_HMI_*` + 4 个 LAD XML 块的 TIA V20 + PLCSIM Advanced V7.0 闭环基准测试（**19/19 块、138/138 用例**通过，`0E/0W`）。
