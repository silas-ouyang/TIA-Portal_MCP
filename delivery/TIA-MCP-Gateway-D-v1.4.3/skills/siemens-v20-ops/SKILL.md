---
name: siemens-v20-ops
description: 西门子 TIA Portal V20 的实操约束与坑位清单。涉及 V20 工程的块读写、LAD 生成、硬件改参、在线下载、WinCC Unified 绑定时先读本文件，避免用 V21 的做法在 V20 上踩空。含本机路径、程序集结构、编码规则、版本分水岭与排错顺序。
---

# TIA Portal V20 实操规则

V20 和 V21 不是"版本号差 1"，是**两套 API 形态**。很多在 V21 上理所当然的做法，在 V20 上直接失败。
本文件只记 V20 的差异和坑，通用工程规则见 `plc-skill`，MCP 操作规则见 `tia-portal-ops`。

每条规则后面标了来源：`[A]` = tia-portal-mcp v1.4.1 的服务端指令，`[B]` = TIA_MCP_Delivery v2.7.11 的 skill/能力矩阵，`[实测]` = 本机验证；如需实时检索西门子官方最新文档/错误码，可直接调用旁挂的 `siemens-docs`（`search_docs` / `read_page`）。

## 1. 环境与程序集事实（先记住，省很多试错）

| 项 | 值 | 来源 |
|---|---|---|
| 安装根 | TIA V20 安装可能位于自定义盘符/目录（不一定在 `C:\Program Files\Siemens`），运行先看 `d_doctor` / 注册表探测结果 | 实测 |
| Openness 目录 | `<TIA_V20_ROOT>\PublicAPI\V20`（**没有 `net48` 子目录**，DLL 直接在这层） | 实测 |
| 程序集 | `Siemens.Engineering.dll` + `Siemens.Engineering.Hmi.dll`（V20 程序集版本 `2000.0.x`） | 实测 |
| 程序集形态 | **单体 DLL**，没有 V21 的 `Base` / `Step7` / `WinCCUnified` 拆分 | [B] + 实测 |
| 多版本共存 | 若同时装有 V16/V20 等多版本，可用 `d_versions` 查看并按 `.apXX` 后缀自动路由 | 实测 |

**推论**：任何按 V21 拆分程序集写的工具（比如 Czarnak 那套要求 `Siemens.Engineering.Base.dll`）在 V20 上**加载即失败**，不是配置问题。要用 V20，只能选按单体 DLL 编译的实现（B 的 `runtime/v20`，或 A）。

## 2. 语言与编码

### 2.1 默认语言（**分上游，不要一刀切**）

V20 工程在网关 D 上**默认路由到 B**，所以不能把 A 的策略当全局规则：

- **走 A 时**：默认 LAD + 中文网络注释 + 全部逻辑进 Main(OB1)。要改 SCL 必须说明理由。`[A]`
- **走 B 时**：按 UDT + GlobalDB + FB/FC 模块化组织，LAD 与 SCL 按网络职责分工，**不强制 LAD** `[B]`
- **无论走谁**：`McpGuides.cs:89` 严禁把 OB1 放进 B 的 `.scl` 外部源——会和 CPU 自动生成的 OB1 冲突，整批原子回滚。B 上写 OB 只能走 `.s7dcl` 或 XML。

### 2.2 编码（这是 V20 上翻车最多的地方）

| 文件 | 编码 | 后果 |
|---|---|---|
| `.scl` 纯 ASCII | UTF-8 **无 BOM** | 正常 |
| `.scl` 含中文 | UTF-8 **带 BOM** | 不加 BOM 会被按 GBK 读成乱码，然后报**假语法错误**（`BEGIN invalid` 之类），浪费大量时间 | 
| `.s7dcl` / `.s7res` | UTF-8 **带 BOM** | 同上 |
| 块 / UDT / 变量表 XML | UTF-8 **带 BOM** | 同上 |

`[B]` 的 `WritePlcSclSourceFile` 描述里明确写 "UTF-8 WITH BOM, so Chinese comments are not imported as mojibake/乱码"。

**实操建议**：含中文的块优先走 `.s7dcl` 或 XML，别用 `.scl` 赌编码。网关 D 的 `d_write_block` 已按此规则自动加 BOM。

## 3. LAD 生成：V20 有 Update 分水岭

- **紧凑 LAD 自动路径要求 V20 Update 4 及以上**。`[A]`
- V15–V19 只能导入**同版本 TIA 导出的 LAD SimaticML XML**，不能走自动生成。`[A]`
- 只有用户明确同意才改用 SCL，不得静默换语言。`[A]`

**所以第一件事是确认 Update 号**：Update 4 以下，LAD 只能"照抄一份同版本导出的 XML 再改"，不能指望工具从零生成。

## 4. 块导入导出：V20 **支持** .s7dcl，不要退回手写 XML

> 修订说明：本节初版根据 B 工具描述里的 "PREFERRED on V21+" 反推"V20 不该用 s7dcl"，**这个推论是错的**。
> 经核对 B 的源码（`Portal.Blocks.cs`、`Capability.cs`）：`ExportAsDocuments` / `ImportFromDocuments`
> 的版本判断是 `TiaMajorVersion >= 20`，**V20 就正式支持**，"PREFERRED on V21+" 只是沿用的历史文案。

正确结论：

- **V20（含 Update 4+）完全支持 `.s7dcl`（SIMATIC SD 格式）的导入导出。** `[B 源码]`
- 无论 V20 还是 V21，**都不要手写 LAD 的 SimaticML FlgNet XML**——UId 进制与连线图极易报错，是导入失败的头号原因。`[B]`
- V20 **拒绝**带 V21 token 的 SimaticML XML。`[B]`

写块的正确优先级：

| 场景 | 用什么 |
|---|---|
| 简单块 / DB / UDT / 变量表 | `PlcBuildAndImport`（声明式，最稳） |
| 已有 LAD 逻辑要改 | `.s7dcl` + 配对的 `.s7res`（**含标题/中文注释时两个文件都必须有**） |
| 只有 V20 Update 4 以下，或要回灌原样导出的 XML 备份 | `ImportBlock` / `import_program_blocks`（XML） |
| 复杂算法 | SCL（含中文必须带 BOM） |

