#!/usr/bin/env node
'use strict';
/*
 * TIA Gateway D — 把 A / B / C / W 四套 TIA Portal MCP 收进一个 stdio MCP 服务器，并内置离线分析套件 d_analyze。
 *
 * 设计要点：
 *  - 对宿主只暴露一套小工具面（d_*，共 17 个，只读模式下 11 个），全量能力通过 d_call 透传。
 *  - 独占：同一时刻只允许一个网关进程连 TIA，切换前自动断开上一个。
 *  - 自管生命周期：A 的 HTTP 服务由网关拉起，B/C/W 用 stdio 子进程，退出时统一回收。
 *  - 版本路由：V15–V19 走 A；V20/V21 优先 B；V21 且装了 C 才放开 C；装了 W（asckye v4.x）可覆盖 V14 SP1–V21。
 *
 * 模块结构（1+11 零第三方依赖）：
 *  - gateway.js          薄入口：状态持有（active/upstreams/callQueue）、TOOLS、轻量处理器与 MCP 调度
 *  - lib/utils.js        无状态常量与纯函数
 *  - lib/upstreams.js    HTTP / stdio 上游客户端与进程树回收
 *  - lib/lock.js         跨进程独占锁（active.lock）与运行期目录 / 审计日志
 *  - lib/connect.js      环境体检、版本探测与连接路由
 *  - lib/blocks.js       块读写与多步计划执行器
 *  - lib/diag.js         统一诊断面板（online / PLC Web API / d.log 审计）
 *  - lib/user_actions.js 结构化人工介入错误分类器
 *  - lib/lad_builder.js  LAD JSON -> .s7dcl 编译器与防崩静态守卫
 *  - lib/safety.js       只读模式、绑定预设、在线 IP 白名单、OUTCOME_UNKNOWN、危险路径与落盘校验
 *  - lib/prompts.js      标准 MCP Workflow Prompts（prompts/list, prompts/get）
 *  - lib/analyzer.js     离线工程分析套件（audit / db_layout / impact / decode_xml / cpu_select / validate_spec）
 */

const {
  PROTOCOL,
  VERSION,
  CONFIG_PATH,
  config,
  log,
  textOf,
  ok,
  fail,
  isToolFailure,
  parseLoose,
  compileHasErrors,
  slug,
  versionFromPath,
  pickServerForVersion,
  writeBlockFile,
  collectBlockFiles,
  extractProjectName,
  stripRoot,
  normalizeBlockTarget,
  resolveConnectVersion,
  isTolerableFailure,
  resolveMaxItemChars,
  computeFilesHash,
} = require('./lib/utils');
const { buildUpstream, resolveName, probePort8000 } = require('./lib/upstreams');
const { createLockManager } = require('./lib/lock');
const {
  createConnectHandlers,
  probeLocalTia,
  resolveAutoVersion,
  routeCandidates,
  isBInfraFallbackError,
  isTransientConnectBusyError,
  checkIntegrityAndAssemblies,
  setProbeLocalTiaMock,
  resetProbeLocalTiaCache,
} = require('./lib/connect');
const {
  createBlockHandlers,
  parseSclDeclarations,
  findBlockInHierarchy,
  decideBackupPolicy,
  checkSclCompileDiagnostics,
  isEngineeringNotSupportedError,
  buildUnifiedDiff,
  applyBlockEdits,
  compareReadBack,
  checkProtectedBlockGuard,
  renderLadBlock,
  validateLadSpec,
  validateS7dclSource,
  renderLadAsciiPreview,
  injectSimaticMlMultilingualTexts,
  extractSimaticMlMultilingualTexts,
} = require('./lib/blocks');
const {
  createDiagHandler,
  queryPlcWebDiagnostics,
  readAuditTail,
  verifyAuditChain,
} = require('./lib/diag');
const {
  explainMessage,
  explainAny,
  formatUserMessage,
  attachUserAction,
  enrichFailureResult,
} = require('./lib/user_actions');
const {
  READ_ONLY_BLOCKED_TOOLS,
  isReadOnlyMode,
  isMutatingUpstreamTool,
  checkReadOnlyGate,
  normalizePresets,
  applyBindingPresets,
  isOutcomeUnknownError,
  buildOutcomeUnknownPayload,
  validateSafeOutputPath,
  checkCallOutputPaths,
  verifyExportedFiles,
  normalizeAllowedOnlineTargets,
  checkOnlineTargetAllowed,
} = require('./lib/safety');
const { listPrompts, getPrompt } = require('./lib/prompts');
const {
  auditPlcCode,
  computeDbLayout,
  analyzeReferencesAndImpact,
  decodeSimaticMl,
  redteamAuditProject,
  selectSiemensCpu,
  validateProjectSpec,
  validateIoExcel,
  planStationFromIo,
  handleAnalyze,
} = require('./lib/analyzer');

const READ_ONLY = isReadOnlyMode(config, process.env, process.argv);
const PRESETS = normalizePresets(config);
const ALLOWED_ONLINE_TARGETS = normalizeAllowedOnlineTargets(config, process.env);

/* ------------------------------------------------------------------ */
/* 网关状态与锁管理器                                                  */
/* ------------------------------------------------------------------ */

const upstreams = new Map();
for (const [name, cfg] of Object.entries(config.upstreams || {})) {
  const up = buildUpstream(name, cfg);
  if (up) upstreams.set(name, up);
}

let active = null;
let callQueue = Promise.resolve();

const lockManager = createLockManager({
  baseDir: __dirname,
  onLockLost: () => {
    active = null;
    for (const [, up] of upstreams) {
      if (up && (up.ready || (up.isManagedRunning && up.isManagedRunning()))) up.stop();
    }
  },
});

const {
  RUNTIME_DIR,
  OUTBOX_DIR,
  INBOX_DIR,
  LOG_PATH,
  audit,
  readLock,
  lockIsStale,
  precheckLock,
  ensureLockOwnership,
  acquireLock,
  releaseLock,
  readPendingRecovery,
  writePendingRecovery,
  clearPendingRecovery,
} = lockManager;

/* ------------------------------------------------------------------ */
/* 上游编排                                                            */
/* ------------------------------------------------------------------ */

async function ensureUpstream(name, version) {
  const up = upstreams.get(name);
  if (!up) throw new Error(`未知上游 "${name}"，可用：${[...upstreams.keys()].join(', ')}`);
  if (up.cfg.installed === false) {
    const installHint =
      name === 'w'
        ? 'W 需要自行下载安装 asckye/automation-engineering-workbench v4.1.2+，并在 d.config.json 将 upstreams.w.installed 设为 true 且配置 TiaMcp.FoundationHost.exe 路径。'
        : 'C 需要本机安装 TIA Portal V21，并用 dotnet tool install -g TiaMcpServer 安装服务端。';
    throw new Error(`上游 ${name} 未安装：${up.cfg.label || name}。${installHint}`);
  }
  try {
    await up.ensure(version);
  } catch (e) {
    up.lastError = e.message;
    throw new Error(`上游 ${name} 启动失败：${e.message}`);
  }
  return up;
}

