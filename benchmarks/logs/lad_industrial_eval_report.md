# TIA Portal V20 梯形图（LAD）编程能力实测评估、Gateway D 闭环升级与 PLCSIM 真机验证报告

**评估对象**: `D:\TIA_MCP\delivery\TIA-MCP-Gateway-D-v1.4.3`（Gateway D v1.5.0 + Upstream B v2.7.11 PLCSIM 前移合入版）  
**测试环境**: Windows + TIA Portal V20（Openness）+ Upstream B (`TiaMcpServer.exe` v2.7.11) + PLCSIM Advanced V7.0 (`plcsim-adv-bridge.exe` + `以太网 4` `192.168.250.1/24` ↔ `192.168.250.10`, CPU `6ES7 513-1AM03-0AB0` FW `V3.1`)

---

## 1. 基线故障率 vs 闭环升级后结果对比

| 阶段 | 测试样本 / 场景 | 编译与真机结果 | 核心变化与定位结论 |
|---|---|---|---|
| **升级前基线** (`lad_builder.js` 原始状态 + 真机 V20 `ImportFromDocuments`) | 10 组工业梯形图 Spec | **0 / 10 (100% 失败)** | V21 块头 `S7_PreferredLanguage` 导入必败、开分支与定时/计数器空输出被拒、`.s7res` 报损坏、V20 中文标题静默丢失 |
| **LAD 方言升级后** (`f5ad76a`) | 3 个工业 LAD FB + OB1 整站联动 | **编译 0E/0W**（PLCSIM 下载受阻于正式版缺 PLCSIM API） | `lad_builder.js` V20/V21 双栈与事务回滚落地，但正式版 `v2.7.11` 尚未合入 `supportSimulation` / `SetPlcProtection` / `DownloadOptions.Hardware` |
| **本次闭环升级后**（正式版 B v2.7.11 PLCSIM 合入 + 红队工艺加固 + V20 中文标题 XML 注入） | 3 个工业 LAD FB（24 用例 / 97 步）+ OB1 整站 + 中文标题回导 | **编译 0E/0W + PLCSIM 真机 24/24 PASS + 中文标题 100% 回读一致** | 打通「`.s7dcl` 导入 → XML 中文标题注入回导 → 编译 0E/0W → `DownloadToPlc(hardware_and_software)` → PLCSIM RUN → `sharp7-s7-102` 实机扫周期断言」全链路 |

---

## 2. 正式版 Upstream B v2.7.11 PLCSIM 能力前移合入

将 `backups/runtime_v20_custom_v278_plcsim/` 对应的全部 PLCSIM 能力无冲突前移合入正式版 `delivery/TIA-MCP-Gateway-D-v1.4.3/upstreams/b/tools/tiaportal-mcp`（v2.7.11，完整保留 `ReadOnlyPolicy`、`Software units`、递归交叉引用、Classic HMI 绝对地址等 v2.7.11 特性）：

- `CreateProject(..., supportSimulation: true)` 与 `SetProjectSimulationSupport`（写入工程级 `IsSimulationDuringBlockCompilationEnabled = true`）；
- `SetPlcProtection` / `GetPlcProtection` / `SetOnlinePlcMasterSecret`（放行 FW V3.1+ / V4.0 访问控制与机密组态向导）；
- `SetDeviceIpAddress` + `EverydayEditSpec` 严格 IPv4/掩码校验（直接写入 PROFINET 接口 IP 而无需重导 AML）；
- `DownloadToPlc(downloadMode: 'hardware_and_software', allowProtectionDowngrade: true, acceptUnencryptedSensitiveData: true)`（支持 `DownloadOptions.Hardware | Software` 与 V20 安全下载提示处理）；
- 离线 C# 单测 `TiaMcpServer.Tests`：**641 passed / 0 failed / 0 skipped**；Release 编译 0 错误并重新完成 Windows Openness 白名单授权；`benchmarks/runner/tia-mcp-client.js` 默认路径已切回正式版 `upstreams/b/runtime/v20/TiaMcpServer.exe`。

---

## 3. 3 个工业 LAD 块红队工艺漏洞修复与真机扫描 bug 捕获

通过红队审查及真机 PLCSIM 扫周期实跑，在 `benchmarks/lad_industrial/build-industrial-lad.js` 完成以下加固并补充回归向量：

| 工业 LAD 功能块 | 修复的红队工艺漏洞与真机扫周期捕获缺陷 | 新增 / 更新验证用例 |
|---|---|---|
| `FB_LiquidMixer_LAD`（12 网络，8 用例，37 步） | 1) **红队加固**：自动进料步 10（`valveA`）与步 20（`valveB`）串联硬联锁 `I_Contact(#levelHigh)`，防止中液位失效时溢流；<br>2) **PLCSIM 真机捕获**：N5 原先在同网络先复位 `#statStopReq` 再分支判断 `I_Contact(#statStopReq)`，导致周期末停机在同一扫描周期被重进 Step 10；引入 `#tempDone45` 解耦判定与清零顺序。 | `TC08_AUTO_FILL_OVERFLOW_INTERLOCK_MED_SENSOR_FAIL`（中液位失效且高液位触发时立即止料）；`TC03_CYCLE_END_STOP_REQUEST` 真机 PASS |
| `FB_MultiStationSort_LAD`（11 网络，8 用例，32 步） | **红队加固**：新增 `#tempDualLimConflict` 临时汇总位，并在 N2 故障复位网络串联 `I_Contact(#tempDualLimConflict)`，彻底消除限位卡死时按复位键触发的闪烁抖动。 | `TC08_DUAL_LIMIT_STUCK_RESET_BLOCKED`（A/B 双限位卡死期间 `faultReset` 阻断，排除后允许复位） |
| `FB_DualPumpControl_LAD`（8 网络，8 用例，28 步） | 1) **红队加固**：4–20mA 断线阈值改为 S7-1500 工程欠量程 `< -4864`（`0` 附近微小负零漂如 `-50` 钳位为 `0.0 bar` 而不误停机）；增加 `lowPressBar >= highPressBar` 参数非法锁存（`faultCode = 5`）并阻断带病复位；<br>2) **PLCSIM 真机捕获**：原 N1 在 N3 故障复位前赋值 `#pressureBar`，导致故障恢复首周期 `pressureBar` 滞后 1 拍仍为 `0.0`；已将该输出映射移至 N8（复位之后）。 | 更新 `TC04_SENSOR_WIRE_BREAK_AND_OVERRANGE`（`-50` 钳位不跳停，`-5000` 报警断线）；新增 `TC08_INVALID_PRESSURE_PARAM_PROTECTION` |