**`.s7dcl` 的四条硬约束**（全部来自 B 源码与真机 V20 实测，违反任一条都会失败或静默出错）：

1. **V20 vs V21 块头与 `.s7res` 分水岭（重要实测）**：
   - **TIA V20 块头必须写 `S7_Language := "LAD";`**（写 `S7_PreferredLanguage := "LAD"` 会报 `Import failed. Block Language is not defined`）；V21 才用 `S7_PreferredLanguage`。
   - **TIA V20 `.s7res` 仅支持空占位 `<root />`**——实测 V20 导入 YAML `MultiLingualTexts:` 会报 `The resource file contains corrupted data or format might be invalid`（V21 才用 YAML `.s7res`）。同时 V20 `.s7dcl` 正文不支持 `//` 注释及混合 `{ S7_Language := "SCL" }` 网络。如需在 V20 上保留块/网络中文标题与注释，网关 `d_write_block(format:'lad-spec')` 默认启用 `inject_v20_titles: true`：**先导入 `.s7dcl` + `<root />` →（必要时预编译）`ExportBlock` 导出 SimaticML XML → 按工程实际激活语言自动注入 `MultilingualText(Title/Comment)` → `ImportBlock` 回导（并可配合 `transactional: true` 跑编译门与自动回滚）**，已真机验证 `0E/0W` 且回导可读回完整中文标题（传入 `inject_v20_titles: false` 可关闭回填）。
2. **`S7_NetworkTitle` / `S7_BlockTitle` 绝对不能直接内联中文**——会导致**静默导入 0 个块**（不报错，但什么都没进去）。V21 下标题中文必须放进 `.s7res` 的 `MLC_*` 引用。`[B: McpGuides.cs:57]`
3. **每个 NETWORK 前面必须紧跟一行 pragma**：`{ S7_Language := "LAD" }`（或 V21 下的 `"SCL"`），漏掉必报语法错误。`[B: McpGuides.cs:108]`
4. **V20 真机验证通过的 `.s7dcl` LAD 指令名与模板语法**（与 V21 差异极大）：
   - 边沿：`PBox( #mem )` / `NBox( #mem )`（V20 不认 `P_Trig`/`N_Trig`）。
   - 行内模板：V20 必须写在指令名后花括号里（如 `Add{ Card := 2; SrcType := Int; DisableENO := TRUE }( IN1 := ..., IN2 := ..., OUT => ... )`、`Move{ Card := 1; DisableENO := TRUE }( IN := ..., OUT1 => ... )`、`Gt{ SrcType := Int }( IN1 := ..., IN2 := ... )`、`#t.TON{ time_type := Time }( PT := ..., ET =>  )`）。
   - 模拟量定标：**必须用 `Normalize`（严禁用 `Norm_X`，实测 V20 导入 `Norm_X` 会直接让 TIA Portal 崩溃！）** 配合 `Scale_X`、`Convert`、`Sub`/`Mul`/`Div`、`SR( operand := #m, R1 := #r )`、`RS( operand := #m, S1 := #s )`。
   - 保留字禁区：接口变量名严禁取 `en` / `eno`（与使能端保留字冲突，编译报 `Tag #en not defined`）。
   - **并联与分支输出**：支持闭合 OR 支路（`RUNG wire#powerrail ... END_RUNG wire#w1`）及**开分支多输出**（`RUNG wire#w1 ... END_RUNG`）。

**关键约束**：`.s7dcl` 里只要有 `MLC_*` 引用（标题、中文注释都会产生），同一目录下必须同时有
UTF-8 带 BOM 的 `<块名>.s7res`，否则 `ImportFromDocuments` 必败。网关 D 的 `d_write_block`
用 `res_content` 参数处理这一点。

**另一个坑**：块名里的点（如 `FB_Motor.V2`）在 B 上是**有意义的**——`ImportFromDocuments` 用传入的
`fileNameWithoutExtension` 去工程里反查原块号，名字被改掉就会丢原编号并被重新编号。所以网关 D 的
`slug()` 只过滤连续点号和首尾点，**保留块名中间的单点**。

另外几条来自 B 源码的硬事实：

- `ImportPlcExternalSource` 对**已存在的同名外部源**会报 `"The name is not unique"`——必须先 `DeletePlcExternalSource`。
- `GenerateBlocksFromExternalSource` **不会覆盖工程中已有的同名块**（只更新时间戳，代码仍是旧的），
  更新已有块要走 `ImportFromDocuments(importOption: 'Override')` 或先删块。走网关 `d_write_block(format:'scl', confirm:true)` 时，网关已内置 **Phase 0 预检 → 删前 XML 备份 → 删除重建 → `CompileAndDiagnosePlc` 编译门 → 失败自动 XML 回滚**（连回滚都失败会写 `pending_recovery.json` 并阻断 `d_save`/`d_finish`）。另外正向 `.scl` 覆盖后手动固定块号（`AutoNumber=false`）在默认 `lite` 下会重置为自动编号（而触发 XML 回滚可原生保留原块号）。
- **`ExportAsDocuments`（`.s7dcl`）在 V20 下不支持 SCL 块**，调用会抛 `EngineeringNotSupportedException`（`Portal.Blocks.cs:1027-1030`）；且原生 `ExportAsDocuments` 不传 `groupPath` 时只查根目录不递归子组（`Portal.Blocks.cs:983-1025`）。**原生 `ExportBlock`（`xml`）内部调用 `GetBlock` 同样不递归子组**（`Portal.Blocks.cs:112-120,313`）：不带 `/` 或 `group` 时只查根目录。走网关 `d_read_block(format:'s7dcl')` 会自动先用 `GetBlocksWithHierarchy` 补齐子组，遇到 V20 SCL 时默认 fail-closed 报错引导改用 `format:'xml'`，或显式传 `fallback_to_xml:true` 透明回退 `ExportBlock(xml)`；子组块直接传 `format:'xml'` 时建议显式传入 `group`（或 `组路径/块名`）。