async function deactivate(name, timeoutMs = 120000) {
  const up = upstreams.get(name);
  if (!up || !up.ready) return null;
  if (up.external) return `${name} 为外部接管会话，跳过断开/停进程`;
  const disconnectTool = { a: 'disconnect_tia', b: 'Disconnect', c: 'close_project', w: 'Disconnect' }[name];
  if (!disconnectTool || !up.hasTool(disconnectTool)) return null;
  try {
    const args = name === 'a' ? { close_portal: false } : {};
    await up.callTool(disconnectTool, args, timeoutMs);
    return `${name}.${disconnectTool} 已断开`;
  } catch (e) {
    return `${name}.${disconnectTool} 断开失败：${e.message}`;
  }
}

/** 先只读预检锁、再启动、最后抢锁；启动或抢锁失败不会留下锁，也不会留孤儿进程 */
async function setActive(name, version) {
  precheckLock();
  const existing = upstreams.get(name);
  const wasReady = !!(existing && existing.ready);
  const up = await ensureUpstream(name, version);
  const notes = [];
  try {
    if (active && active !== name) {
      const prev = active;
      active = null;
      const n = await deactivate(prev);
      if (n) notes.push(n);
    }
    await acquireLock(name);
  } catch (e) {
    if (!wasReady && (up.ready || (up.isManagedRunning && up.isManagedRunning()))) up.stop();
    throw e;
  }
  active = name;
  return { up, notes };
}

/**
 * 调任意工具：目标不在当前可见档位（B 的 lite 只列 65 个）时，
 * 自动用 B 的 CallTool 转发，避免"列表里没有 = 做不到"。
 */
async function callAnyTool(up, tool, args, timeoutMs) {
  if (up.hasTool(tool)) return up.callTool(tool, args, timeoutMs);
  if ((up.name === 'b' || up.name === 'w') && up.hasTool('CallTool')) {
    log(`${up.name.toUpperCase()} 的 ${tool} 不在 lite 档，改用 CallTool 转发`);
    return up.callTool('CallTool', { name: tool, argumentsJson: JSON.stringify(args) }, timeoutMs);
  }
  throw new Error(`上游 ${up.name} 没有工具 ${tool}`);
}

/* ------------------------------------------------------------------ */
/* 工具定义                                                            */
/* ------------------------------------------------------------------ */

function formatPreferenceHint(cfg) {
  const pref = cfg && cfg.preferences && typeof cfg.preferences === 'object' ? cfg.preferences : null;
  if (!pref) return '';
  const parts = [];
  if (pref.preferredLanguage) parts.push(`默认语言=${pref.preferredLanguage}`);
  if (pref.preferredBlock) parts.push(`默认块架构=${pref.preferredBlock}`);
  if (pref.note) parts.push(String(pref.note).trim());
  return parts.length > 0 ? ` 【配置偏好】${parts.join('；')}` : '';
}

