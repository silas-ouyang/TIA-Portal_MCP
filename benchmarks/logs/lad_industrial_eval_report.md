# TIA Portal V20 梯形图（LAD）编程能力实测评估、Gateway D 修复与工业项目验证报告

**评估对象**: `D:\TIA_MCP\delivery\TIA-MCP-Gateway-D-v1.4.3`（基于 Gateway D v1.5.0 增量升级）  
**测试环境**: Windows + TIA Portal V20（Openness）+ Upstream B (`TiaMcpServer.exe` v2.7.11) + Upstream A (`tia-portal-mcp` v1.4.1) + PLCSIM Advanced V7.0 (`plcsim-adv-bridge.exe` + `以太网 4` `192.168.250.1/24`)

---

## 1. 基线故障率 vs 升级后结果对比

| 阶段 | 测试样本 / 场景 | 成功率 / 编译结果 | 主要失败原因 |
|---|---|---:|---|
| **升级前基线** (`lad_builder.js` 原始状态 + 真机 V20 `ImportFromDocuments`) | 10 组工业梯形图 Spec | **0 / 10 (100% 错误率)** | 1) 生成 V21 块头 `S7_PreferredLanguage := "LAD"`，V20 报 `Import failed. Block Language is not defined`（6/10）；2) 预检拒绝开分支 `end: null`、定时器/计数器空输出 `ET`/`CV`、混合语言字段且静默丢弃标题/注释（4/10） |
| **升级后** (`lad_builder.js` V20/V21 双栈 + `blocks.js` / `analyzer.js` / `gateway.js`) | 3 个复杂工业 LAD FB + OB1 `Main` + 2 个 IDB/tag/DB 全站联动 | **100% 导入通过，`0 Errors / 0 Warnings`** | 全量对齐 TIA V20 `.s7dcl`/`.s7res` 真实方言，`d_write_block(format: 'lad-spec', read_back: true)` 写后回读全通过，触发事务自动回滚后仍保持 `0E/0W` |

---

## 2. 真机探测确认的 TIA Portal V20 vs V21 `.s7dcl` / `.s7res` 兼容矩阵

通过真机 TIA Portal V20 Openness 实测（导入 → `GetBlockInfo` → `CompileAndDiagnosePlc`），以下差异已固化到 `gateway/lib/lad_builder.js`、`gateway/lib/blocks.js` 与 `skills/siemens-v20-ops/SKILL.md`：