### 4.1 怎么零翻车拿到 `.s7dcl` / `.s7res` 模板

`.s7res` 必须含 `en-US` 词条、`MLC_*` 引用要一一对应——凭记忆写几乎必错。三条口诀：

1. **能不用 `.s7res` 就不用**。中文写在 SCL 正文或 RUNG 的 `//` 注释里，**不需要**多语言资源文件。
   只有块标题 / 网络标题要显示中文时才必须上 `.s7res`（`S7_BlockTitle` / `S7_NetworkTitle` 里不能内联中文）。
2. **没有任何多语言标题/词条时，空占位 `.s7res` 直接给 `<root />` 就行**（注意有词条时必须写成 YAML `MultiLingualTexts:` 结构）。
   真机实测：V20 导出的无多语言词条的 `.s7res` 空占位内容就是这 8 个字符（UTF-8 带 BOM），
   传 `res_content: '<root />'` 就能通过 `ImportFromDocuments` 的校验。**这一步可以省掉"先导出抄模板"**。
3. **需要多语言标题时，先导出抄模板**。`ExportAsDocuments` 导一个工程里现成的块（如 `Main`），
   照抄它生成的 `.s7dcl` + `.s7res`（YAML `MultiLingualTexts:`）结构，**不要自己猜字段名**。
   网关 D 上：`d_read_block({block, format:'s7dcl'})` 或 `d_call({server:'b', tool:'ExportAsDocuments', arguments:{softwarePath, blockPath, exportPath}})`。

真机导出的 `.s7dcl` 骨架长这样（注意每个 NETWORK 前都有 `{ S7_Language := "LAD" }`）：

```
{
    S7_Optimized := "TRUE";
    S7_Language := "LAD";
}
ORGANIZATION_BLOCK "Main"
    {
      S7_Language := "LAD"
    }
    NETWORK
        RUNG wire#powerrail
        END_RUNG
    END_NETWORK
END_ORGANIZATION_BLOCK
```

### 4.1.1 读块的限制：块调用与 SCL `s7dcl`

1. **`DescribeBlockLogic`（`d_read_block` 不传 `format` 的默认路径）**：
   - 对 LAD 块只渲染 **FlgNet 梯形图**，**不渲染 Call 指令**。如果某个网络里只有一句 `"实例DB"()` 或 `"FC名"()`，读回来会是：

```
── 程序段 2  [LAD]
   (无 FlgNet / 不支持的语言)
```

   这不是块坏了，是它本来就只有调用。真机上 `Main` 就是这个情况。此时改用 `d_read_block(block, format:'s7dcl')` 导出 `.s7dcl` 看原文，或 `GetBlockInfo` 看块属性。
   - 对 SCL 块仅渲染代码正文而**不含块接口声明（`<Interface>`）**；读取完整 SCL 源必须用 `format:'xml'`。
2. **V20 下读 SCL 块禁指望 `.s7dcl`**：V20 Openness `ExportAsDocuments` 不支持 SCL（抛 `EngineeringNotSupportedException`），请用 `d_read_block(block, format:'xml')`（或显式 `fallback_to_xml:true`）。真实工程里 OB1 常常只有一个 FB 调用，所以读 OB1 前先有心理准备。

### 4.2 写进分组：先编译，再移动

`GenerateBlocksFromExternalSource` 永远把块生成在 `Program blocks` **根目录**，不会进指定分组。
要进分组必须再调 `MoveBlockToGroup`。但——

> **`MoveBlockToGroup` 内部是"导出 → 重导入"，而刚生成还没编译的块是 inconsistent 状态，
> Openness 会拒绝导出**：`Inconsistent blocks and PLC data types (UDT) cannot be exported.`

所以顺序必须是 **生成 → 编译 → 移动**。真机实测：加了编译这一步之后，块正确落到
`程序块/工位A/子功能/FC_GRP`，编译 0 错。

另外 `ImportPlcExternalSource` 的 `groupPath` 指的是**外部源文件夹**，不是程序块组，**固定传空**。
网关 D 的 `d_write_block` 已按这个顺序生成计划。

### 4.3 块名不要带根容器前缀

`Program blocks`（中文显示为 `程序块`）这个容器**不是路径的一部分**。根级块必须用裸名 `Main`，
带上前缀 `程序块/Main` 反而会去找一个叫"程序块"的用户文件夹然后失败（`McpGuides.cs:148`）。
B 的报错信息里会显示 `程序块/Main`，照抄回传就会踩这个坑——网关 D 的 `stripRoot()` 已经帮你剥掉。

### 4.4 在 B 上写 LAD：用 `.s7dcl` 紧凑 DSL，**不要手写 XML**

这是本项目踩过最贵的一个坑：AI 想写 LAD，先试 `.s7dcl` 语法写错（失败 25 次），
转去手写 Openness FlgNet XML，又花了 40 分钟试错才通。

**真相是：`.s7dcl` 本身就是一套紧凑 DSL，机械、可预测，几分钟就能写对。**
XML 里要手写 `Part`/`UId`/`Wire`/`NameCon` 的连通图，纯属绕远路。

#### 指令语法表（真机导出 + 实测编译通过）

| 你要的 | 写法 |
|---|---|
| 常开触点 | `Contact( "Tag" )` |
| 常闭触点 | `I_Contact( "Tag" )` ← **不是** `Contact` 加取反 |
| 上升沿 | `PBox( "边沿存储位" )` ← 参数是**边沿位**，不是被检测的信号 |
| 普通线圈 | `Coil( "Tag" )` |
| 置位线圈 | `S_Coil( "Tag" )` |
| 复位线圈 | `R_Coil( "Tag" )` |
| 并联（OR） | 见下方"并联" |
| 定时器 | `"背景DB".实例名.TONR{ time_type := Time }( R := ..., PT := T#6s, ET =>  )` |
| 计数器 | `"背景DB".实例名.CTU{ value_type := Int }( R := ..., PV := Int#12, CV =>  )` |

