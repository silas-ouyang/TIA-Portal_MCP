---
name: plc-code-analysis
description: >
  离线 PLC 代码安全与质量审查（源自 Czarnak/totally-integrated-claude & simaticml-decoder & asckye）。
  支持 SCL/ST、SIMATIC SD (.s7dcl/.s7res) 与 SimaticML XML 三种格式，先解码/静态审计再输出按严重性分级的缺陷报告。
---

# plc-code-analysis — 离线 PLC 代码安全与质量审查

本 Skill 用于对**已导出的或用户粘贴的** PLC 程序块进行多维度安全与工程质量审计（只读、不改 TIA 工程）。

## 1. 输入格式识别与预处理

| 输入格式 | 识别特征 | 预处理动作 |
|---|---|---|
| **Raw SCL / ST** | `.scl` / `.st` 文本（`FUNCTION_BLOCK` / `FUNCTION` / `ORGANIZATION_BLOCK` / `DATA_BLOCK`） | 直接调用 `d_analyze(action: "audit")` |
| **SIMATIC SD (V20/V21)** | `.s7dcl` + `.s7res` 资源文件 | 合并资源文本，调用 `d_analyze(action: "audit")` 核查规则 |
| **SimaticML XML** | `<Document>` / `<SW.Blocks.FB|FC|OB>` / `<FlgNet>` | 先调用 `d_analyze(action: "decode_xml")` 将梯形图网表（支持 `Contact`/`PBox`/`NBox`/`Coil`/`SCoil`/`RCoil`/`SR`/`RS`/`TON`/`TOF`/`TP`/`TONR`/`CTU`/`CTD`/`CTUD`/`ADD`/`SUB`/`MUL`/`DIV`/`MOD`/`MOVE`/`Convert`/`Normalize`/`Norm_X`/`Scale_X`/比较器含 `pre` 串联使能/FB 与 FC `<Call>` 实参绑定）折叠为带 `UId` 溯源的可读伪 SCL，再调用 `d_analyze(action: "audit")`。对 `unfoldedParts` 告警元件**必须人工核对原 XML**，绝不靠猜 |

针对导出的存量老项目整个目录（混合 XML / SCL / S7DCL），可直接一键调用：
- `d_analyze({ action: "redteam_audit", dir: "<导出目录>", target: "<可选关注符号/块名>" })` —— 自动串联 XML 逆向解码 + 静态审计 + 跨块引用与影响分析，检出双线圈（`xml-double-coil`）、孤立死块（`orphan-block`）、标准访问 DB（`standard-access-db`）、Know-How 保护块、未解析元件及只写未读/只读未写符号，输出分级问题清单与中文体检报告（`summaryMarkdown`）。

若要单独评估多个文件间的跨块调用、未读只写变量与变更爆炸半径，调用：
- `d_analyze({ action: "impact", dir: "<导出目录>", target: "<目标块或符号>" })`
若需核对非优化标准 DB 的绝对偏移地址（例如对接 HMI 绝对地址或通信协议），调用：
- `d_analyze({ action: "db_layout", content: "<DB源码或XML>", udtContents: [...], dbNumber: 10 })`

## 2. 审查清单（按严重性分级）

### 🔴 Error（必须修复，否则运行逻辑必然出错）
1. **`stateful-on-temp`**：定时器（`TON`/`TOF`/`TP`/`TONR`）、计数器（`CTU`/`CTD`/`CTUD`）、边沿检测（`R_TRIG`/`F_TRIG`）或自锁触发器声明在 `VAR_TEMP` 中（每扫描周期清零）。
2. **输出未定义写路径 / 双线圈覆盖**：同一输出变量在多分支互斥缺失下被无条件多次写值（`duplicate-output-write`）。
3. **跨块/安全边界违反**：非授权修改 F-Safety 安全块（`F_LAD` / `F_FBD` / `F_DB`）。

### 🟡 Warning（高风险工程隐患）
1. **`state-machine-deadend` & `case-missing-else`**：`CASE` 跳到未定义状态标签，或缺少 `ELSE` 默认容错分支。
2. **`unbounded-loop`**：`WHILE` / `REPEAT` 循环缺乏显式有界计数器或 `EXIT` 退出路径（看门狗 OB80/STOP 风险）。
3. **`direct-io-in-fb-fc`**：在可复用 FB/FC 内部硬编码 `%I`/`%Q`/`%M` 绝对地址，破坏多实例复用性。

### 🔵 Info（可维护性与交接提示）
1. **状态分支无转移**：`CASE` 分支内未重赋值状态变量（确认是否为刻意驻留态）。
2. **`safety-block-detected`**：F-Safety 安全块提醒（需持证安全工程师人工复核）。
3. **只写未读 / 只读未写符号**：通过 `d_analyze(action: "impact")` 返回的 `writeOnlySymbols` 与 `readWithoutWriteSymbols` 识别死代码或漏接线。

## 3. 输出报告模板

每条发现必须给出可追溯证据（`file`、`block`、`line` 或 XML `UId`、`symbol`、影响与最小修复方案），禁止脱离源码凭空猜测。