| 语法 / 资源特性 | TIA Portal V20 实测结论 | TIA Portal V21 结论 | Gateway D 处理策略 |
|---|---|---|---|
| 块头语言属性 | 必须为 `{ S7_Optimized := "TRUE"; S7_Language := "LAD" }`（`S7_PreferredLanguage` 导入必败） | `S7_PreferredLanguage := "LAD"` | `dialect: 'v20'` 默认输出 `S7_Language`，`v21` 输出 `S7_PreferredLanguage` |
| `.s7res` 资源格式 | 仅支持 `<root />`（V21 YAML `MultiLingualTexts:` 报 `corrupted data or format might be invalid`；真机导出中文 XML 块同样产出 `<root />`） | YAML `MultiLingualTexts:` 支持标题与网络中文注释 | V20 默认降级为 `<root />` 并返回明确版本提示告警；若用户手动在 V20 `.s7dcl` 中引用未覆盖的 `MLC_*` 占位符则前置拦截 |
| 上升/下降沿指令 | `PBox( #mem )` / `NBox( #mem )`（0E/0W）；`P_Trig` / `N_Trig` 导入失败 | `P_Trig` / `N_Trig` / `PBox` | V20 自动渲染为 `PBox` / `NBox`，禁止在 `VAR_TEMP` 上挂接边沿位（`lad-edge-on-temp` 规则） |
| 并行分支与空引脚 | 开放式并行输出 `RUNG wire#w1 ... END_RUNG`（无尾部合流 wire）可 0E/0W 编译；`TON`/`TONR`/`TOF`/`TP`/`CTU`/`CTD`/`CTUD` 允许 `ET => ` / `CV => ` 空输出 | 支持 | 开放并联支路、空输出引脚、指令内联模板 `{ SrcType := ... }` 一等支持 |
| 崩溃与保留关键字防线 | 1) 导入 `Norm_X` 会直接导致 TIA V20 进程崩溃（`SoftwareContainer` 释放）；2) 参数命名 `en` / `eno` 编译报 `Tag #en not defined`；3) `.s7dcl` 内联 `//` 注释与混合 `{ S7_Language := "SCL" }` 网络导入失败；4) `ScaleX`、`Limit`、`InRange`、`OutRange` V20 导入失败 | V21 更宽容 | `lad_builder.js` 强制将 `Norm_X` 映射/规范为 `Normalize`（实测 0E/0W），拦截 `en`/`eno` 参数名，默认剥离 V20 `.s7dcl` 内联 `//` 注释，校验指令黑名单 |
| 支持的工业原语清单（均实测 V20 0E/0W） | `Contact`/`Not`/`Coil`/`S_Coil`/`R_Coil`、`SR`/`RS`、`TON`/`TONR`/`TOF`/`TP`、`CTU`/`CTD`/`CTUD`、`Eq`/`Ne`/`Gt`/`Ge`/`Lt`/`Le`、`Add`/`Sub`/`Mul`/`Div`、`Move`、`Normalize`、`Scale_X`、`Convert`、FC/FB 调用（`"FC"(...)` / `#inst."FB"(...)` / `"DB_Inst"(...)`） | 支持 | 全部纳入 `lad_builder.js` 并支持变量初始值与 `VAR CONSTANT` |

---

## 3. Gateway D 增量改进与实机捕获缺陷

在严格保留 Gateway D v1.5.0 既有能力（`analyzer.js`、`d_analyze`、`skills/*`、`install.js` 14 项自检、17 个工具 / 11 个只读）的前提下，完成以下增强：

1. **`gateway/lib/lad_builder.js`**：新增 V20/V21 双栈渲染、全工业原语、变量初值与 `VAR CONSTANT`、V20 `.s7res` 自动降级告警、静态工业审计告警（临时变量沿检测、混用线圈、缺失 `MLC_*`）以及离线 ASCII 梯形图预览（`renderLadAsciiPreview`）。
2. **`gateway/lib/blocks.js`**：
   - 将 Know-How / 库实例 / F-Safety 保护守卫统一抽为 `checkProtectedBlockB`，同步覆盖 `lad-spec` 与 `.s7dcl`；
   - 为 `lad-spec` 与 `.s7dcl` 补充 `transactional: true` 事务模式（删前 XML 备份 + `CompileAndDiagnosePlc` 编译门 + `on_compile_error: 'rollback'` 失败自动回滚重编译）；
   - **实机集成捕获并修复的严重缺陷**：在真机测试 `d_write_block(transactional: true)` 时发现，当新写入的 `.s7dcl` 在 `ImportFromDocuments` 后由 `CompileAndDiagnosePlc` 报错时，TIA V20 Openness 扁平化诊断 `Path` 常仅为 `"Network 9"`（无块名），旧版 `checkSclCompileDiagnostics` 将其误归入 `foreignErrors` 导致 `hasTargetErrors=false` 从而绕过自动回滚。已在 `blocks.js` 中新增 `isUnscopedDiagLocation()`，将无块名子路径（`Network N` / `Rung N` / `Line N` / `Interface` / `Static` / `Temp` 等）按 fail-closed 原则归入 `targetErrors`，同时保留 `工位B/OtherFB` 外块错误隔离；真机实测随后触发完整回滚（`state: "restored", residueRemoved: true, recompiled: true`）。