**三条硬规则**：

1. **定时器/计数器必须用"背景 DB + 实例名 + 指令"三段式**，不能写成裸 `TON`。
   `{ time_type := Time }` / `{ value_type := Int }` 这个模板参数不能省。
2. **常量要带类型前缀**：时间 `T#6s`、整数 `Int#12`、实数 `Real#1.5`。
   写 `PV := 12` 会报类型错误。
3. **每个 NETWORK 前面必须紧跟** `{ S7_Language := "LAD" }`，漏了必报语法错。

#### 并联：用 `wire#` 命名节点

```
RUNG wire#powerrail
    Contact( "St1" )
    wire#w1                 ← 分支点
    I_Contact( "Pause" )
    Coil( "KM1_Conveyor" )
END_RUNG
RUNG wire#powerrail         ← 支路 1
    Contact( "St5" )
END_RUNG wire#w1            ← 汇合回 w1
RUNG wire#powerrail         ← 支路 2
    Contact( "St6" )
END_RUNG wire#w1
```

主干 RUNG 中间放一个 `wire#名字` 作为节点，支路 RUNG 从 `wire#powerrail` 起、
用 `END_RUNG wire#名字` 汇合。**不需要手算 UId，也不需要 XML。**

> **两条防崩红线**（网关 D `d_write_block` 已内置静态拦截）：
> 1. **禁止自反馈并联支路（`start == end` 或未定义 `wire#`）**：如支路从 `wire#w1` 起又汇回 `wire#w1`，TIA 的 `LADSimpleAutoFormatter` 会对空栈 `Pop()` 抛 `InvalidOperationException` 直接让整个博途崩溃。
> 2. **禁止 `%M0.0` / `%I0.0` 等绝对地址**：SIMATIC SD 导入只接受 PLC 变量表符号（`"启动"`）或局部变量 `#Var`，填绝对地址会导致静默导入 0 个块。
> 3. **网关 D 现已在 B 上原生支持 `format:'lad-spec'`**：传入结构化 LAD JSON 时，网关会先做静态防崩校验，再自动编译成 `.s7dcl` + `<root />` `.s7res` 并走 `ImportFromDocuments`；当目标为 V20 且规格含中文 `title`/`comment` 时，默认（`inject_v20_titles: true`）自动接力 `ExportBlock → SimaticML MultilingualText 注入 → ImportBlock 回导`，解决 V20 `.s7dcl` 丢网络中文标题痛点。

#### 可直接改的最小模板（实测：导入成功 + 编译 0 错）

```s7dcl
{
    S7_Optimized := "TRUE";
    S7_Language := "LAD";
}
FUNCTION "FC_LAD_TEMPLATE" : Void

    {
      S7_Language := "LAD"
    }
    NETWORK
        RUNG wire#powerrail
            Contact( "SB1_Start" )
            Coil( "CmdStart" )
        END_RUNG
    END_NETWORK

    {
      S7_Language := "LAD"
    }
    NETWORK
        RUNG wire#powerrail
            I_Contact( "SB4_Stop" )
            S_Coil( "Run" )
        END_RUNG
    END_NETWORK

    {
      S7_Language := "LAD"
    }
    NETWORK
        RUNG wire#powerrail
            Contact( "SB1_Start" )
            PBox( "EdgeStart" )
            wire#w1
            I_Contact( "Pause" )
            R_Coil( "StopReq" )
        END_RUNG
        RUNG wire#powerrail
            Contact( "SB3_Resume" )
        END_RUNG wire#w1
    END_NETWORK

    {
      S7_Language := "LAD"
    }
    NETWORK
        RUNG wire#powerrail
            Contact( "St2" )
            I_Contact( "Pause" )
            "DB_Timer".T1_Fill.TONR{ time_type := Time }(
                R := "T1_Rst", 
                PT := T#6s, 
                ET =>  
            )
        END_RUNG
    END_NETWORK

    {
      S7_Language := "LAD"
    }
    NETWORK
        RUNG wire#powerrail
            Contact( "B2_BottleOut" )
            "DB_Count".C1_Bottle.CTU{ value_type := Int }(
                R := "ClrCnt", 
                PV := Int#12, 
                CV =>  
            )
            Coil( "CntOK" )
        END_RUNG
    END_NETWORK

END_FUNCTION
```

配合 `res_content: '<root />'` 即可（无中文标题时不需要 `.s7res` 条目）。

#### 写之前先导一份出来抄

最稳的做法：工程里随便找个同类块 `ExportAsDocuments` 导出，照它的写法改。

```
d_call({server:'b', tool:'ExportAsDocuments',
        arguments:{softwarePath:'PLC_1', blockPath:'Main', exportPath:'<目录>'}})
```

会得到 `Main.s7dcl`（逻辑）+ `Main.s7res`（多语言，无中文时就是 `<root />`）。
**照着真实导出的格式改，比凭记忆写靠谱十倍。**

### 4.5 暂停 / 继续（断点续行）怎么做

顺序控制里"暂停后从断点继续"是经典难点。**用 `TONR`，不要用 `TON`，也不要自己造时基。**

| 定时器 | IN 断开时 ET |
|---|---|
| `TON` | **清零** —— 暂停就前功尽弃 |
| `TONR` | **保持** —— 继续后接着累加 |

做法：

- 定时器 `IN` = `该步激活 AND NOT 暂停`（暂停时 IN 断开，ET 冻结）
- 定时器 `R`（复位）= `NOT 该步激活`（离开该步时清零，保证下一件从零开始）
- 所有输出串 `NOT 暂停`（暂停期间执行机构失电）

真机验证：灌装到 3.5s 时暂停，继续后只需再灌 2.5s，不会重新计 6s。

### 4.6 顺序控制的四个经典坑（真机审查出来的）

一个"啤酒传输带"顺序控制程序（36 段 LAD，编译 0 错）实测跑完，发现四个逻辑缺陷。
**编译通过 ≠ 逻辑正确**，这四条都是编译器不报、仿真才看得出来的。