function buildTools(cfg = config, opts = {}) {
  const prefHint = formatPreferenceHint(cfg);
  const readOnly = opts.readOnly !== undefined ? !!opts.readOnly : isReadOnlyMode(cfg, process.env, []);
  const presets = normalizePresets(cfg);
  const tools = [
    {
      name: 'd_status',
      description:
        '查看网关状态：哪些上游已启动、当前独占连接的是谁、各自工具数与版本。任何 TIA 任务的第一步建议先调这个。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'd_doctor',
      description:
        '一次性体检：独占锁状态、pending_recovery 状态、端口 8000 守卫、零进程注册表探测已装 TIA 版本、Openness 组权限、完整性级别 / Openness 程序集文件、B/C 运行时。默认快速零拉起，传 deep:true 才实起 A。',
      inputSchema: {
        type: 'object',
        properties: {
          deep: { type: 'boolean', description: '是否真正启动 A 进行深探（默认 false）' },
          refresh: { type: 'boolean', description: '是否跳过 60s 本地探测缓存强刷' },
          with_server_info: { type: 'boolean', description: '端口 8000 若被 MCP 占用，是否探测其 serverInfo（配对 DELETE 清理会话）' },
          clear_pending_recovery: { type: 'boolean', description: '人工确认已从备份 XML 恢复后，清除 pending_recovery.json 锁定' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'd_versions',
      description: '零进程探测本机安装了哪些 TIA Portal 版本（优先注册表/PublicAPI/运行进程），并给出各版本可用的上游（A/B/C）。',
      inputSchema: {
        type: 'object',
        properties: {
          refresh: { type: 'boolean', description: '是否跳过 60s 本地探测缓存强刷' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'd_use',
      description: '强制切换当前独占的上游（a/b/c/w）。会自动断开上一个，避免两个进程同时占用 TIA Openness 会话。',
      inputSchema: {
        type: 'object',
        properties: { server: { type: 'string', enum: ['a', 'b', 'c', 'w'] } },
        required: ['server'],
        additionalProperties: false,
      },
    },
    {
      name: 'd_list_tools',
      description:
        '列出某个上游的工具。B/W 上带 filter 时会同时查 lite 档和全量工具（走 FindTools），不会漏掉 L2 工具。',
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', enum: ['a', 'b', 'c', 'w'] },
          filter: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 300 },
        },
        required: ['server'],
        additionalProperties: false,
      },
    },
    {
      name: 'd_call',
      description:
        '透传调用任意上游的任意工具，保证 A/B/C/W 有的能力 D 全有。B/W 上不在 lite 档的工具会自动走 CallTool 转发。不确定工具名时先 d_list_tools。',
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', enum: ['a', 'b', 'c', 'w'] },
          tool: { type: 'string' },
          arguments: { type: 'object' },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 3600000 },
          retries: { type: 'integer', minimum: 0, maximum: 5, description: '传输层失败时的重试次数（指数退避）' },
        },
        required: ['server', 'tool'],
        additionalProperties: false,
      },
    },
    {
      name: 'd_connect',
      description:
        '按版本自动选上游并连接 TIA。V15–V19 走 A；V20/V21 优先 B，B 启动/Openness 基础设施不可用且未进入 OpenProject 时自动保锁回落 A。传 project_file_path 自动推断版本并打开/附着工程。' +
        prefHint,
      inputSchema: {
        type: 'object',
        properties: {
          version: { type: 'string', description: 'auto | 16 | 20 | 21 | V20 …' },
          project_file_path: { type: 'string' },
          plc_name: { type: 'string' },
          fallback: { type: 'boolean', description: 'B 基础设施不可用时是否自动回落 A（默认 true）' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'd_tree',
      description: '读取当前工程结构（A: get_plc_inventory / B: GetProjectTree / C: browse_project_tree）。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'd_read_block',
      description:
        '读一个块的逻辑并返回 content_hash（乐观并发锁指纹）。B 默认用 DescribeBlockLogic；传 format=s7dcl 时自动定位子组并导出读取，若为 SCL/混合块且 V20 不支持则默认报错引导改用 xml（或传 fallback_to_xml:true 回退 XML）；A 走导出到独立目录再整目录读回。',
      inputSchema: {
        type: 'object',
        properties: {
          block: { type: 'string', description: '块名或 Group/Sub/Name' },
          group: { type: 'string', description: '可选：块所在分组路径（未传且 B 走 s7dcl 时会自动检索层次树）' },
          plc: { type: 'string', description: 'PLC 软件路径，默认 PLC' },
          format: { type: 'string', description: '导出格式：A 默认 simaticml（可传 xml）；B 默认逻辑骨架，传 s7dcl 或 xml 则导出文件读回' },
          fallback_to_xml: { type: 'boolean', description: 'B 传 format=s7dcl 命中 EngineeringNotSupportedException 时是否回退 ExportBlock(xml)，默认 false' },
        },
        required: ['block'],
        additionalProperties: false,
      },
    },
    {
      name: 'd_write_block',
      description:
        '写一个块。网关按博途编码规则落盘（.scl 含中文加 BOM、.s7dcl/.s7res/.xml 一律 BOM）。支持 content/source_path 整块写入或 edits 局部手术式补丁（预览与落盘均返回 unified diff）。支持 expected_hash 乐观并发校验（不匹配返回 state_changed）、read_back:true 写后回读比对（非致命报告归一化改写），以及 Know-How 保护/库实例防误覆写守卫。lad-spec 同时支持 A/B，B .scl confirm:true 走 XML 备份+CompileAndDiagnosePlc+回滚事务。默认只返回计划，confirm:true 才真正写入。' +
        prefHint,
      inputSchema: {
        type: 'object',
        properties: {
          block: { type: 'string', description: '块名或 Group/Sub/Name' },
          format: { type: 'string', enum: ['scl', 's7dcl', 'xml', 'lad-spec'] },
          content: { type: 'string', description: '块源码文本' },
          source_path: { type: 'string', description: '或者给一个已有文件的绝对路径' },
          edits: {
            type: 'array',
            description: '局部补丁模式：按顺序精确替换 [{ old_text, new_text, replace_all? }]（支持 scl/s7dcl/xml；未传 source_path 时对 s7dcl/xml 自动读块后打补丁）',
            items: {
              type: 'object',
              properties: {
                old_text: { type: 'string', description: '待替换的精确原文片段' },
                new_text: { type: 'string', description: '替换后的新片段' },
                replace_all: { type: 'boolean', description: '是否替换全部匹配（默认 false，匹配超过 1 处将报歧义）' },
              },
              required: ['old_text', 'new_text'],
              additionalProperties: false,
            },
          },
          res_content: { type: 'string', description: 's7dcl 的多语言资源文件内容（含标题/中文注释时必须给）' },
          plc: { type: 'string' },
          group: { type: 'string', description: '目标块组路径' },
          overwrite: { type: 'boolean', description: '覆盖已存在的块，默认 true' },
          expected_hash: {
            type: 'string',
            description: '乐观并发锁校验：传入 d_read_block 返回的 content_hash，或 "absent"（要求块尚不存在）；不匹配则按 state_changed 拒绝写入',
          },
          read_back: {
            type: 'boolean',
            description: 'confirm:true 写入后是否重读块并与提交内容对比（返回 readBack 差异摘要与哈希，不阻断写入成功）',
          },
          allow_protected_overwrite: {
            type: 'boolean',
            description: '是否显式允许覆写 Know-How 保护块（IsKnowHowProtected=true，默认 false 拦截）',
          },
          allow_library_instance_overwrite: {
            type: 'boolean',
            description: '是否显式允许覆写受控库类型实例（Library Type Instance，默认 false 拦截）',
          },
          allow_safety_overwrite: {
            type: 'boolean',
            description: '是否显式允许覆写 F-Safety 功能安全块（F_LAD/F_FBD/F_DB，默认按 G5 安全门控拦截）',
          },
          allow_ob_source: {
            type: 'boolean',
            description: 'A 上允许用外部源写 OB（默认 false，A 会拒绝，因为会静默丢优化块访问属性）',
          },
          allow_unbacked_overwrite: {
            type: 'boolean',
            description: 'B 上旧块 IsConsistent=false 无法导出备份时，是否显式允许无备份强制覆盖（默认 false，fail-closed）',
          },
          allow_multi_block: {
            type: 'boolean',
            description: '单份 .scl 含多个顶层块/TYPE 声明时是否允许写入（默认 false）',
          },
          on_compile_error: {
            type: 'string',
            enum: ['rollback', 'keep'],
            description: 'B 侧事务写门（.scl 或带 transactional:true 的 .s7dcl/lad-spec）发现目标块编译报错时的处置：rollback（默认自动回滚原块）或 keep（保留新块）',
          },
          transactional: {
            type: 'boolean',
            description: 'B 侧 .s7dcl / lad-spec 是否开启与 .scl 同款的“删前 XML 备份 + CompileAndDiagnosePlc 编译门 + 失败自动回滚”事务模式（默认 false）',
          },
          inject_v20_titles: {
            type: 'boolean',
            description: 'V20 lad-spec 含中文标题/注释时是否自动执行 .s7dcl 导入 -> SimaticML XML 注入 MultilingualText -> ImportBlock 回导（默认 true）',
          },
          confirm: { type: 'boolean', description: '必须显式 true 才真正写入' },
        },
        required: ['block', 'format'],
        additionalProperties: false,
      },
    },
    {
      name: 'd_compile',
      description: '编译并返回诊断（A: compile_plc / B: CompileAndDiagnosePlc / C: compile_check）。',
      inputSchema: {
        type: 'object',
        properties: { plc: { type: 'string' } },
        additionalProperties: false,
      },
    },
    {
      name: 'd_save',
      description: '保存工程（A: save_project / B: SaveProject / C: save_project）。若存在 pending_recovery.json 默认阻断以免覆盖磁盘旧块。',
      inputSchema: {
        type: 'object',
        properties: {
          allow_dirty_save: { type: 'boolean', description: '存在未恢复块事务时是否强制保存（默认 false）' },
          clear_pending_recovery: { type: 'boolean', description: '保存前先清除 pending_recovery.json（仅在已手工恢复后使用）' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'd_offline',
      description: '转离线（A: go_offline / B: GoOffline）。写块、改硬件前必须离线。',
      inputSchema: {
        type: 'object',
        properties: { plc: { type: 'string' } },
        additionalProperties: false,
      },
    },
    {
      name: 'd_download',
      description:
        '下载到 PLC。只支持 A/B。网卡、目标接口、PLC IP 必须由用户明确提供，网关不会猜。注意：A 上 target_interface 填 PLC IP（V15–V20）或接口名（V21）；B 上 target_interface 必须是 PLC IP。',
      inputSchema: {
        type: 'object',
        properties: {
          pc_interface_type: { type: 'string', description: '仅 A 需要' },
          pc_interface_name: { type: 'string' },
          target_interface: { type: 'string', description: 'A(V15-V20)/B: PLC IP；A(V21): 接口名' },
          plc: { type: 'string' },
          allow_physical_plc: {
            type: 'boolean',
            description: 'A 必填：默认 false 会拒绝下载到真机，确认要写实体 PLC 时传 true',
          },
          allow_cpu_stop: { type: 'boolean', description: 'A/B：允许下载时停机（B 对应 stopBeforeDownload）' },
          start_cpu_after_download: { type: 'boolean', description: 'A/B：下载后启动 CPU（B 对应 startAfterDownload）' },
          password: { type: 'string', description: '可选：B 上 DownloadToPlc 的保护密码（仅由用户显式提供，绝不猜测、不落盘不回显）' },
          plc_master_secret_password: { type: 'string', description: '可选：机密 PLC 组态数据密码（仅由用户显式提供，绝不猜测、不落盘不回显）' },
          module_read_password: { type: 'string', description: '可选：模块读保护密码（仅支持该参数的上游透传，绝不猜测）' },
          module_write_password: { type: 'string', description: '可选：模块写保护密码（仅支持该参数的上游透传，绝不猜测）' },
          confirm: { type: 'boolean', description: '必须显式 true 才会真正下载' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'd_finish',
      description:
        '收尾三连：转离线 → 编译（要求 0 错）→ 保存。无人值守流程的固定收尾动作，编译判据按结构化字段解析，任一步失败（或存在 pending_recovery.json 未清理）会停在原地并报告。',
      inputSchema: {
        type: 'object',
        properties: {
          plc: { type: 'string' },
          requireZeroErrors: { type: 'boolean', description: '默认 true，编译有错则不保存' },
          allow_dirty_save: { type: 'boolean', description: '存在未恢复块事务时是否强制允许继续保存（默认 false）' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'd_diag',
      description:
        '统一诊断面板：聚合 (1) 当前 TIA 上游在线状态（若已连接）；(2) 可选 PLC Web API（/api/jsonrpc）CPU 模式与诊断缓冲区（需显式传入 plc_ip，仿 s7-mcp-bridge）；(3) 本地 pending_recovery.json 与 runtime/d.log 哈希链完整性（chainIntegrity）及审计尾部。无需先 d_connect 即可查日志或直连 PLC Web API。',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['all', 'online', 'plc_web', 'audit'], description: '诊断范围，默认 all' },
          plc: { type: 'string', description: 'online 模式下可选 PLC 名称/软件路径' },
          plc_ip: { type: 'string', description: '可选：PLC IP 或 host[:port]，传入才调用 https://<plc_ip>/api/jsonrpc' },
          username: { type: 'string', description: '可选：PLC Web API 用户名' },
          password: { type: 'string', description: '可选：PLC Web API 密码（不落盘、不回显）' },
          allow_insecure_tls: { type: 'boolean', description: '是否允许 PLC/PLCSIM 自签名 HTTPS 证书（默认 false）' },
          buffer_count: { type: 'integer', description: 'DiagnosticBuffer.Browse 返回条数（1-100，默认 20）' },
          language: { type: 'string', description: '诊断文本语言（默认 en-US）' },
          read_vars: {
            type: 'array',
            items: { type: 'string' },
            description: '可选（plc_web）：PLC Web API PlcProgram.Read 按符号直读实时变量数组（最多 50 个，如 "\"DB_Data\".Speed"）',
          },
          browse_var: {
            type: 'string',
            description: '可选（plc_web）：PLC Web API PlcProgram.Browse 浏览节点（传 "" 浏览根或传变量/DB 名）',
          },
          include_alarms: {
            type: 'boolean',
            description: '可选（plc_web）：是否调用 Alarms.Browse 获取活动报警（默认 false）',
          },
          audit_limit: { type: 'integer', description: '读取 runtime/d.log 最近条数（1-200，默认 30）' },
          audit_event: { type: 'string', description: '按 event 过滤日志（如 write / finish / doctor）' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'd_analyze',
      description:
        '完全离线只读的 PLC 工程分析套件（无需连接 TIA）：' +
        'audit（SCL/S7DCL/XML 静态安全与语义审计：stateful-on-temp、state-machine-deadend、无界循环、双线圈等）；' +
        'db_layout（计算非优化标准访问全局 DB 绝对地址 DBn.DBX/DBB/DBW/DBD 偏移表）；' +
        'impact（多文件调用图与变更影响半径分析）；' +
        'decode_xml（将 SimaticML LAD/FBD FlgNet XML 折叠解码为带 UId 溯源的可读伪 SCL）；' +
        'redteam_audit（面向存量老项目目录的一键离线红队体检：结合 decode_xml + audit + impact 输出中文结构摘要、调用链与分级隐患清单）；' +
        'cpu_select（S7-1200/1500 CPU 离线选型与 MLFB TypeIdentifier）；' +
        'validate_spec（工程 JSON 规格校验与 G5 F-Safety 安全门控）；' +
        'preview_lad（将 .s7dcl 或 lad-spec 离线渲染为可读 ASCII 梯形图预览）；' +
        'validate_io_excel（解析并强校验 Excel .xlsx/.csv I/O 点表：地址冲突/越界、类型宽度、急停/过载 NC 安全极性拦截）；' +
        'plan_station（校验通过后一键生成 S7-1500 整站工程蓝图：分组变量表 + 黄金UDT/FB + DB + V20 LAD + OB1 + WinCC Unified 报警表 + PLCSIM 验收脚本）。',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['audit', 'db_layout', 'impact', 'decode_xml', 'redteam_audit', 'cpu_select', 'validate_spec', 'preview_lad', 'validate_io_excel', 'plan_station'],
            description: '分析动作',
          },
          content: { type: 'string', description: '源码/XML/Spec JSON 文本（audit / db_layout / decode_xml / validate_spec）' },
          file_path: { type: 'string', description: '单个文件或目录绝对路径（audit / impact / decode_xml / validate_io_excel / plan_station）' },
          dir: { type: 'string', description: '待扫描的导出目录路径（audit / impact）' },
          files: {
            type: 'array',
            description: '文件列表 [{ path, content? }] 或路径数组（audit / impact）',
            items: { type: ['string', 'object'] },
          },
          format: { type: 'string', enum: ['scl', 's7dcl', 'xml'], description: '可选：强制指定内联 content 格式' },
          rules: { type: 'array', items: { type: 'string' }, description: 'audit 可选启用规则过滤' },
          target: { type: 'string', description: 'impact 目标块名或符号名（如 FB_Motor / DB_HMI）' },
          udtContents: {
            type: 'array',
            items: { type: 'string' },
            description: 'db_layout 可选附属 UDT 源码/XML 数组',
          },
          dbNumber: { type: 'integer', description: 'db_layout 目标 DB 编号（默认 1 或从 XML 读取）' },
          io_count: { type: 'integer', description: 'cpu_select 估算 I/O 点数' },
          safety: { type: 'boolean', description: 'cpu_select 是否需要 F-Safety 功能安全' },
          motion_axes: { type: 'integer', description: 'cpu_select 运动控制轴数' },
          redundancy: { type: 'string', enum: ['none', 'R', 'H'], description: 'cpu_select 冗余需求' },
          pn_ports: { type: 'integer', description: 'cpu_select 最少 PROFINET 接口数' },
          memory_kb: { type: 'integer', description: 'cpu_select 最小工作内存 KB' },
          web_api: { type: 'boolean', description: 'cpu_select 是否要求支持 PLC Web API /api/jsonrpc' },
          compact: { type: 'boolean', description: 'cpu_select 优先紧凑型 S7-1200；或 plan_station 精简返回省略大块源码' },
          spec: { type: 'object', description: 'validate_spec 待校验的工程 JSON 对象' },
          spec_path: { type: 'string', description: 'validate_spec 待校验的 JSON 文件路径' },
          rows: { type: 'array', description: 'validate_io_excel / plan_station 内联 I/O 行数组（替代 file_path）' },
          process_spec: { type: ['object', 'string'], description: 'plan_station 工艺描述 JSON 对象或字符串' },
          process_path: { type: 'string', description: 'plan_station 工艺描述 JSON 文件路径' },
          out_dir: { type: 'string', description: 'plan_station 可选输出目录（落盘变量表/UDT/DB/LAD/SCL/报警表/PLCSIM验收脚本）' },
          strict_safety_polarity: { type: 'boolean', description: 'validate_io_excel / plan_station 是否强拦截未标注 NC 的急停/安全门/过载（默认 true）' },
          max_io_byte: { type: 'integer', description: 'validate_io_excel 可选 I/Q 字节上限（默认 32768）' },
          max_memory_byte: { type: 'integer', description: 'validate_io_excel 可选 M 字节上限（默认 16384）' },
          include_decoded: { type: 'boolean', description: 'redteam_audit 是否在结果中包含各 XML 块的完整解码伪 SCL（默认 true）' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
  ];

  const plcLockedTools = new Set([
    'd_connect',
    'd_read_block',
    'd_write_block',
    'd_compile',
    'd_offline',
    'd_download',
    'd_finish',
    'd_diag',
  ]);

  for (const t of tools) {
    if (presets.project_file_path && t.name === 'd_connect' && t.inputSchema && t.inputSchema.properties) {
      delete t.inputSchema.properties.project_file_path;
      t.description += ` 【绑定预设】project_file_path=${presets.project_file_path}`;
    }
    if (presets.plc && plcLockedTools.has(t.name) && t.inputSchema && t.inputSchema.properties) {
      delete t.inputSchema.properties.plc;
      delete t.inputSchema.properties.plc_name;
      t.description += ` 【绑定预设】plc=${presets.plc}`;
    }
    if (presets.export_dir && t.name === 'd_read_block') {
      t.description += ` 【绑定预设】export_dir=${presets.export_dir}`;
    }
  }

  return readOnly ? tools.filter((t) => !READ_ONLY_BLOCKED_TOOLS.has(t.name)) : tools;
}

const TOOLS = buildTools(config, { readOnly: READ_ONLY });

/* ------------------------------------------------------------------ */
/* 工具实现                                                            */
/* ------------------------------------------------------------------ */

function statusSnapshot() {
  const rows = [];
  for (const [name, up] of upstreams) {
    rows.push({
      server: name,
      label: up.cfg.label || name,
      kind: up.cfg.kind,
      started: up.ready,
      managed: up.isManagedRunning ? up.isManagedRunning() : up.cfg.kind === 'http' ? !!up.child && !up.external : !!up.proc,
      external: !!up.external,
      tools: up.ready ? up.tools.length : 0,
      serverInfo: up.serverInfo ? up.serverInfo.name + ' ' + up.serverInfo.version : null,
      variant: up.activeVariant || null,
      lastError: up.lastError,
      active: active === name,
    });
  }
  const lock = readLock();
  return {
    active,
    readOnly: READ_ONLY,
    presets: Object.keys(PRESETS).length ? PRESETS : null,
    lock: lock ? { pid: lock.pid, server: lock.server, mine: lock.pid === process.pid, stale: lockIsStale(lock) } : null,
    pendingRecovery: readPendingRecovery(),
    upstreams: rows,
    config: CONFIG_PATH,
  };
}

async function handleStatus() {
  return ok(statusSnapshot());
}

async function handleUse(args) {
  const name = resolveName(args.server, upstreams);
  if (!name) return fail(`未知 server：${args.server}`);
  const { notes } = await setActive(name);
  return ok({ active: name, notes, status: statusSnapshot() });
}

async function handleListTools(args = {}) {
  const name = resolveName(args.server, upstreams);
  if (!name) return fail(`未知 server：${args.server}`);
  let up;
  try {
    precheckLock();
    up = await ensureUpstream(name);
  } catch (e) {
    return fail(`列出 ${name} 工具失败：${e.message}`, { server: name });
  }
  const filter = (args.filter || '').toLowerCase();
  const limit = args.limit || 80;

  let items = up.tools;
  if (filter) {
    items = items.filter(
      (t) => t.name.toLowerCase().includes(filter) || (t.description || '').toLowerCase().includes(filter)
    );
  }
  const result = {
    server: name,
    active: active === name,
    started: !!up.ready,
    external: !!up.external,
    liteTotal: up.tools.length,
    totalMatched: items.length,
    shown: 0,
    tools: items.slice(0, limit).map((t) => ({
      name: t.name,
      description: (t.description || '').split('\n')[0].slice(0, 160),
      ...(t.annotations ? { annotations: t.annotations } : {}),
    })),
  };

  // B/W 上额外查全量工具，避免"列表里没有 = 做不到"
  if ((name === 'b' || name === 'w') && filter && up.hasTool('FindTools')) {
    try {
      const found = await up.callTool('FindTools', { query: args.filter, limit }, 120000);
      result.fullRoster = textOf(found).slice(0, 6000);
    } catch (e) {
      result.fullRosterError = e.message;
    }
  }
  result.shown = result.tools.length;
  return ok(result);
}

async function handleCall(args) {
  const name = resolveName(args.server, upstreams);
  if (!name) return fail(`未知 server：${args.server}`);

  let callArgs = args.arguments && typeof args.arguments === 'object' ? { ...args.arguments } : {};
  const roGate = checkReadOnlyGate('d_call', { tool: args.tool, arguments: callArgs }, { readOnly: READ_ONLY });
  if (!roGate.allowed) {
    audit({ event: 'call', server: name, tool: args.tool, ok: false, blocked: 'read_only' });
    return fail(roGate.reason, { read_only_blocked: true, server: name, tool: args.tool });
  }

  const pathCheck = checkCallOutputPaths(args.tool, callArgs);
  if (!pathCheck.ok) {
    audit({ event: 'call', server: name, tool: args.tool, ok: false, blocked: 'unsafe_path', field: pathCheck.field });
    return fail(`不安全的输出路径（${pathCheck.field}）：${pathCheck.reason}`, {
      unsafe_path: true,
      server: name,
      tool: args.tool,
      field: pathCheck.field,
      path: pathCheck.path,
    });
  }

  let { up } = await setActive(name);

  if (name === 'a' && args.tool === 'archive_project' && typeof callArgs.archive_name === 'string') {
    const stripped = callArgs.archive_name.trim().replace(/\.(?:zap(?:15_1|\d{2})?)$/i, '');
    if (stripped) callArgs.archive_name = stripped;
  }

  const retries = Number.isInteger(args.retries) ? args.retries : 0;
  const timeoutMs = args.timeoutMs || 900000;
  const started = Date.now();
  let lastErr = null;
  const mutatingCall = isMutatingUpstreamTool(args.tool, callArgs);
  for (let attempt = 0; attempt <= retries; attempt++) {
    ensureLockOwnership();
    try {
      if (!up.ready) up = await ensureUpstream(name, up.activeVariant);
      const rawRes = await callAnyTool(up, args.tool, callArgs, timeoutMs);
      const res = enrichFailureResult(rawRes, { textOf, isToolFailure, parseLoose });
      audit({ event: 'call', server: name, tool: args.tool, ok: !(res && res.isError), ms: Date.now() - started, attempt });
      return res;
    } catch (e) {
      lastErr = e;
      const unknownOutcome = mutatingCall && isOutcomeUnknownError(e);
      audit({
        event: 'call',
        server: name,
        tool: args.tool,
        ok: false,
        ms: Date.now() - started,
        attempt,
        ...(unknownOutcome ? { outcome_unknown: true } : {}),
        error: e.message,
      });
      if (unknownOutcome) {
        return fail(
          `调用 ${name}.${args.tool} 结果未知（${e.message}），禁止自动重试（OUTCOME_UNKNOWN）`,
          buildOutcomeUnknownPayload({ server: name, tool: args.tool, attempt, error: e.message })
        );
      }
      if (attempt < retries) {
        const backoff = 1000 * Math.pow(2, attempt);
        log(`${name}.${args.tool} 第 ${attempt + 1} 次失败：${e.message}，${backoff}ms 后重试`);
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }
  const near = up.tools
    .map((t) => t.name)
    .filter((n) => n.toLowerCase().includes(String(args.tool).toLowerCase().slice(0, 5)))
    .slice(0, 8);
  return fail(`调用 ${name}.${args.tool} 失败（已重试 ${retries} 次）：${lastErr.message}`, {
    相近的可见工具: near,
    提示: name === 'b' ? 'B 的全量 238 个工具可用 d_list_tools(filter) 查' : undefined,
  });
}

async function handleTree() {
  if (!active) return fail('还没有活动上游，先 d_connect');
  ensureLockOwnership();
  const up = await ensureUpstream(active);
  const tool = { a: 'get_plc_inventory', b: 'GetProjectTree', c: 'browse_project_tree', w: 'GetProjectTree' }[active];
  if (!tool || !up.hasTool(tool)) return fail(`上游 ${active} 没有工程树工具`);
  return up.callTool(tool, {}, 300000);
}

async function handleCompile(args) {
  if (!active) return fail('还没有活动上游，先 d_connect');
  ensureLockOwnership();
  const up = await ensureUpstream(active);
  if (active === 'a') {
    const a = {};
    if (args.plc) a.plc_name = args.plc;
    return up.callTool('compile_plc', a, 900000);
  }
  if (active === 'b' || active === 'w') {
    return up.callTool('CompileAndDiagnosePlc', { softwarePath: args.plc || 'PLC' }, 900000);
  }
  // C 的参数名是 plcName，不是 plc（StrictArgumentsTool 会拒绝未知参数）
  return up.callTool('compile_check', args.plc ? { plcName: args.plc } : {}, 900000);
}

async function handleSave(args = {}) {
  if (!active) return fail('还没有活动上游，先 d_connect');
  ensureLockOwnership();
  if (args && args.clear_pending_recovery === true) {
    clearPendingRecovery('d_save_clear_flag');
  }
  const pending = readPendingRecovery();
  if (pending && (!args || args.allow_dirty_save !== true)) {
    audit({ event: 'save', ok: false, reason: 'pending-recovery-blocked', block: pending.block || null });
    return fail(
      '存在未完成恢复的块事务（pending_recovery.json），为保护磁盘工程中原有旧块已阻断保存。' +
        '请先重新 d_write_block 修复该块、或按 manualRecovery 从备份 XML 恢复并传 clear_pending_recovery:true；如确认强行覆盖磁盘原块，请显式传 allow_dirty_save:true。',
      { blockedByPendingRecovery: true, pendingRecovery: pending }
    );
  }
  const up = await ensureUpstream(active);
  if (active === 'a') return up.callTool('save_project', { confirm_save: true }, 600000);
  if (active === 'b' || active === 'w') return up.callTool('SaveProject', {}, 600000);
  return up.callTool('save_project', {}, 600000);
}

async function handleOffline(args) {
  if (!active) return fail('还没有活动上游，先 d_connect');
  ensureLockOwnership();
  const up = await ensureUpstream(active);
  if (active === 'a') return up.callTool('go_offline', args.plc ? { plc_name: args.plc } : {}, 300000);
  if (active === 'b' || active === 'w') return up.callTool('GoOffline', { softwarePath: args.plc || 'PLC' }, 300000);
  return fail('C 没有离线概念（它不提供在线/下载）');
}

async function handleDownload(args) {
  if (!active) return fail('还没有活动上游，先 d_connect');
  ensureLockOwnership();
  if (active === 'c') return fail('C 不提供下载能力，请切到 a / b / w');
  const missing = ['pc_interface_name', 'target_interface'].filter((k) => !args[k]);
  if (missing.length) {
    return fail(
      `缺少下载参数：${missing.join(', ')}。网卡和目标接口必须由用户明确给出，网关不会猜。` +
        `A 可用 list_windows_network_adapters 列网卡。`
    );
  }
  if (args.confirm !== true) return fail('下载是破坏性操作，必须显式传 confirm: true。');
  const allowedList = normalizeAllowedOnlineTargets(config, process.env);
  const ipGate = checkOnlineTargetAllowed(args.target_interface, allowedList);
  if (!ipGate.allowed) {
    audit({ event: 'download', ok: false, blocked: 'online_target_blocked', target: args.target_interface });
    return fail(ipGate.reason, ipGate);
  }
  const up = await ensureUpstream(active);

  if (active === 'a') {
    const a = {
      pc_interface_type: args.pc_interface_type || 'PN/IE',
      pc_interface_name: args.pc_interface_name,
      target_interface: args.target_interface,
      confirm_download: true,
      // A 的 download_to_plc 默认拒绝真机下载（allow_physical_plc=false），必须显式打开
      allow_physical_plc: args.allow_physical_plc === true,
    };
    if (typeof args.allow_cpu_stop === 'boolean') a.allow_cpu_stop = args.allow_cpu_stop;
    if (typeof args.start_cpu_after_download === 'boolean') a.start_cpu_after_download = args.start_cpu_after_download;
    if (args.plc) a.plc_name = args.plc;
    const dlTool = up.toolMap && typeof up.toolMap.get === 'function' ? up.toolMap.get('download_to_plc') : null;
    const dlProps = (dlTool && dlTool.inputSchema && dlTool.inputSchema.properties) || {};
    for (const pwdKey of ['plc_master_secret_password', 'module_read_password', 'module_write_password']) {
      if (typeof args[pwdKey] === 'string' && args[pwdKey].length > 0 && Object.prototype.hasOwnProperty.call(dlProps, pwdKey)) {
        a[pwdKey] = args[pwdKey];
      }
    }
    const res = await up.callTool('download_to_plc', a, 1800000);
    if (isToolFailure(res)) {
      return fail(
        'A 的下载被拒绝。常见原因：未传 allow_physical_plc:true（A 默认不允许写真机），' +
          '或网卡/接口参数不匹配。',
        { upstream: textOf(res).slice(0, 3000) }
      );
    }
    return res;
  }

  // B：targetIpAddress 必须是 IP；pc_interface_type 不需要
  const b = {
    softwarePath: args.plc || 'PLC',
    pgPcInterface: args.pc_interface_name,
    targetIpAddress: args.target_interface,
  };
  if (typeof args.allow_cpu_stop === 'boolean') b.stopBeforeDownload = args.allow_cpu_stop;
  if (typeof args.start_cpu_after_download === 'boolean') b.startAfterDownload = args.start_cpu_after_download;
  const bPwd =
    (typeof args.password === 'string' && args.password.length > 0 && args.password) ||
    (typeof args.plc_master_secret_password === 'string' &&
      args.plc_master_secret_password.length > 0 &&
      args.plc_master_secret_password) ||
    null;
  if (bPwd) b.password = bPwd;
  const readiness = await callAnyTool(up, 'CheckDownloadReadiness', { softwarePath: b.softwarePath }, 300000);
  if (isToolFailure(readiness)) {
    return fail('下载前置检查未通过，已中止，不会调用 DownloadToPlc。', {
      readiness: textOf(readiness).slice(0, 3000),
    });
  }
  const dl = await callAnyTool(up, 'DownloadToPlc', b, 1800000);
  if (isToolFailure(dl)) {
    return fail('下载失败。', { readiness: textOf(readiness).slice(0, 1500), download: textOf(dl).slice(0, 4000) });
  }
  return ok({ readiness: textOf(readiness).slice(0, 3000), download: textOf(dl).slice(0, 6000) });
}

async function handleFinish(args = {}) {
  if (!active) return fail('还没有活动上游，先 d_connect');
  ensureLockOwnership();
  const pending = readPendingRecovery();
  if (pending && args.allow_dirty_save !== true) {
    audit({ event: 'finish', ok: false, reason: 'pending-recovery-blocked', block: pending.block || null });
    return fail(
      '存在未完成恢复的块事务（pending_recovery.json），d_finish 已阻断保存以免覆盖磁盘原工程。' +
        '请先恢复故障块或明确处理后再执行，或传 allow_dirty_save:true。',
      {
        finished: false,
        blockedByPendingRecovery: true,
        pendingRecovery: pending,
        steps: [
          { step: 'preflight', ok: false, detail: '存在 pending_recovery.json，按规则阻断 d_finish' },
          { step: 'save', ok: false, detail: '未保存（存在未恢复块事务）' },
        ],
      }
    );
  }

  const requireZero = args.requireZeroErrors !== false;
  const steps = [];

  const offline = await handleOffline(args);
  const offlineOk = !isToolFailure(offline);
  steps.push({ step: 'offline', ok: offlineOk, detail: textOf(offline).slice(0, 1500) });
  if (!offlineOk) {
    steps.push({ step: 'compile', ok: false, detail: '离线未成功，已中止编译与保存' });
    steps.push({ step: 'save', ok: false, detail: '离线未成功，按规则不保存' });
    audit({ event: 'finish', ok: false, reason: 'offline-failed' });
    return fail('d_finish 转离线失败，已中止编译与保存。', { finished: false, steps });
  }

  const compile = await handleCompile(args);
  const compileText = textOf(compile);
  const hasErr = compileHasErrors(compileText);
  // 编译结果里 success:false 是"编译有错"的正常语义，不能用 isToolFailure 判，否则会误判
  const compileFailed = !!(compile && compile.isError) || hasErr;
  steps.push({ step: 'compile', ok: !compileFailed, detail: compileText.slice(0, 4000) });

  if (requireZero && compileFailed) {
    steps.push({ step: 'save', ok: false, detail: '编译未通过，按规则不保存' });
    audit({ event: 'finish', ok: false, reason: 'compile-failed' });
    return fail('d_finish 编译未通过，按规则未保存工程。', { finished: false, steps });
  }

  const save = await handleSave({ allow_dirty_save: args.allow_dirty_save === true });
  steps.push({ step: 'save', ok: !isToolFailure(save), detail: textOf(save).slice(0, 1500) });
  const finished = steps.every((s) => s.ok);
  audit({ event: 'finish', ok: finished });
  if (!finished) {
    const failedSteps = steps.filter((s) => !s.ok).map((s) => s.step).join(', ');
    return fail(`d_finish 未完全成功（失败步骤：${failedSteps || 'unknown'}）。`, { finished: false, steps });
  }
  return ok({ finished, steps });
}

const { handleDoctor, handleVersions, handleConnect } = createConnectHandlers({
  upstreams,
  ensureUpstream,
  setActive,
  deactivate,
  getActive: () => active,
  clearActive: () => {
    active = null;
  },
  readLock,
  lockIsStale,
  precheckLock,
  releaseLock,
  audit,
  readPendingRecovery,
  clearPendingRecovery,
  isReadOnly: () => READ_ONLY,
});

const { handleReadBlock, handleWriteBlock } = createBlockHandlers({
  getActive: () => active,
  upstreams,
  ensureUpstream,
  callAnyTool,
  ensureLockOwnership,
  audit,
  INBOX_DIR,
  OUTBOX_DIR,
  RUNTIME_DIR,
  getExportDir: () => PRESETS.export_dir || null,
  readPendingRecovery,
  writePendingRecovery,
  clearPendingRecovery,
});

const handleDiag = createDiagHandler({
  getActive: () => active,
  ensureUpstream,
  callAnyTool,
  precheckLock,
  readPendingRecovery,
  LOG_PATH,
  audit,
  getAllowedOnlineTargets: () => normalizeAllowedOnlineTargets(config, process.env),
});

/* ------------------------------------------------------------------ */
/* MCP 服务端                                                          */
/* ------------------------------------------------------------------ */

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const handlers = {
  d_status: handleStatus,
  d_versions: handleVersions,
  d_use: handleUse,
  d_list_tools: handleListTools,
  d_call: handleCall,
  d_connect: handleConnect,
  d_tree: handleTree,
  d_compile: handleCompile,
  d_save: handleSave,
  d_offline: handleOffline,
  d_download: handleDownload,
  d_finish: handleFinish,
  d_read_block: handleReadBlock,
  d_write_block: handleWriteBlock,
  d_doctor: handleDoctor,
  d_diag: handleDiag,
  d_analyze: handleAnalyze,
};

function enqueueToolCall(task) {
  const next = callQueue.then(task, task);
  callQueue = next.catch(() => {});
  return next;
}

async function handleMessage(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL,
          capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
          serverInfo: { name: 'tia-gateway-d', version: VERSION },
          instructions:
            '这是 TIA Portal 统一网关 D v1.6.0，背后支持 A(v1.4.1) / B(v2.7.11) / C(Czarnak v4.5.0+) / W(asckye v4.1.2+) 四套 MCP，并内置完全离线的 d_analyze 套件。' +
            '规则：先 d_status 看状态，再 d_connect 按版本自动路由（传工程路径会按 .ap20/.ap21 后缀推断版本）；' +
            '全量能力用 d_list_tools + d_call 透传，B/W 上不在 lite 档的工具会自动走 CallTool 转发。' +
            '离线静态审计、DB 偏移布局、影响面分析、SimaticML 解码、CPU 选型与 Spec 校验请用 d_analyze。' +
            '同一时刻只允许一个网关进程连 TIA，锁被占用时会明确报错。' +
            '任何工具返回 needs_user_action=true 时，必须立即停止重试，把 user_action.steps 原样告知用户并等待确认，绝不猜密码或自动点击安全弹窗。' +
            '收尾固定用 d_finish（离线→编译 0 错→保存），编译判据是结构化的。' +
            '下载、删除、写在线值及 F-Safety 安全块覆盖必须由用户明确确认并给齐参数，网关不会猜网卡/IP。' +
            (READ_ONLY ? ' 【只读模式已激活】当前禁止任何写块、编译、保存、离线、下载与变更类透传操作。' : ''),
        },
      });
      return;
    }
    if (method === 'notifications/initialized' || isNotification) return;
    if (method === 'prompts/list') {
      send({ jsonrpc: '2.0', id, result: { prompts: listPrompts() } });
      return;
    }
    if (method === 'prompts/get') {
      const pRes = getPrompt(params && params.name, params && params.arguments);
      if (!pRes.ok) {
        send({ jsonrpc: '2.0', id, error: { code: pRes.code || -32602, message: pRes.message } });
      } else {
        send({ jsonrpc: '2.0', id, result: pRes.result });
      }
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const name = params && params.name;
      const fn = handlers[name];
      if (!fn) {
        send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `未知工具：${name}` }], isError: true },
        });
        return;
      }
      const roGate = checkReadOnlyGate(name, params.arguments || {}, { readOnly: READ_ONLY });
      if (!roGate.allowed) {
        audit({ event: 'tool', tool: name, ok: false, blocked: 'read_only' });
        send({
          jsonrpc: '2.0',
          id,
          result: fail(roGate.reason, { read_only_blocked: true, tool: name }),
        });
        return;
      }
      const presetCheck = applyBindingPresets(name, params.arguments || {}, PRESETS);
      if (!presetCheck.ok) {
        audit({ event: 'tool', tool: name, ok: false, blocked: 'preset_violation', field: presetCheck.field });
        send({
          jsonrpc: '2.0',
          id,
          result: fail(presetCheck.error, presetCheck),
        });
        return;
      }
      // 同一进程内的 tools/call 严格串行，避免宿主并发 pipelining 造成状态或 TIA COM 冲突
      const result = await enqueueToolCall(() => fn(presetCheck.args));
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `未实现：${method}` } });
  } catch (e) {
    log(`处理 ${method} 出错：${e.message}`);
    send({
      jsonrpc: '2.0',
      id,
      result: fail(`网关错误：${e.message}`),
    });
  }
}

let buf = '';

function startServer() {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        log('收到非 JSON 行，忽略');
        continue;
      }
      handleMessage(msg);
    }
  });

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Windows 上宿主关闭 stdin 不会发信号，只会让管道 EOF。
  // 不处理的话：子进程句柄还活着 → 事件循环不退出 → 心跳一直续锁 → 整个机器再也连不上 TIA
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.stdin.on('error', shutdown);
  process.on('exit', () => {
    releaseLock();
    for (const [, up] of upstreams) up.stop();
  });
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('关闭，回收上游进程');
  const current = active;
  active = null;
  try {
    const up = current ? upstreams.get(current) : null;
    if (up && up.ready && !up.external) {
      let timer = null;
      await Promise.race([
        deactivate(current, 1500).catch(() => null),
        new Promise((r) => {
          timer = setTimeout(r, 1500);
          if (timer.unref) timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  } catch {}
  releaseLock();
  for (const [, up] of upstreams) {
    try {
      up.stop();
    } catch {}
  }
  process.exit(0);
}

if (require.main === module) {
  startServer();
} else {
  // 被 require 时只导出纯函数，供单元测试用，不挂 stdin
  module.exports = {
    ok,
    fail,
    textOf,
    parseLoose,
    collectBlockFiles,
    TOOLS,
    buildTools,
    compileHasErrors,
    slug,
    versionFromPath,
    pickServerForVersion,
    writeBlockFile,
    isToolFailure,
    extractProjectName,
    stripRoot,
    normalizeBlockTarget,
    resolveConnectVersion,
    isTolerableFailure,
    parseSclDeclarations,
    findBlockInHierarchy,
    decideBackupPolicy,
    checkSclCompileDiagnostics,
    isEngineeringNotSupportedError,
    buildUnifiedDiff,
    applyBlockEdits,
    compareReadBack,
    checkProtectedBlockGuard,
    renderLadBlock,
    validateLadSpec,
    validateS7dclSource,
    renderLadAsciiPreview,
    injectSimaticMlMultilingualTexts,
    extractSimaticMlMultilingualTexts,
    probeLocalTia,
    resolveAutoVersion,
    routeCandidates,
    isBInfraFallbackError,
    isTransientConnectBusyError,
    checkIntegrityAndAssemblies,
    setProbeLocalTiaMock,
    resetProbeLocalTiaCache,
    probePort8000,
    createDiagHandler,
    queryPlcWebDiagnostics,
    readAuditTail,
    verifyAuditChain,
    explainMessage,
    explainAny,
    formatUserMessage,
    attachUserAction,
    enrichFailureResult,
    isReadOnlyMode,
    isMutatingUpstreamTool,
    checkReadOnlyGate,
    normalizePresets,
    applyBindingPresets,
    isOutcomeUnknownError,
    validateSafeOutputPath,
    checkCallOutputPaths,
    verifyExportedFiles,
    normalizeAllowedOnlineTargets,
    checkOnlineTargetAllowed,
    listPrompts,
    getPrompt,
    resolveMaxItemChars,
    computeFilesHash,
    auditPlcCode,
    computeDbLayout,
    analyzeReferencesAndImpact,
    decodeSimaticMl,
    redteamAuditProject,
    selectSiemensCpu,
    validateProjectSpec,
    validateIoExcel,
    planStationFromIo,
    handleAnalyze,
  };
}