3. **`gateway/lib/analyzer.js` & `gateway/gateway.js`**：新增 `.s7dcl` 审计规则（`lad-edge-on-temp`、`lad-mixed-coil`、`lad-v20-header`、`lad-s7dcl-guard`）、`d_analyze(action: 'preview_lad')` 以及 `d_write_block` schema 的 `transactional` 参数。
4. **`skills/siemens-v20-ops/SKILL.md`**：同步第 4 节 TIA V20 `.s7dcl`/`.s7res` 实测语法与避坑清单。

---

## 4. 3 个典型工业 LAD 项目与实机验证情况

资产目录：`D:\TIA_MCP\benchmarks\lad_industrial\`（由 `build-industrial-lad.js` 生成 `.lad-spec.json`、`.s7dcl`、`.s7res`、`.vectors.json`）：

| 项目 | 规模 | 涵盖工业梯形图能力 | 离线 Harness Lint (`lad-harness.js`) | Gateway D 整站实机集成 (`test-gateway-lad-project.js`) |
|---|---|---|---:|---|
| `FB_LiquidMixer_LAD`（反应釜配料混料顺控） | 12 网络，7 用例，33 步 | 多步顺控状态机、高/中/低液位联锁、急停与热继保护、`TON` 混料与排空延时、超时故障锁存、手/自动无扰切换、`CTU` 批次计数 | PASS (0 Lint Errors) | `d_write_block(lad-spec)` PASS，`readBackOk: true`，OB1 调用编译 **0E/0W**；独立 Harness + 块编译 **0E/0W**（`DB_TestSummary=DB1`） |
| `FB_MultiStationSort_LAD`（多工位输送分拣系统） | 11 网络，7 用例，28 步 | 光电与激光测高分选、双工位气缸限位检测、气源与电机过载联锁、`TON` 推杆超时故障报警、分通道计数 | PASS (0 Lint Errors) | `d_write_block(lad-spec)` PASS，`readBackOk: true`，OB1 调用编译 **0E/0W** |
| `FB_DualPumpControl_LAD`（双泵恒压轮换供水） | 8 网络，7 用例，23 步 | `Normalize` + `Scale_X` 模拟量压力定标（`4-20mA / 0-27648` → `0-10 bar`）、断线报警、防干烧 `TON`、滞环启停、`PBox` 轮换计数 | PASS (0 Lint Errors) | `d_write_block(lad-spec)` PASS，`readBackOk: true`，`transactional: true` 正常提交 + 故障自动回滚实测 PASS，OB1 调用编译 **0E/0W** |

### Gateway D 整站实机闭环详情（`D:\TIA_MCP\benchmarks\runner\test-gateway-lad-project.js`）
通过全新隔离进程启动 `gateway/gateway.js`（`D_RUNTIME_DIR` 隔离于临时目录），实测真机 TIA V20 完整链路全部 **PASS**：
- `d_analyze(action: 'audit')` 与 `d_analyze(action: 'preview_lad')`（3802 字符 / 8 网络 ASCII 预览）；
- `d_use('b')` → `ConnectIsolated` → `CreateProject` → `AddDeviceWithFallback(6ES7 513-1AM03-0AB0, V3.0)`；
- `PlcBuildAndImport` 导入 34 个中文符号的 `Plant_IO` 变量表与 27 个成员的 `DB_PlantIO` 全局 DB；
- 3 个工业 LAD FB 全量通过 `d_write_block(format: 'lad-spec', confirm: true, read_back: true)` 并前置 `d_compile`（`0E/0W`）；
- `FB_DualPumpControl_LAD` 事务实测：正常更新 `backupState: "created"`；注入缺块错误（`FC_NonExistent_RollbackGate_Callee`）后编译门报错 `Path=Network 9` 并自动回滚（`state: "restored", residueRemoved: true, recompiled: true`）；
- 写入 3 个背景数据块（`DB_MixerInst`、`DB_SortInst`、`DB_PumpInst`）及 LAD `Main`（OB1 调用 3 个 FB 并绑定中文 IO 符号与 DB 字段）；
- `d_compile` → **`0 Errors / 0 Warnings`**，`d_finish` → **`finished: true` (`offline: true, compile: true, save: true`)**。

### PLCSIM Advanced V7.0 真机运行下载阻塞原因记录（如实汇报）
在尝试使用 PLCSIM Advanced V7.0（`以太网 4` `192.168.250.1/24`）对 3 个 LAD 块执行 `sharp7-s7-102` 真机扫周期验证时，定位到以下两项宿主机环境与上游工具链边界（未绕过任何安全检查）：
1. 仓库原有的自定义 PLCSIM 运行时 `backups\runtime_v20_custom_v278_plcsim\TiaMcpServer.exe`（具备 `CreateProject(supportSimulation: true)`、`SetPlcProtection`、`SetDeviceIpAddress` 与 `DownloadOptions.Hardware | Software`）因 2026-11-21 升级 `delivery` 至 v2.7.11 后被移至 `backups\`，其新路径不在 `HKLM:\SOFTWARE\Siemens\Automation\Openness\20.0\Whitelist\TiaMcpServer.exe` 白名单内，无头 `ConnectIsolated` 挂起超时（240s）。
2. 当前正式白名单内的 `delivery\...\v20\TiaMcpServer.exe`（v2.7.11）与 Upstream A（`tia-portal-mcp` v1.4.1）：
   - 对 `V3.0` / `V2.9` CPU 会因缺少 `SetPlcProtection` 而在 `CompileHardware` 触发 3 个 V20 安全向导错误（未配置机密数据密码/访问保护）；
   - 切换至 `6ES7 513-1AL01-0AB0`（`V2.6`）虽可将硬件编译清零至 `0E/2W`，但两者均未暴露工程级 `IsSimulationDuringBlockCompilation = true`（`supportSimulation`）开关，导致 Upstream A `download_to_plc(download_mode: 'hardware-software')` 返回 `download.state: "20"`，PLCSIM 实例 `LAD_E2E_*` 保持空载（`plcsim_run` 返回 `-52, IsEmpty`）。

> **用户侧解除 PLCSIM 运行阻塞的精确方式**：在 TIA Portal UI/Openness 弹窗中授权允许 `D:\TIA_MCP\backups\runtime_v20_custom_v278_plcsim\TiaMcpServer.exe`（或将 `supportSimulation` / `SetPlcProtection` / `DownloadOptions.Hardware | Software` 前移合入 `delivery` v2.7.11 并重新签名放行），随后直接运行：  
> `D:\TIA_MCP\delivery\TIA-MCP-Gateway-D-v1.4.3\gateway\runtime\node.exe D:\TIA_MCP\benchmarks\runner\run-plcsim-e2e.js --lad-dir D:\TIA_MCP\benchmarks\lad_industrial`

---

## 5. 现实工业工况适用性结论

- **梯形图（LAD）已可稳定胜任的现实工况**：
  - 联锁与安全链（急停 NC、过载保护、互锁、双信号一致性）、起保停与多工位步序状态机、定时器/计数器防呆控制（`TON`/`TONR`/`TOF`/`TP`/`CTU`/`CTUD`）、常规模拟量定标与报警（`Normalize` + `Scale_X` + 比较器）、多台设备轮换逻辑、以及 OB1 主程序调用各类底层 FB/FC 与中文全局 IO/DB 接线。
- **建议与 SCL 混用（LAD 调 SCL FB/FC）的边界工况**：
  - 变长数组/配方查表、FIFO 队列移位、通信报文解析/CRC 校验、复杂多分支数值 PID/滤波递推与字符串处理。由 SCL 封装为 `FB/FC` 并在 OB1/主控 LAD 中通过框调用方式编排，可同时兼顾调试可视化（现场电工在线监控触点/能流）与复杂算法可维护性。