#### 坑 1：把「停止请求」串进步转移条件 → 卡步 + 空跑

```scl
// 错：未满12瓶回步1 时串了 /停止请求
"步1"(S) ⇐ "计数脉冲" · /"计数满12瓶" · /"停止请求"
```

在「等计数」那一步按停止，转移被挡住 → **卡在该步**。而该步传输带还在跑，
后续空瓶经过光电但不会灌装，却被当成成品计数 → 凑满 12 瓶才包装停机。
**结果：停机前多包装一批空瓶。**

正确做法：**停止请求只锁存，不参与步转移**；在「步1」用 `停止请求 · 步1` 触发停机，
或在包装完成那一刻用 `停止请求 · 包装完成` 触发。

#### 坑 2：同一地址既用 `S_Coil` 又用 `Coil` → 后者覆盖前者

```scl
段4:  "计数清零"(S) ⇐ "启动脉冲"          // 想启动时清零
段28: "计数清零"( ) ⇐ "步7" · 包装完成     // 普通线圈，后执行，直接覆盖
```

普通线圈每个扫描周期都写，把前面的置位**立刻冲掉**。TIA 不一定报双线圈警告。

正确做法：**合并成一个并联线圈**，两个触发源并联：

```scl
"计数清零"( ) ⇐ ("步7" · "DB_Timer".T5_Pack.Q · /"暂停" + "启动脉冲")
```

#### 坑 3：`PBox` 放在使能条件之前 → 暂停/停机时吞掉边沿

```scl
// 错：PBox 在 /暂停 之前
Contact("步6") · Contact("二号光电") · PBox("沿_成品") · I_Contact("暂停") → Coil("计数脉冲")
```

暂停时边沿被 `/暂停` 挡掉，但 `PBox` **已经把边沿消费掉了**。恢复后信号一直是 1，
不再产生新边沿 → 这一件**永久漏计**（一批变成 13 件）。

正确做法：**`PBox` 放在所有使能条件之后**，只对「真正要动作的那一下」取沿：

```scl
Contact("步6") · Contact("二号光电") · I_Contact("暂停") · PBox("沿_成品") → Coil("计数脉冲")
```

#### 坑 4：用 `TON` 做暂停 → 计时清零（见 §4.5）

顺带一提：这个程序用的是 `TONR`，这一条它做对了。

### 4.7 编辑已有块：`.s7dcl` 往返会丢网络标题和注释

**实测踩到的坑**：把块 `ExportAsDocuments` 导出成 `.s7dcl` → 改几行 → `ImportFromDocuments(Override)`
导回去，编译 0 错，但**36 段的网络标题和中文注释全部变成空**。

原因：

| 载体 | 带网络标题/注释吗 |
|---|---|
| `.s7dcl` | ❌ **不带**（导出时就没有，导入自然也没有） |
| `.xml`（SimaticML） | ✅ 带（`<ObjectList>` 里的 `MultilingualText`，CompositionName = `Title` / `Comment`） |

所以：

- **只改逻辑、不在乎注释** → 用 `.s7dcl`，快、语法简单
- **要保住标题/注释** → 必须走 `.xml`：导出 XML → 改 `<NetworkSource>` 里的逻辑 →
  保留 `<ObjectList>` 原样 → `ImportBlock` 导回
- **注释已经丢了想补回来** → 编辑 XML 里每个 `<MultilingualText>` 的 `<Text />`，再 `ImportBlock` 导入

### 4.8 变量命名用中文，别用英文缩写

工控现场看梯形图，`"启动按钮"` 一眼就懂，`"SB1_Start"` 得查表。默认就用中文符号名：

| 类型 | 推荐 | 不推荐 |
|---|---|---|
| 按钮 | `启动按钮` / `暂停按钮` / `停止按钮` | `SB1_Start` |
| 光电 | `一号光电_空瓶到位` / `二号光电_成品` | `B1_BottleIn` |
| 电机 | `传输带电机` / `包装电机` | `KM1_Conveyor` |
| 阀 | `灌酒电磁阀` / `压盖电磁阀` | `YV1_FillValve` |
| 步位 | `步1`…`步7` | `St1`…`St7` |
| 边沿位 | `沿_启动` / `沿_成品` | `EdgeStart` |

改名的做法：`ExportPlcTagTable` 导出变量表 XML → 改 `<Name>` 和 `<Text>`（注释）→
`ImportPlcTagTable` 导回；同时把程序块 XML 里的 `<Component Name="旧名" />` 全部替换 → `ImportBlock` 导回。
**两边必须同时改**，否则编译报未定义变量。

## 5. 硬件与设备

### 5.1 新增设备只能走 AML

桥接层没有 `CreateWithItem`，真正能建出设备与模块的是 **CAx(AML) 导入**。`[A]`

- 有模板：`add_device_from_template`
- 没模板：先从含目标机型的工程 `export_project_aml` 导出，再改 IP/子网掩码后导入
- 导入前可改写 PROFINET IP 与子网掩码

### 5.2 已存在设备改 IP —— Openness 不支持

对**已存在**设备直接改写 IP 不被 Openness 支持，返回 **rc=20**。只能随 AML 导入写入。`[A]`
必须如实告诉用户，不要反复试。

### 5.3 硬件属性：先读真实属性名，别硬编码

- 先用 `get_hardware_inventory` 读目标对象**真实属性名**，再 `set_hardware_properties` 写入 `[A]`
- 写入必须**离线**、显式确认、写后回读 + 硬件编译
- 不同 CPU/固件的 HSC 属性名**不得硬编码** `[A]`
- 若返回 `hsc_properties_reachable=false` 或 `filter_matched_nothing`，说明该参数不在桥接层暴露的属性里（**可达性边界，不是名字映射问题**）——如实告知需在 TIA 里人工组态，不要反复猜 `[A]`

### 5.4 PLC「防护与安全」Openness 属性白名单与不可达边界

Openness 对 CPU「防护与安全」页面仅暴露有限动态属性（不得猜测不存在的用户/证书属性名）：