---

## 4. Gateway D V20 中文网络标题与注释自动化回填方案

针对 TIA Portal V20 `.s7res` 不兼容 YAML 多语言文本导致 `.s7dcl` 丢网络中文标题的痛点，在 `gateway/lib/lad_builder.js`、`gateway/lib/blocks.js` 与 `gateway/gateway.js` 落地 **`.s7dcl` 导入 → SimaticML XML 注入 `MultilingualText` → `ImportBlock` 回导** 自动化链路（`inject_v20_titles: true` 默认开启）：

1. **纯函数与防碰撞设计**（`lad_builder.js`）：
   - `injectSimaticMlMultilingualTexts(xmlText, spec)`：扫描原 XML 全文最大十六进制 `ID` 并顺序递增分配新 `ID`，识别原 XML 中实际启用的工程 `<Culture>`（如 `zh-CN`），校对 `CompileUnit` 与 `lad-spec.networks` 数量一致（不一致 fail-closed），精确更新/补建块级及每个网络级 `<MultilingualText CompositionName="Title|Comment">` 并转义 XML 特殊字符；
   - `extractSimaticMlMultilingualTexts(xmlText)`：支持块与各网络多语言文本回读提取；
   - 修复 `gateway/lib/utils.js` 中 `writeBlockFile` 未剥离输入自带 `\uFEFF` 导致双 BOM 引发 `ImportBlock` 第 1 行报“根级别上的数据无效”的问题。
2. **事务模式与编译门**：
   - 在 `d_write_block(format: 'lad-spec', transactional: true, confirm: true)` 下：`ExportBlock`（删前备份）→ `ImportFromDocuments` → `CompileAndDiagnosePlc` → `ExportBlock` → 注入中文标题 → `ImportBlock` → 最终 `CompileAndDiagnosePlc` 编译门（任一环节失败触发 `performRollback` 自动回滚）。

---

## 5. 实机与离线验收门禁结果（全部实测通过）

### 5.1 PLCSIM Advanced V7.0 真机扫周期验收（`benchmarks/logs/lad_industrial_plcsim_report.md`）
执行命令：`node.exe benchmarks/runner/run-plcsim-e2e.js --lad-dir benchmarks/lad_industrial`

| ID | 块名 | 编译 | DB# | 用例 (Pass/Exec/Plan) | 步数 | 读取通道 | 结果 |
|---|---|---|---|---|---|---|
| IND03 | `FB_DualPumpControl_LAD` | `0E/0W` | DB1 | **8 / 8 / 8** | 28 | `sharp7-s7-102` | **PASS** |
| IND01 | `FB_LiquidMixer_LAD` | `0E/0W` | DB1 | **8 / 8 / 8** | 37 | `sharp7-s7-102` | **PASS** |
| IND02 | `FB_MultiStationSort_LAD` | `0E/0W` | DB1 | **8 / 8 / 8** | 32 | `sharp7-s7-102` | **PASS** |

- **汇总**：**3/3 块通过（24/24 用例、97/97 步全通过）**，测试完成后 PLCSIM 实例已清零（`registeredInstances: []`）。

### 5.2 Gateway D 整站集成与 V20 中文网络标题回导真机验证（`benchmarks/runner/test-gateway-lad-project.js`）
- `FB_LiquidMixer_LAD`（12 网络）、`FB_MultiStationSort_LAD`（11 网络）、`FB_DualPumpControl_LAD`（8 网络）及 OB1 `Main`（4 网络）全部 `v20TitleInjection.ok === true`；
- 对每个块执行 `d_read_block(format: 'xml')` 并以 `extractSimaticMlMultilingualTexts` 解析核验：全部块级标题/注释与全部网络级中文标题/注释 **100% 一致**；
- `FB_DualPumpControl_LAD` 事务正常更新 + 缺块错误注入自动回滚（`state: "restored", residueRemoved: true, recompiled: true`）均 PASS；
- 整站 `d_compile` 返回 **`0 Errors / 0 Warnings`**，`d_finish` 返回 **`finished: true`**。

### 5.3 离线测试门禁
- `gateway/test-gateway-offline.js`：**26/26 通过**
- `gateway/smoke-test.js`：**90/90 通过**
- `benchmarks/runner/test-lad-harness.js`：**9/9 通过**
- `benchmarks/runner/validate-vectors.js --strict`：**PASS**
- `install.js --dry-run`：**14 项自检全过**
- `TiaMcpServer.Tests`：**641 passed, 0 failed, 0 skipped**