- **Openness 可读写属性（7 项，以目标 CPU/固件实际枚举存在为准）**：
  - 访问控制总开关：`PlcAccessControlConfiguration`（`EnabledWithAccessControl` / `Disabled`）
  - 允许 PUT/GET：`ProtectionEnablePutGetCommunication`（`bool`）
  - Web 服务器开关：`WebserverActivate`（`bool`）
  - Syslog 自动接受客户端：`SysLogAutoAcceptClient`（`bool`）
  - 安全事件汇总间隔 / 高负载汇总 / 汇总单位：`ProtectionIntervalForSummarizeOfSecurityEvents`（`int >= 1`）、`ProtectionSummarizeSecurityEventsOnHighLoad`（`bool`）、`ProtectionUnitForSummarizeOfSecurityEvents`（`int >= 1`）
- **必须在 TIA 界面人工处理 / 只读的页面（4 项）**：
  - 保护机密的 PLC 组态数据（密码、下载附加保护）
  - 访问等级表 / 用户与角色管理 / 匿名访问（Openness 不暴露细粒度用户角色表）
  - 证书管理器（导入/信任证书无 Openness API，首次转在线弹窗只能人工点「信任」）
  - 与 TIA Portal 和 HMI 的通信模式（`CommunicationMode` 仅只读，枚举未公开）
- **硬件下载约束**：修改任何安全属性后必须**编译硬件并执行包含硬件的下载**才在 PLC 生效；纯软件下载不会应用硬件安全配置。

## 6. 在线与下载

- **`target_interface` 必须分上游**：
  - **上游 A**：V15–V20 填 **PLC 的 IP**；V21 才填目标接口名（如 `PN/IE_1` / `1 X1`）。`[A]`
  - **上游 B**：网关 `d_download` 固定将 `target_interface` 映射为 `DownloadToPlc` 的 `targetIpAddress`——因此 **V20 与 V21 一律填 PLC 的 IP**（如 `192.168.0.1`），传接口名会报找不到匹配 IP 路由。`[B]`
- 调用 `go_online` 时若用户没指定连接方式，**让用户选仿真还是物理接口**；物理接口的网卡名必须由用户填。`[A]`
- 工具返回 `needs_input` 时，先问用户再重试，不要猜。`[A]`
- 下载是破坏性操作，参数（网卡类型、网卡名、目标接口）必须用户明确给出。

### 6.1 PLCSIM Advanced V7.0、宿主网卡与 FW V4.0 约束 `[实测]`

- **控制桥独立于网关 D**：网关 D 的 `d_*` 工具不托管 PLCSIM 实例生命周期；实例启停/网络模式/S7 DB 读取由独立 x64 桥接工具 `plcsim-adv-bridge.exe`（CLI 与 `--mcp` 13 工具，MCP 参数均为 kebab-case `string`，如 `network-mode`、`power-on`、`delete-storage`、`parse-summary`）负责。
- **常驻进程持有约束**：短生命周期 CLI 仅通过后台管道守护在存在实例时维持 `SimulationRuntimeManager`；一旦无常驻持有者（`--mcp` 或 PLCSIM GUI）且实例清零，实例不持久化且 `NetworkMode` 自动回退为 `Softbus`。
- **S7 端口 102 读数条件**：`s7-read-db` / `plcsim_read_db`（`Sharp7.dll`，`rack=0, slot=1`）必须满足 **`TCPIPSingleAdapter`**（非 `Softbus`）、目标 DB 为**非优化访问**（`S7_Optimized_Access := 'FALSE'`）、开启 `Put/Get` 且 IPv4 路由可达。
- **宿主机网卡冲突与 UAC**：若本机已有其他网卡占用 `192.168.0.0/24` 且 `InterfaceMetric` 更低，TIA 默认 PLC IP `192.168.0.1` 会在 Layer-2 PN-DCP 发现后因 Windows TCP 路由走偏而失败（`检测到不兼容的设备`）。`Siemens PLCSIM Virtual Ethernet Adapter` 默认分配 APIPA `169.254.x.x/16`，使用 `netsh` 配静态冷门网段（如 `192.168.250.1/24`）必须使用**管理员权限终端**（标准用户受 UAC 限制会拒绝）。
- **TIA V20 CPU 固件 V4.0 安全向导与白名单**：例如 `6ES7 513-1AM03-0AB0` 默认固件 `V4.0` 会默认启用「保护机密 PLC 组态数据」「仅支持安全 PG/PC 和 HMI 通信」及 UMAC 访问控制，仅调用 `SetPutGetAccess(true)` 不足以放行无鉴权访问。Windows Openness 注册表白名单仅放行 `TiaMcpServer.exe` 与 `tia-portal-mcp.exe`（未注册的自编译 `.exe` 调用 `new TiaPortal()` 会挂死）。

## 7. WinCC Unified 在 V20 的边界（差异最大的一块）

| | V21 | **V20** |
|---|---|---|
| 连接形态 | integrated（集成） | **non-integrated**，`Partner/Station/Node` **只读** `[B]` |
| 符号绑定 | `plcTag = Conveyor.Start` 可用 | **不可用**，必须用绝对地址 `[B]` |
| 绑定写法 | 符号或绝对地址 | `address: %DB100.DBX0.0`，且目标 DB 必须**非优化** `[B]` |
| 替代方案 | — | 让用户在 TIA GUI 里手工建集成连接，再把连接名传给工具 `[B]` |

其它 Unified 硬约束（V20/V21 通用）`[B]`：

- PLC 侧的 tag / DB 成员**必须先存在**，否则 HMI 绑定会**静默丢弃**——先建 PLC 侧，再建 HMI
- 一个连接、一个驱动：驱动由 CPU `TypeIdentifier` 自动选，不要手写驱动名，也不要让两个变量表指向不同连接名
- 采集周期：交互控件 100ms，只读显示 1s，别全留默认
- 画面尺寸按面板原生分辨率（Unified PC 默认 800×480），否则被裁切

## 8. 版本共存

多版本共存时（例如同时装有 V16 + V20）：

- **必须显式指定版本**，不要让工具"自动猜" `[A]`
- A 的 `connect_tia(version=...)` 要显式传 `V20`
- B 的运行时按版本分目录：`runtime/v20` / `runtime/v21`，启动参数 `--tia-major-version 20`
- 多版本同时运行时，新建工程前先用 `list_running_tia_portals` 确认当前启动的是哪个版本 `[A]`

## 9. 排错与基准验证顺序（照这个走，别乱试）

```text
1. d_doctor (默认 fast 零拉起，deep:true 才实起 A)  → 锁 / pending-recovery / port-8000 / 注册表版本 / Openness 组
2. d_versions                                     → 零进程探测已装 TIA 版本与推荐路由
3. d_connect(version="V20", project_file_path=..) → 连上（支持 OpenProject 前 B 基础设施失败保锁回落 A）
4. 首次连接弹 Openness 授权窗 → 让用户人工点"是，全部接受"，绝不代点
5. d_tree 读工程树，拿真实路径和块名
6. 干活 → d_finish（离线 → 编译 0 错 → 无 pending_recovery 时保存）
```

> 若在 `D:\TIA_MCP\benchmarks\` 下验证 V20 黄金块或生成 Route 1 PLCSIM 自驱 Harness，可使用零依赖工具链 `benchmarks/runner/`（`validate-vectors.js` / `offline-eval.js` / `generate-plc-harness.js`，内置 UTF-8 BOM、避让 `"Main"` OB、`VAR_OUTPUT` 禁回读、SE002/AL001/PC008 等 V20 静态反模式检查 `lintSclSource`）。
>
> - **`d_diag` 在线与 PLC Web API 扩展**：传 `plc_ip`（仅 S7-1500 / S7-1200 G2 支持，经典 G1 `1214C` 不含 Web API）时，除 `Plc.ReadOperatingMode` 与 `DiagnosticBuffer.Browse` 外，还可传 `read_vars`（`PlcProgram.Read` 按符号直读优化 DB 变量）、`browse_var`（`PlcProgram.Browse`）与 `include_alarms: true`（`Alarms.Browse`）。
- **人工介入与 `OUTCOME_UNKNOWN` 中断原则**：任意工具返回 `needs_user_action=true` 时（证书信任、机密组态密码、Openness 授权、网卡别名错误、TIA 忙弹窗、`rc=20` 改 IP 等），立即停止自动重试并原样向用户展示 `user_action.steps`，等用户确认后再重试一次；若写操作返回 `outcome_unknown: true, retry_prohibited: true`（超时/通信中断），严禁自动重试，必须先用 `d_status` / `d_tree` / `d_read_block` 核实工程现状。
- **B `v2.7.11` 能力更新**：已支持 `--read-only` / `TIA_MCP_READ_ONLY=1`、软件单元块/UDT/变量表（`GetPlcTagTables` / `GetPlcTags(softwareUnit)` / `ExportBlocks(softwareUnit)`）、DB 成员递归交叉引用、`GetTypeInfo(includeMembers=true)`、结构化 `ERROR_CONTEXT` / `meta.failures`，以及前移合入的 PLCSIM V20 闭环能力（`CreateProject(supportSimulation: true)` / `SetProjectSimulationSupport`、`SetPlcProtection`、`SetDeviceIpAddress`、`SetOnlinePlcMasterSecret`、`DownloadToPlc(downloadMode: 'hardware_and_software')`）。
> - **Windows Low 完整性级别闪退（`0x80131515` / `0xE0434352`）**：交付目录若被安全软件/下载标记为 `Low Mandatory Level`，.NET 会拒绝加载 Openness DLL。用 `d_doctor` 的 `integrity-level` 项可检出；修复命令：`icacls "<交付包目录>" /grant "$env:USERNAME:(OI)(CI)F" /T /C` 与 `icacls "<交付包目录>" /setintegritylevel "(OI)(CI)Medium" /T /C`。

## 10. 不要做的事

- ❌ 不要手写 LAD 的 SimaticML FlgNet XML（V20/V21 都一样，UId 进制与连线极易报错）
- ❌ 不要对 V20 SCL 块强行期望 `.s7dcl` 导出成功（必抛 `EngineeringNotSupportedException`，请用 `format:'xml'` 或 `fallback_to_xml:true`）
- ❌ 不要忽略 `pending_recovery.json` 告警就强行 `allow_dirty_save:true` 覆盖磁盘工程（先看 `manualRecovery` 抢救 XML 备份）
- ❌ 不要在 `.s7dcl` 含标题/中文注释时漏掉配对的 `.s7res`
- ❌ 不要指望 `GenerateBlocksFromExternalSource` 覆盖已有块（它不覆盖，要 Override 或走 `d_write_block` 事务删后重建）
- ❌ 不要对已存在设备改 IP（rc=20，只能随 AML 导入）
- ❌ 不要硬编码 HSC 属性名，不要反复猜不可达的属性
- ❌ 不要自动点 UAC / Openness 授权窗
- ❌ 不要用符号绑定去连 V20 的 Unified HMI（non-integrated，只能用绝对地址 + 非优化 DB）
- ❌ 不要在 HMI 绑定前就建 HMI 变量（PLC 侧不存在会静默丢弃）
- ❌ 不要把 `.scl` 的中文注释不加 BOM 就导进去
- ❌ 不要在在线状态下写块或改硬件（必须先离线）

## 11. 西门子官方 Openness 关键规律与 WinCC Unified 避坑（V20/V21 差异标注）

以下规律整理自西门子官方开源项目 `siemens/tia-portal-ai-extensions`（MIT，原生基于 TIA Portal V21）及社区 WinCC Unified 实机踩坑记录，供 V20/V21 共用与对照：

1. **线程亲和性与 IPC 串行本质**：Openness 代理对象绑定到创建或附着 `TiaPortal` 实例的 STA 线程，且 TIA Portal 服务端本身**严格串行**处理所有 IPC 调用——多线程并发只会排队或触发跨线程异常。这正是网关 D 强制 `active.lock` 跨进程独占与 `callQueue` 同进程串行的根本原因。
2. **硬崩定位滞后一拍（N vs N-1）**：Openness 基于 `.NET Remoting` 命名管道 IPC；当第 `N-1` 次调用把 TIA Portal 搞崩溃时，异常不会立即抛出，而是第 `N` 次调用才收到 `CommunicationObjectFaultedException` / `RemotingException`。排查硬崩时必须看崩溃前最后一条**未配对**（有 BEFORE 无 RETURNED）的日志，且必须用**追加写**而非覆写记录。
3. **变更检测（V21+ / 精细指纹）**：Openness 没有全局 diff API，可按目标使用 `FingerprintProvider`（按代码/接口/属性/注释分面指纹）与 `SafetySignatureProvider`（F-PLC 安全签名）；跨版本/网关 D 层统一由 `d_read_block.content_hash` + `d_write_block.expected_hash` + `read_back: true` 兜底。
4. **工艺对象（TO）与软件单元边界**：`PlcSoftware.TechnologicalObjectGroup` **只存在于 PLC 根软件下，Software Units 内没有工艺对象容器**；从全局库 `MasterCopy` 放置工艺对象时，必须走 `TechnologicalObjectComposition.CreateFrom(...)`，绝不能投给 `BlockGroup.Blocks.CreateFrom(...)`。
5. **SIMATIC SD（`.s7dcl`）往返修改铁律**：每个 `{ S7_Language := "LAD" }` pragma 必须紧贴在对应 `NETWORK` 前一行；批量清理文本时**严禁用 `^\{.*\}$` 正则全删花括号行**，否则会误删 `RUNG` 内部合法的 `{ S7_Templates := "..." }` pragma 导致导入失败。同时在 V20 下**不要在同一 `NETWORK` 中混放大量 `.TON`/`.TONR` 与 `wire#` 分支置位/复位 `Move`**（会触发 V20 `"The network is not supported in this version."`）：应将纯 `.TON` 梯级拆成独立定时器网络（每网建议 <= 3 个且定时预设绑定 `VAR` 静态 `Time` 变量），故障锁存（`Contact(#ton.Q) -> wire# -> S_Coil + Move`）、故障复位与状态输出各自独立成网。
6. **通用工艺步序整站生成（`plan_station`）**：支持通过 JSON `sequence` 或 Excel `.xlsx`「工艺步序」页（步号/动作/跳转条件/下一步/超时/批次计数）自动生成任意工位与步数的 V20 中文 LAD `FB_StationSeq_LAD`（每步前置 `#tempCurStep` 快照与倒序步跳转防连跳、传感器触发/定时/条件分支/并行多执行器/单步超时监控与 `bSeqTimeoutFault` 停机锁存，生产版零 `bSimMode` 旁路），同时 100% 向后兼容旧 4 步 `sample_line_process.json`。
7. **WinCC Unified 脚本与控件实测避坑**：
   - 不要把 `string[]` 直接赋给 `Trigger.Tags`，会导致 HMI 编译报 `"The configured tag is invalid"`（应按官方对象/脚本触发模式绑定）。
   - `HmiTouchArea` 在运行时只触发 `GestureDetected` 事件而非标准点击事件，交互点按区优先使用近透明矩形/标准按钮方案。
   - 走网关 D 建 Unified 画面时，优先通过 `d_call` 调用上游 B 内置的 59 个 HMI 工具（如 `ApplyUnifiedHmiScreenDesignJson`、`EnsureUnifiedHmiScreenItem`、`EnsureUnifiedHmiDiscreteAlarm`、`CompileAndDiagnoseHmi`），勿手搓未验证 XML。
8. **Gateway D v1.6.0 离线分析与安全护栏（无需连 TIA）**：
   - 非优化标准访问 DB 偏移计算：先导出 DB 及关联 UDT，调用 `d_analyze(action: "db_layout")` 生成 `DBn.DBX/DBB/DBW/DBD` 偏移表（优化访问 DB 会 fail-closed 拒绝）。
   - SimaticML LAD/FBD XML 可读化：调用 `d_analyze(action: "decode_xml")` 折叠成带 `UId` 溯源的伪 SCL（已覆盖 `CTU`/`CTD`/`CTUD`、`TON`/`TONR`、算术/比较/定标、`Sr`/`Rs` 及 FB/FC `<Call>` 实参绑定）；任何 `unfoldedParts` 必须回查原 XML。
   - 存量老项目离线红队体检：对导出的整目录块调用 `d_analyze(action: "redteam_audit", dir: "...")`，一次性聚合双线圈、孤立块、标准访问 DB、Know-How 保护块、跨块读写（含 XML `Coil`/`Move`/`Call` 输出写追踪）与中文体检摘要。
   - 写块前离线自检：调用 `d_analyze(action: "audit")` 提前拦截 `stateful-on-temp`（定时器/边沿放 `VAR_TEMP`）、`state-machine-deadend` 与双线圈覆盖；F-Safety 安全块受 G5 门控默认禁改（除非人工确认 `allow_safety_overwrite: true`）。

## 12. 来源说明

- `[A]` tia-portal-mcp v1.4.1 的 MCP `instructions` 字段（1844 字，随 `initialize` 下发）
- `[B]` TIA_MCP_Delivery v2.7.11 的 `skill/SKILL.md` 与 `CHANGELOG.md`
- `[Siemens]` `siemens/tia-portal-ai-extensions`（MIT，基于 V21 的 32 个 Openness SKILL.md 精华摘录）
- `[实测]` 在本机 `D:\TIA_Portal_v20` 上核对目录结构、程序集名与版本号
- `[生态融合]` `asckye/automation-engineering-workbench` v4.1.2、`Czarnak/simaticml-decoder`、`Czarnak/totally-integrated-claude`、`renanlido/tia-harness`、`BetterTIA/watch`（均 MIT）

本文件不覆盖 V21 的差异（V21 请直接看 B 的 SKILL.md），也不替代西门子官方文档。
