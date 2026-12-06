'use strict';
/*
 * gateway/lib/xlsx_io.js — 零第三方依赖 Excel (.xlsx/.csv) I/O 点表解析、生成与强校验引擎。
 *
 * 职责：
 *  - 纯 Node.js OOXML (.xlsx) 读写器（仅用内置 fs / path / zlib，支持 sharedStrings / inlineStr / 多 Sheet）
 *  - 现实产线表头模糊兼容（中英文别名、表头自动定位、跳过封面/说明页）
 *  - 前置强校验（空表、缺列、非法符号名、重复符号、地址语法、Bit越界、字节越界、
 *    Bit/Byte/Word/DWord 跨宽度地址冲突、非法数据类型、地址与类型宽度不匹配、
 *    IO 方向不匹配、急停/安全门/EDM/热过载/硬停机 NC 安全极性拦截、模拟量量程/报警单调性、设备缺线检查）
 *  - 拓扑提取：输出结构化设备模型（安全回路 / 操作面板 / 电机 / 气缸 / 模拟量 / 工艺传感器 / 分组变量表）
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ------------------------------------------------------------------ */
/* 1. CRC32 与轻量 ZIP/OOXML (.xlsx) 读写器                            */
/* ------------------------------------------------------------------ */

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function parseZipEntries(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 22) {
    throw new Error('无效的 .xlsx 文件（文件过小，不是合法 ZIP 容器）。');
  }
  // Locate End of Central Directory (0x06054b50) scanning backwards (up to 64KB comment)
  const minPos = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error('无效的 .xlsx 文件（未找到 ZIP EOCD 目录尾）。');
  }

  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  const entries = new Map();
  let pos = cdOffset;

  for (let idx = 0; idx < totalEntries && pos + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`无效的 .xlsx 文件（ZIP Central Directory 头损坏 @ ${pos}）。`);
    }
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen).replace(/\\/g, '/');

    if (localOffset + 30 <= buf.length && buf.readUInt32LE(localOffset) === 0x04034b50) {
      const lfNameLen = buf.readUInt16LE(localOffset + 26);
      const lfExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
      const compSlice = buf.subarray(dataStart, dataStart + compSize);
      let rawData;
      if (method === 0) rawData = compSlice;
      else if (method === 8) rawData = zlib.inflateRawSync(compSlice);
      else throw new Error(`不支持的 ZIP 压缩方式 (${method})：${name}`);
      entries.set(name, rawData);
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function buildZipBuffer(files) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const item of files) {
    const nameBuf = Buffer.from(String(item.name).replace(/\\/g, '/'), 'utf8');
    const rawBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data), 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5421, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, compBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function escapeXml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(str) {
  return String(str == null ? '' : str)
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function colRefToIndex(ref) {
  const m = String(ref || '').match(/^([A-Z]+)/i);
  if (!m) return 0;
  let col = 0;
  const letters = m[1].toUpperCase();
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function indexToColRef(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function extractXmlAttr(attrs, name) {
  const m = String(attrs || '').match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i'));
  return m ? unescapeXml(m[1]) : '';
}

function parseSharedStrings(xmlText) {
  if (!xmlText) return [];
  const out = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
  let m;
  while ((m = siRe.exec(xmlText)) !== null) {
    const inner = m[1];
    const parts = [];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
    let tm;
    while ((tm = tRe.exec(inner)) !== null) {
      parts.push(unescapeXml(tm[1]));
    }
    out.push(parts.join(''));
  }
  return out;
}

function parseWorksheetRows(xmlText, sharedStrings) {
  const rows = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/gi;
  let rm;
  while ((rm = rowRe.exec(xmlText)) !== null) {
    const rowAttrs = rm[1] || '';
    const rowInner = rm[2] || '';
    const rAttr = extractXmlAttr(rowAttrs, 'r');
    const rowIdx = rAttr ? Math.max(0, Number(rAttr) - 1) : rows.length;
    while (rows.length <= rowIdx) rows.push([]);

    const cells = rows[rowIdx];
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    let cm;
    let fallbackCol = 0;
    while ((cm = cellRe.exec(rowInner)) !== null) {
      const cAttrs = cm[1] || '';
      const cInner = cm[2] || '';
      const ref = extractXmlAttr(cAttrs, 'r');
      const colIdx = ref ? colRefToIndex(ref) : fallbackCol;
      fallbackCol = colIdx + 1;
      while (cells.length <= colIdx) cells.push('');

      const cType = extractXmlAttr(cAttrs, 't');
      let val = '';
      if (cType === 'inlineStr') {
        const parts = [];
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
        let tm;
        while ((tm = tRe.exec(cInner)) !== null) parts.push(unescapeXml(tm[1]));
        val = parts.join('');
      } else {
        const vMatch = cInner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
        const rawV = vMatch ? unescapeXml(vMatch[1]) : '';
        if (cType === 's') {
          const sIdx = Number(rawV);
          val = Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : '';
        } else if (cType === 'b') {
          val = rawV === '1' || /^true$/i.test(rawV) ? 'TRUE' : 'FALSE';
        } else {
          val = rawV;
        }
      }
      cells[colIdx] = String(val == null ? '' : val).trim();
    }
  }
  return rows;
}

function readXlsxWorkbook(filePathOrBuffer) {
  const buf = Buffer.isBuffer(filePathOrBuffer)
    ? filePathOrBuffer
    : fs.readFileSync(String(filePathOrBuffer));
  const entries = parseZipEntries(buf);

  const sstBuf = entries.get('xl/sharedStrings.xml');
  const sharedStrings = sstBuf ? parseSharedStrings(sstBuf.toString('utf8')) : [];

  const wbBuf = entries.get('xl/workbook.xml');
  if (!wbBuf) {
    throw new Error('无效的 .xlsx 文件（缺少 xl/workbook.xml）。');
  }
  const wbXml = wbBuf.toString('utf8');
  const relsBuf = entries.get('xl/_rels/workbook.xml.rels');
  const relsXml = relsBuf ? relsBuf.toString('utf8') : '';

  const relMap = new Map();
  const relRe = /<Relationship\b([^>]*)\/?>/gi;
  let rlm;
  while ((rlm = relRe.exec(relsXml)) !== null) {
    const id = extractXmlAttr(rlm[1], 'Id');
    let target = extractXmlAttr(rlm[1], 'Target').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!target.startsWith('xl/')) target = `xl/${target}`;
    if (id) relMap.set(id, target);
  }

  const sheets = [];
  const shRe = /<sheet\b([^>]*)\/?>/gi;
  let sm;
  let seq = 1;
  while ((sm = shRe.exec(wbXml)) !== null) {
    const name = extractXmlAttr(sm[1], 'name') || `Sheet${seq}`;
    const rid = extractXmlAttr(sm[1], 'r:id');
    const targetPath = relMap.get(rid) || `xl/worksheets/sheet${seq}.xml`;
    const sheetBuf = entries.get(targetPath);
    seq++;
    if (!sheetBuf) continue;
    const rows = parseWorksheetRows(sheetBuf.toString('utf8'), sharedStrings);
    sheets.push({ name, rows });
  }
  return { sheets };
}

function writeXlsxWorkbook(filePath, sheets = []) {
  const safeSheets = Array.isArray(sheets) && sheets.length > 0 ? sheets : [{ name: 'IO_List', rows: [] }];
  const sharedStrings = [];
  const sharedMap = new Map();
  const internString = (text) => {
    const s = String(text == null ? '' : text);
    if (sharedMap.has(s)) return sharedMap.get(s);
    const idx = sharedStrings.length;
    sharedStrings.push(s);
    sharedMap.set(s, idx);
    return idx;
  };

  const sheetXmls = safeSheets.map((sh, sIdx) => {
    const rows = Array.isArray(sh.rows) ? sh.rows : [];
    const rowXmls = [];
    for (let r = 0; r < rows.length; r++) {
      const row = Array.isArray(rows[r]) ? rows[r] : [];
      const cells = [];
      for (let c = 0; c < row.length; c++) {
        const val = row[c];
        if (val === undefined || val === null || val === '') continue;
        const ref = `${indexToColRef(c)}${r + 1}`;
        if (typeof val === 'number' && Number.isFinite(val)) {
          cells.push(`<c r="${ref}"><v>${val}</v></c>`);
        } else if (typeof val === 'boolean') {
          cells.push(`<c r="${ref}" t="b"><v>${val ? 1 : 0}</v></c>`);
        } else {
          const sIdxVal = internString(String(val));
          cells.push(`<c r="${ref}" t="s"><v>${sIdxVal}</v></c>`);
        }
      }
      if (cells.length > 0) {
        rowXmls.push(`<row r="${r + 1}">${cells.join('')}</row>`);
      }
    }
    return {
      index: sIdx + 1,
      name: String(sh.name || `Sheet${sIdx + 1}`).slice(0, 31),
      xml:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<sheetData>${rowXmls.join('')}</sheetData>` +
        `</worksheet>`,
    };
  });

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
    sheetXmls
      .map(
        (s) =>
          `<Override PartName="/xl/worksheets/sheet${s.index}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
      )
      .join('') +
    `</Types>`;

  const rootRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>` +
    sheetXmls
      .map((s) => `<sheet name="${escapeXml(s.name)}" sheetId="${s.index}" r:id="rId${s.index}"/>`)
      .join('') +
    `</sheets></workbook>`;

  const wbRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    sheetXmls
      .map(
        (s) =>
          `<Relationship Id="rId${s.index}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${s.index}.xml"/>`
      )
      .join('') +
    `<Relationship Id="rId${sheetXmls.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId${sheetXmls.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
    `</Relationships>`;

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>` +
    `<fills count="1"><fill><patternFill patternType="none"/></fill></fills>` +
    `<borders count="1"><border/></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>` +
    `</styleSheet>`;

  const sstXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">` +
    sharedStrings.map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`).join('') +
    `</sst>`;

  const zipFiles = [
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/sharedStrings.xml', data: sstXml },
    ...sheetXmls.map((s) => ({ name: `xl/worksheets/sheet${s.index}.xml`, data: s.xml })),
  ];

  const zipBuf = buildZipBuffer(zipFiles);
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, zipBuf);
  return { ok: true, filePath, sheets: sheetXmls.length, strings: sharedStrings.length, bytes: zipBuf.length };
}

function parseDelimitedText(text, delimiter = ',') {
  const lines = String(text || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const rows = [];
  for (const line of lines) {
    const row = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        row.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    row.push(cur.trim());
    rows.push(row);
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* 2. 现实点表表头兼容映射与角色推理                                   */
/* ------------------------------------------------------------------ */

const HEADER_ALIASES = {
  tagName: ['变量名', '符号名', '点位名', '位号', '标签', '标签名', 'symbol', 'symbolname', 'tag', 'tagname', 'name', 'plctag'],
  address: ['地址', '绝对地址', '逻辑地址', 'plc地址', '通道地址', 'io地址', 'address', 'logicaladdress', 'addr', 'plcaddress'],
  dataType: ['数据类型', '类型', 'datatype', 'datatypename', 'type'],
  ioType: ['io类型', '信号类型', '点位类型', '方向', '信号分类', 'iotype', 'direction', 'channeltype', 'category', 'signaltype'],
  equipment: ['所属设备', '设备', '设备编号', '工位', '设备组', 'equipment', 'device', 'station', 'unit', 'equipid'],
  role: ['功能角色', '信号角色', '角色', '用途', '功能', 'role', 'signalrole', 'function', 'purpose'],
  polarity: ['极性', '触点类型', '常开常闭', '常态', '安全极性', 'polarity', 'contact', 'contacttype', 'failsafe'],
  comment: ['注释', '描述', '说明', '工艺说明', '备注', 'comment', 'description', 'desc', 'remarks'],
  tableName: ['变量表', '表名', '分组', 'tagtable', 'table', 'group'],
  rawMin: ['原始下限', '码值下限', 'rawmin'],
  rawMax: ['原始上限', '码值上限', 'rawmax'],
  engMin: ['量程下限', '工程下限', '工程量下限', 'engmin', 'scalemin'],
  engMax: ['量程上限', '工程上限', '工程量上限', 'engmax', 'scalemax'],
  unit: ['单位', '工程单位', 'unit'],
  alarmLL: ['低低限', 'll限', 'alarmll', 'limitll', 'll'],
  alarmL: ['低限', 'l限', 'alarml', 'limitl', 'l'],
  alarmH: ['高限', 'h限', 'alarmh', 'limith', 'h'],
  alarmHH: ['高高限', 'hh限', 'alarmhh', 'limithh', 'hh'],
  bipolar: ['双极性', 'bipolar'],
  doubleSolenoid: ['双电控', '双线圈', 'doublesolenoid'],
  useFeedback: ['启用反馈', '接触器反馈', 'usefeedback'],
};

const ALIAS_LOOKUP = (() => {
  const m = new Map();
  for (const [canon, list] of Object.entries(HEADER_ALIASES)) {
    for (const alias of list) {
      m.set(alias.toLowerCase(), canon);
    }
  }
  return m;
})();

function normalizeHeaderCell(val) {
  return String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_\-./\\:：()（）\[\]【】]/g, '');
}

function detectHeaderRow(rows) {
  const maxScan = Math.min(rows.length, 15);
  let best = null;
  for (let r = 0; r < maxScan; r++) {
    const row = rows[r] || [];
    const colMap = new Map();
    for (let c = 0; c < row.length; c++) {
      const key = normalizeHeaderCell(row[c]);
      if (!key) continue;
      const canon = ALIAS_LOOKUP.get(key);
      if (canon && !colMap.has(canon)) {
        colMap.set(canon, c);
      }
    }
    const coreHits = ['tagName', 'address', 'dataType'].filter((k) => colMap.has(k)).length;
    if (colMap.size >= 2 && (coreHits >= 2 || (colMap.has('tagName') && colMap.has('address')))) {
      if (!best || colMap.size > best.colMap.size) {
        best = { rowIndex: r, colMap };
      }
    }
  }
  return best;
}

const PROCESS_HEADER_ALIASES = {
  step: ['步号', '工步', '步骤', '步序', 'step', 'stepno', 'stepid'],
  name: ['步名', '工步名称', '步骤名', '工步名', '名称', 'name', 'title'],
  actions: ['动作', '执行器', '输出动作', '执行动作', 'actions', 'outputs', 'actuators'],
  condition: ['跳转条件', '转移条件', '条件', '触发条件', 'condition', 'when', 'trigger'],
  next: ['下一步', '目标步', '跳转步', 'next', 'nextstep', 'target'],
  timeoutMs: ['超时时间', '超时ms', '超时时间ms', '单步超时', 'timeout', 'timeoutms'],
  countBatch: ['批次计数', '计数', '累加计数', 'countbatch', 'batchcount'],
  comment: ['注释', '说明', '备注', 'comment', 'desc', 'description'],
};

const PROCESS_ALIAS_LOOKUP = (() => {
  const m = new Map();
  for (const [canon, list] of Object.entries(PROCESS_HEADER_ALIASES)) {
    for (const alias of list) m.set(alias.toLowerCase(), canon);
  }
  return m;
})();

function detectProcessHeaderRow(rows) {
  const maxScan = Math.min(rows.length, 15);
  let best = null;
  for (let r = 0; r < maxScan; r++) {
    const row = rows[r] || [];
    const colMap = new Map();
    for (let c = 0; c < row.length; c++) {
      const key = normalizeHeaderCell(row[c]);
      if (!key) continue;
      const canon = PROCESS_ALIAS_LOOKUP.get(key);
      if (canon && !colMap.has(canon)) colMap.set(canon, c);
    }
    const hasStep = colMap.has('step');
    const hasLogicCol = colMap.has('next') || colMap.has('actions') || colMap.has('condition');
    if (hasStep && hasLogicCol) {
      if (!best || colMap.size > best.colMap.size) {
        best = { rowIndex: r, colMap };
      }
    }
  }
  return best;
}

function parseTimeLiteralMs(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  const msM = s.match(/^(\d+(?:\.\d+)?)\s*ms$/i);
  if (msM) return Math.round(Number(msM[1]));
  const sM = s.match(/^(\d+(?:\.\d+)?)\s*s$/i);
  if (sM) return Math.round(Number(sM[1]) * 1000);
  const num = Number(s);
  return Number.isFinite(num) ? Math.round(num) : NaN;
}

function parseActionDsl(rawText) {
  const text = String(rawText || '').trim();
  if (!text || /^(?:none|无|-|空)$/i.test(text)) return { actions: [], errors: [] };
  const tokens = text.split(/[;；,，]+/).map((t) => t.trim()).filter(Boolean);
  const actions = [];
  const errors = [];
  for (const tok of tokens) {
    let m;
    if ((m = tok.match(/^motor_fwd\s*[:：]\s*(.+)$/i))) {
      actions.push({ motor_fwd: m[1].trim() });
    } else if ((m = tok.match(/^motor_rev\s*[:：]\s*(.+)$/i))) {
      actions.push({ motor_rev: m[1].trim() });
    } else if ((m = tok.match(/^cyl_ext\s*[:：]\s*(.+)$/i))) {
      actions.push({ cyl_ext: m[1].trim() });
    } else if ((m = tok.match(/^cyl_ret\s*[:：]\s*(.+)$/i))) {
      actions.push({ cyl_ret: m[1].trim() });
    } else if ((m = tok.match(/^(?:aux_do|aux)\s*[:：]\s*(.+)$/i))) {
      actions.push({ aux_do: m[1].trim() });
    } else if ((m = tok.match(/^(.+?)\s*[:：]\s*(fwd|rev|ext|ret|正转|反转|伸出|缩回)$/i))) {
      const dev = m[1].trim();
      const op = m[2].toLowerCase();
      if (op === 'fwd' || op === '正转') actions.push({ motor_fwd: dev });
      else if (op === 'rev' || op === '反转') actions.push({ motor_rev: dev });
      else if (op === 'ext' || op === '伸出') actions.push({ cyl_ext: dev });
      else actions.push({ cyl_ret: dev });
    } else {
      errors.push(`无法解析工艺动作 "${tok}"（支持 <设备>:fwd|rev|ext|ret 或 aux:<变量名>）`);
    }
  }
  return { actions, errors };
}

function parseConditionDsl(rawText) {
  const text = String(rawText || '').trim();
  if (!text || /^(?:always|无条件|立即|true)$/i.test(text)) {
    return { when: { always: true }, timerMs: null, errors: [] };
  }
  const parts = text.split(/\s*(?:&|\bAND\b|且)\s*/i).map((t) => t.trim()).filter(Boolean);
  const atoms = [];
  const errors = [];
  let timerMs = null;

  for (const part of parts) {
    if (/^(?:always|无条件|true)$/i.test(part)) {
      atoms.push({ always: true });
      continue;
    }
    let m;
    if ((m = part.match(/^(?:timer|after|延时)\s*[:：]\s*(.+)$/i))) {
      const ms = parseTimeLiteralMs(m[1]);
      if (!Number.isFinite(ms) || ms < 0) {
        errors.push(`无效延时条件 "${part}"`);
      } else {
        timerMs = ms;
        atoms.push({ timerMs: ms });
      }
      continue;
    }
    if ((m = part.match(/^(!)?\s*(?:sensor|传感器|光电)\s*[:：]\s*([^=]+?)(?:\s*=\s*(1|0|true|false|on|off))?$/i))) {
      const neg = Boolean(m[1]);
      const name = m[2].trim();
      let state = !neg;
      if (m[3] !== undefined) {
        const val = m[3].toLowerCase();
        state = val === '1' || val === 'true' || val === 'on';
        if (neg) state = !state;
      }
      atoms.push({ sensor: name, state });
      continue;
    }
    if ((m = part.match(/^(!)?\s*(?:cyl_ext|伸出到位)\s*[:：]\s*([^=]+?)(?:\s*=\s*(1|0|true|false))?$/i))) {
      let state = !m[1];
      if (m[3] !== undefined) {
        state = m[3] === '1' || m[3].toLowerCase() === 'true';
        if (m[1]) state = !state;
      }
      atoms.push({ cyl_ext_pos: m[2].trim(), state });
      continue;
    }
    if ((m = part.match(/^(!)?\s*(?:cyl_ret|缩回到位)\s*[:：]\s*([^=]+?)(?:\s*=\s*(1|0|true|false))?$/i))) {
      let state = !m[1];
      if (m[3] !== undefined) {
        state = m[3] === '1' || m[3].toLowerCase() === 'true';
        if (m[1]) state = !state;
      }
      atoms.push({ cyl_ret_pos: m[2].trim(), state });
      continue;
    }
    if ((m = part.match(/^(!)?\s*(?:motor_run|电机运行)\s*[:：]\s*([^=]+?)(?:\s*=\s*(1|0|true|false))?$/i))) {
      let state = !m[1];
      if (m[3] !== undefined) {
        state = m[3] === '1' || m[3].toLowerCase() === 'true';
        if (m[1]) state = !state;
      }
      atoms.push({ motor_running: m[2].trim(), state });
      continue;
    }
    if ((m = part.match(/^(?:analog|模拟量)\s*[:：]\s*([A-Za-z0-9_\u0080-\uFFFF]+)\s*(>=|<=|<>|!=|==|>|<|=)\s*(-?\d+(?:\.\d+)?)$/i))) {
      const opRaw = m[2] === '=' ? '==' : m[2] === '!=' ? '<>' : m[2];
      atoms.push({ analog: m[1].trim(), operator: opRaw, value: Number(m[3]) });
      continue;
    }
    errors.push(`无法解析跳转条件 "${part}"`);
  }

  return {
    when: atoms.length === 1 ? atoms[0] : { all: atoms },
    timerMs,
    errors,
  };
}

function parseProcessSheetRows(rows, header, sheetName, addViolation) {
  const colOf = (k) => header.colMap.get(k);
  const stepMap = new Map();
  const orderedSteps = [];

  for (let r = header.rowIndex + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    if (row.every((c) => !String(c || '').trim())) continue;
    const getVal = (k) => {
      const idx = colOf(k);
      return idx !== undefined && idx < row.length ? String(row[idx] || '').trim() : '';
    };
    const rawStep = getVal('step');
    if (!rawStep || /^(?:合计|总计|注|备注|说明|total|note)[:：]?/i.test(rawStep)) continue;

    const rowNum = r + 1;
    const stepNo = Number(rawStep);
    if (!Number.isInteger(stepNo) || stepNo <= 0) {
      if (addViolation) {
        addViolation('INVALID_PROCESS_STEP', 'error', { sheet: sheetName, row: rowNum, tagName: rawStep, field: 'step' }, `工艺表第 ${rowNum} 行步号 "${rawStep}" 必须是正整数。`);
      }
      continue;
    }

    const rawNext = getVal('next');
    const nextStep = Number(rawNext);
    if (rawNext === '' || !Number.isInteger(nextStep) || nextStep < 0) {
      if (addViolation) {
        addViolation('INVALID_PROCESS_TRANSITION', 'error', { sheet: sheetName, row: rowNum, tagName: String(stepNo), field: 'next' }, `工艺表第 ${rowNum} 行步 ${stepNo} 的下一步 "${rawNext}" 必须是非负整数。`);
      }
      continue;
    }

    const parsedAct = parseActionDsl(getVal('actions'));
    for (const err of parsedAct.errors) {
      if (addViolation) {
        addViolation('INVALID_PROCESS_ACTION', 'error', { sheet: sheetName, row: rowNum, tagName: String(stepNo), field: 'actions' }, `工艺表第 ${rowNum} 行：${err}`);
      }
    }

    const parsedCond = parseConditionDsl(getVal('condition'));
    for (const err of parsedCond.errors) {
      if (addViolation) {
        addViolation('INVALID_PROCESS_CONDITION', 'error', { sheet: sheetName, row: rowNum, tagName: String(stepNo), field: 'condition' }, `工艺表第 ${rowNum} 行：${err}`);
      }
    }

    const rawTimeout = getVal('timeoutMs');
    const timeoutMs = rawTimeout ? parseTimeLiteralMs(rawTimeout) : null;
    if (rawTimeout && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
      if (addViolation) {
        addViolation('INVALID_PROCESS_TIMEOUT', 'error', { sheet: sheetName, row: rowNum, tagName: String(stepNo), field: 'timeoutMs' }, `工艺表第 ${rowNum} 行超时时间 "${rawTimeout}" 无效。`);
      }
    }

    const countBatch = parseOptionalBoolean(getVal('countBatch'), false);
    const stepName = getVal('name');
    const comment = getVal('comment');

    let stepObj = stepMap.get(stepNo);
    if (!stepObj) {
      stepObj = {
        step: stepNo,
        name: stepName || `步${stepNo}`,
        actions: [],
        transitions: [],
      };
      if (comment) stepObj.comment = comment;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) stepObj.timeoutMs = timeoutMs;
      if (countBatch) stepObj.countBatch = true;
      stepMap.set(stepNo, stepObj);
      orderedSteps.push(stepObj);
    } else {
      if (stepName && stepObj.name === `步${stepNo}`) stepObj.name = stepName;
      if (comment && !stepObj.comment) stepObj.comment = comment;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !stepObj.timeoutMs) stepObj.timeoutMs = timeoutMs;
      if (countBatch) stepObj.countBatch = true;
    }

    if (parsedAct.actions.length > 0 && stepObj.actions.length === 0) {
      stepObj.actions.push(...parsedAct.actions);
    }
    stepObj.transitions.push({
      when: parsedCond.when,
      next: nextStep,
      ...(comment ? { comment } : {}),
    });
  }

  return orderedSteps.length > 0 ? { startStep: orderedSteps[0].step, steps: orderedSteps } : null;
}

function inferRoleFromRow(entry) {
  const explicit = String(entry.role || '').trim().toLowerCase();
  if (explicit) return explicit;
  const text = `${entry.tagName || ''} ${entry.comment || ''} ${entry.equipment || ''}`.toLowerCase();
  const io = String(entry.ioType || '').toUpperCase();
  const area = entry._addrArea || '';

  if (/急停.*1|estop.*1|ch1/.test(text)) return 'estop_ch1';
  if (/急停.*2|estop.*2|ch2/.test(text)) return 'estop_ch2';
  if (/急停|estop/.test(text)) return 'estop_ch1';
  if (/安全门|防护门|safety.?gate/.test(text)) return 'safety_gate';
  if (/edm|安全继电器|安全反馈|feedback.?loop/.test(text)) return 'edm_feedback';
  if (/安全复位|急停复位|safety.?reset/.test(text)) return 'safety_reset';
  if (/气源压力|气压正常|air.?press/.test(text)) return 'air_pressure_ok';
  if (/故障复位|复位按钮|fault.?reset/.test(text)) return 'fault_reset';
  if (/启动按钮|启动|start/.test(text) && (io === 'DI' || area === 'I')) return 'start_btn';
  if (/停止按钮|总停|stop/.test(text) && (io === 'DI' || area === 'I')) return 'stop_btn';
  if (/手自动|自动模式|auto.?mode/.test(text) && (io === 'DI' || area === 'I')) return 'auto_mode';
  if (/运行指示|运行灯|run.?lamp/.test(text) && (io === 'DO' || area === 'Q')) return 'lamp_run';
  if (/故障指示|故障灯|报警灯|fault.?lamp|alarm.?lamp/.test(text) && (io === 'DO' || area === 'Q')) return 'lamp_fault';
  if (/待机|等待复位|ready.?lamp|wait.?lamp/.test(text) && (io === 'DO' || area === 'Q')) return 'lamp_ready';

  if (/热过载|过载|热继|thermal|overload/.test(text) && (io === 'DI' || area === 'I')) return 'motor_overload';
  if (/正转反馈|正转接触器反馈|fbk.?fwd/.test(text) && (io === 'DI' || area === 'I')) return 'motor_fbk_fwd';
  if (/反转反馈|反转接触器反馈|fbk.?rev/.test(text) && (io === 'DI' || area === 'I')) return 'motor_fbk_rev';
  if (/接触器反馈|运行反馈|fbk/.test(text) && (io === 'DI' || area === 'I')) return 'motor_fbk_fwd';

  if (/伸出限位|伸出到位|前限|ext.?lim|extended/.test(text) && (io === 'DI' || area === 'I')) return 'cyl_ext_lim';
  if (/缩回限位|缩回到位|后限|ret.?lim|retracted/.test(text) && (io === 'DI' || area === 'I')) return 'cyl_ret_lim';
  if (/缩回阀|缩回|退回|retract/.test(text) && (io === 'DO' || area === 'Q')) return 'cyl_ret_cmd';
  if (/伸出阀|气缸|推杆|夹紧|电磁阀|extend|cyl|valve/.test(text) && (io === 'DO' || area === 'Q')) return 'cyl_ext_cmd';

  if (/反转|rev/.test(text) && (io === 'DO' || area === 'Q')) return 'motor_rev_cmd';
  if (/正转|电机|水泵|输送|主轴|风机|motor|pump|conveyor|fwd/.test(text) && (io === 'DO' || area === 'Q')) return 'motor_fwd_cmd';

  if (io === 'AI' || (area === 'I' && /^(?:int|word|dint|real)$/i.test(entry.dataType || ''))) return 'analog_in';
  if (io === 'AO' || (area === 'Q' && /^(?:int|word|dint|real)$/i.test(entry.dataType || ''))) return 'analog_out';
  if (io === 'DI' || area === 'I') return 'process_di';
  if (io === 'DO' || area === 'Q') return 'process_do';
  return 'aux_tag';
}

/* ------------------------------------------------------------------ */
/* 3. 前置强校验引擎（防呆拦截）                                       */
/* ------------------------------------------------------------------ */

const VALID_PLC_DATA_TYPES = new Map([
  ['bool', { canonical: 'Bool', bits: 1, bytes: 0, isBit: true }],
  ['byte', { canonical: 'Byte', bits: 8, bytes: 1, isBit: false }],
  ['char', { canonical: 'Char', bits: 8, bytes: 1, isBit: false }],
  ['sint', { canonical: 'SInt', bits: 8, bytes: 1, isBit: false }],
  ['usint', { canonical: 'USInt', bits: 8, bytes: 1, isBit: false }],
  ['word', { canonical: 'Word', bits: 16, bytes: 2, isBit: false }],
  ['int', { canonical: 'Int', bits: 16, bytes: 2, isBit: false }],
  ['uint', { canonical: 'UInt', bits: 16, bytes: 2, isBit: false }],
  ['dword', { canonical: 'DWord', bits: 32, bytes: 4, isBit: false }],
  ['dint', { canonical: 'DInt', bits: 32, bytes: 4, isBit: false }],
  ['udint', { canonical: 'UDInt', bits: 32, bytes: 4, isBit: false }],
  ['real', { canonical: 'Real', bits: 32, bytes: 4, isBit: false }],
  ['lreal', { canonical: 'LReal', bits: 64, bytes: 8, isBit: false }],
  ['time', { canonical: 'Time', bits: 32, bytes: 4, isBit: false }],
]);

const RESERVED_TIA_IDENTIFIERS = new Set([
  'en', 'eno', 'begin', 'end', 'true', 'false', 'var', 'var_input', 'var_output',
  'var_in_out', 'var_temp', 'type', 'struct', 'if', 'then', 'elsif', 'else',
  'end_if', 'case', 'of', 'end_case', 'for', 'to', 'do', 'end_for', 'while', 'end_while',
]);

const SAFETY_NC_ROLES = new Set([
  'estop_ch1',
  'estop_ch2',
  'safety_gate',
  'edm_feedback',
  'motor_overload',
  'stop_btn',
]);

function parsePlcAddress(rawAddr) {
  const trimmed = String(rawAddr || '').trim().toUpperCase();
  if (!trimmed) return { ok: false, reason: '地址为空' };
  const hadPercent = trimmed.startsWith('%');
  const body = hadPercent ? trimmed.slice(1) : trimmed;

  const bitM = body.match(/^([IQM])X?(\d+)\.(\d+)$/);
  if (bitM) {
    const area = bitM[1];
    const byteOffset = Number(bitM[2]);
    const bitOffset = Number(bitM[3]);
    return {
      ok: true,
      hadPercent,
      normalized: `%${area}${byteOffset}.${bitOffset}`,
      area,
      widthCode: 'X',
      byteOffset,
      bitOffset,
      bitSpan: 1,
      byteSpan: 0,
    };
  }

  const wordM = body.match(/^([IQM])([BWD])(\d+)$/);
  if (wordM) {
    const area = wordM[1];
    const widthCode = wordM[2];
    const byteOffset = Number(wordM[3]);
    const byteSpan = widthCode === 'B' ? 1 : widthCode === 'W' ? 2 : 4;
    return {
      ok: true,
      hadPercent,
      normalized: `%${area}${widthCode}${byteOffset}`,
      area,
      widthCode,
      byteOffset,
      bitOffset: 0,
      bitSpan: byteSpan * 8,
      byteSpan,
    };
  }

  return { ok: false, reason: `地址 "${rawAddr}" 不符合 S7 绝对地址格式（如 %I0.0 / %Q0.1 / %IW64 / %QW64 / %MW10 / %MD20）` };
}

function normalizePolarity(rawPol, tagName, comment) {
  const s = String(rawPol || '').trim().toUpperCase();
  if (s) {
    if (/^(?:NC|常闭|FAIL.?SAFE|CLOSED|0.?TRIP)$/.test(s) || s.includes('常闭') || /\bNC\b/.test(s)) return 'NC';
    if (/^(?:NO|常开|OPEN|1.?TRIP)$/.test(s) || s.includes('常开') || /\bNO\b/.test(s)) return 'NO';
    return s;
  }
  const combined = `${tagName || ''} ${comment || ''}`;
  if (/(?:^|[^A-Za-z])NC(?:[^A-Za-z]|$)|常闭/i.test(combined)) return 'NC';
  if (/(?:^|[^A-Za-z])NO(?:[^A-Za-z]|$)|常开/i.test(combined)) return 'NO';
  return '';
}

function parseOptionalNumber(val) {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : NaN;
}

function parseOptionalBoolean(val, fallback = null) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'yes', 'y', '是', '双极性', '双电控', '启用'].includes(s)) return true;
  if (['false', '0', 'no', 'n', '否', '单极性', '单电控', '禁用'].includes(s)) return false;
  return fallback;
}

function loadIoRowsFromInput(input = {}) {
  const rawTables = [];
  if (Array.isArray(input.rows)) {
    const first = input.rows[0];
    if (Array.isArray(first)) {
      rawTables.push({ name: 'Inline', rows: input.rows });
    } else if (first && typeof first === 'object') {
      const headers = ['tagName', 'address', 'dataType', 'ioType', 'equipment', 'role', 'polarity', 'comment', 'tableName', 'rawMin', 'rawMax', 'engMin', 'engMax', 'unit', 'alarmLL', 'alarmL', 'alarmH', 'alarmHH', 'bipolar', 'doubleSolenoid', 'useFeedback'];
      const rows = [headers];
      for (const obj of input.rows) {
        rows.push(headers.map((h) => (obj[h] !== undefined && obj[h] !== null ? String(obj[h]) : '')));
      }
      rawTables.push({ name: 'Inline', rows });
    }
    return rawTables;
  }

  const filePath = input.file_path || input.filePath;
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('需要传入 file_path（.xlsx / .csv 路径）或 rows 数组。');
  }
  if (!fs.existsSync(filePath)) {
    throw new Error(`找不到 I/O 点表文件：${filePath}`);
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.xlsx') {
    const wb = readXlsxWorkbook(filePath);
    return wb.sheets;
  }
  if (ext === '.csv' || ext === '.tsv') {
    const text = fs.readFileSync(filePath, 'utf8');
    return [{ name: path.basename(filePath, ext), rows: parseDelimitedText(text, ext === '.tsv' ? '\t' : ',') }];
  }
  if (ext === '.json') {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    return loadIoRowsFromInput({ rows: Array.isArray(data) ? data : data.rows });
  }
  throw new Error(`不支持的点表文件格式 "${ext}"（仅支持 .xlsx / .csv / .tsv / .json）。`);
}

function parseAndValidateIo(input = {}, options = {}) {
  const maxIoByte = Number.isInteger(options.maxIoByte) ? options.maxIoByte : 32768;
  const maxMemoryByte = Number.isInteger(options.maxMemoryByte) ? options.maxMemoryByte : 16384;
  const strictSafetyPolarity = options.strictSafetyPolarity !== false;

  const sheets = loadIoRowsFromInput(input);
  const violations = [];
  const addViolation = (rule, severity, ctx, message, suggestion = '') => {
    violations.push({
      rule,
      severity,
      sheet: ctx.sheet || '',
      row: ctx.row || 0,
      tag: ctx.tagName || '',
      address: ctx.address || '',
      field: ctx.field || '',
      message,
      ...(suggestion ? { suggestion } : {}),
    });
  };

  const entries = [];
  const skippedSheets = [];
  const processSheets = [];
  let processSequence = null;

  for (const sheet of sheets) {
    const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
    const header = detectHeaderRow(rows);
    if (!header) {
      const procHeader = detectProcessHeaderRow(rows);
      if (procHeader) {
        const parsedProc = parseProcessSheetRows(rows, procHeader, sheet.name, addViolation);
        processSheets.push(sheet.name);
        if (parsedProc) {
          if (!processSequence) {
            processSequence = parsedProc;
          } else {
            processSequence.steps.push(...parsedProc.steps);
          }
        }
      } else {
        skippedSheets.push(sheet.name);
      }
      continue;
    }

    const colOf = (k) => header.colMap.get(k);
    for (let r = header.rowIndex + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const isEmpty = row.every((c) => !String(c || '').trim());
      if (isEmpty) continue;

      const getVal = (k) => {
        const idx = colOf(k);
        return idx !== undefined && idx < row.length ? String(row[idx] || '').trim() : '';
      };

      const rawTag = getVal('tagName');
      const rawAddr = getVal('address');
      const rawType = getVal('dataType');
      const rawIoType = getVal('ioType');
      // Skip obvious subtotal / footer notes when both address and dataType are empty
      if (!rawAddr && !rawType && /^(?:合计|总计|注|备注|说明|total|note)[:：]?/i.test(rawTag)) {
        continue;
      }

      const rowNum = r + 1;
      const entry = {
        sheet: sheet.name,
        row: rowNum,
        tagName: rawTag,
        address: rawAddr,
        normalizedAddress: rawAddr,
        dataType: rawType,
        ioType: rawIoType.toUpperCase(),
        equipment: getVal('equipment'),
        role: getVal('role').toLowerCase(),
        polarity: normalizePolarity(getVal('polarity'), rawTag, getVal('comment')),
        comment: getVal('comment'),
        tableName: getVal('tableName') || sheet.name,
        rawMin: parseOptionalNumber(getVal('rawMin')),
        rawMax: parseOptionalNumber(getVal('rawMax')),
        engMin: parseOptionalNumber(getVal('engMin')),
        engMax: parseOptionalNumber(getVal('engMax')),
        unit: getVal('unit'),
        alarmLL: parseOptionalNumber(getVal('alarmLL')),
        alarmL: parseOptionalNumber(getVal('alarmL')),
        alarmH: parseOptionalNumber(getVal('alarmH')),
        alarmHH: parseOptionalNumber(getVal('alarmHH')),
        bipolar: parseOptionalBoolean(getVal('bipolar'), false),
        doubleSolenoid: parseOptionalBoolean(getVal('doubleSolenoid'), true),
        useFeedback: parseOptionalBoolean(getVal('useFeedback'), false),
        _addrParsed: null,
        _addrArea: '',
      };
      entries.push(entry);
    }
  }

  if (entries.length === 0) {
    addViolation(
      'EMPTY_IO_TABLE',
      'error',
      { sheet: sheets[0] ? sheets[0].name : '', row: 0 },
      '未从工作簿中解析到任何 I/O 点位行（请检查表头是否包含变量名/地址/数据类型）。'
    );
  }

  const seenTags = new Map();
  // Bit occupancy: key = `${area}:${bitIndex}` -> first entry
  const occupiedBits = new Map();

  for (const entry of entries) {
    const ctx = { sheet: entry.sheet, row: entry.row, tagName: entry.tagName, address: entry.address };

    // 1. Required fields
    if (!entry.tagName) {
      addViolation('MISSING_REQUIRED_FIELD', 'error', { ...ctx, field: 'tagName' }, `第 ${entry.row} 行缺少变量名。`);
    }
    if (!entry.address) {
      addViolation('MISSING_REQUIRED_FIELD', 'error', { ...ctx, field: 'address' }, `第 ${entry.row} 行（${entry.tagName || '未命名'}）缺少物理地址。`);
    }
    if (!entry.dataType) {
      addViolation('MISSING_REQUIRED_FIELD', 'error', { ...ctx, field: 'dataType' }, `第 ${entry.row} 行（${entry.tagName || '未命名'}）缺少数据类型。`);
    }

    // 2. Tag name validity & uniqueness
    if (entry.tagName) {
      if (
        entry.tagName.length > 128 ||
        /["\r\n\t\x00-\x1f]/.test(entry.tagName) ||
        /^[.\s]|[.\s]$/.test(entry.tagName) ||
        /^%/.test(entry.tagName)
      ) {
        addViolation(
          'INVALID_TAG_NAME',
          'error',
          { ...ctx, field: 'tagName' },
          `变量名 "${entry.tagName}" 含非法字符（禁止引号/控制符/首尾点/%开头）或超过 128 字符。`
        );
      } else if (RESERVED_TIA_IDENTIFIERS.has(entry.tagName.toLowerCase())) {
        addViolation(
          'INVALID_TAG_NAME',
          'error',
          { ...ctx, field: 'tagName' },
          `变量名 "${entry.tagName}" 为 TIA 保留关键字，禁止用作 PLC 变量符号。`
        );
      } else {
        const key = entry.tagName.toLowerCase();
        if (seenTags.has(key)) {
          const prev = seenTags.get(key);
          addViolation(
            'DUPLICATE_TAG_NAME',
            'error',
            { ...ctx, field: 'tagName' },
            `变量名 "${entry.tagName}" 重复（首次出现于 ${prev.sheet} 第 ${prev.row} 行）。`
          );
        } else {
          seenTags.set(key, entry);
        }
      }
    }

    // 3. Address syntax, bounds & exact bit-level conflict check
    let addrInfo = null;
    if (entry.address) {
      addrInfo = parsePlcAddress(entry.address);
      if (!addrInfo.ok) {
        addViolation('INVALID_ADDRESS_SYNTAX', 'error', { ...ctx, field: 'address' }, addrInfo.reason);
      } else {
        entry._addrParsed = addrInfo;
        entry._addrArea = addrInfo.area;
        entry.normalizedAddress = addrInfo.normalized;
        if (!addrInfo.hadPercent) {
          addViolation(
            'ADDRESS_MISSING_PERCENT',
            'warning',
            { ...ctx, field: 'address' },
            `地址 "${entry.address}" 缺少 % 前缀，已自动规范化为 "${addrInfo.normalized}"。`
          );
        }
        if (addrInfo.widthCode === 'X' && (addrInfo.bitOffset < 0 || addrInfo.bitOffset > 7)) {
          addViolation(
            'BIT_OUT_OF_RANGE',
            'error',
            { ...ctx, field: 'address' },
            `地址 "${entry.address}" 位偏移 .${addrInfo.bitOffset} 越界（必须为 0..7）。`
          );
        }
        const limitBytes = addrInfo.area === 'M' ? maxMemoryByte : maxIoByte;
        const endByte = addrInfo.byteOffset + (addrInfo.byteSpan > 0 ? addrInfo.byteSpan - 1 : 0);
        if (addrInfo.byteOffset < 0 || endByte >= limitBytes) {
          addViolation(
            'ADDRESS_OUT_OF_BOUNDS',
            'error',
            { ...ctx, field: 'address' },
            `地址 "${addrInfo.normalized}" 字节范围（${addrInfo.byteOffset}..${endByte}）超出区域 ${addrInfo.area} 上限 ${limitBytes - 1}。`
          );
        } else if (addrInfo.widthCode !== 'X' || (addrInfo.bitOffset >= 0 && addrInfo.bitOffset <= 7)) {
          const startBit = addrInfo.byteOffset * 8 + addrInfo.bitOffset;
          let conflictWith = null;
          for (let b = 0; b < addrInfo.bitSpan; b++) {
            const bitKey = `${addrInfo.area}:${startBit + b}`;
            if (occupiedBits.has(bitKey)) {
              conflictWith = occupiedBits.get(bitKey);
              break;
            }
          }
          if (conflictWith) {
            addViolation(
              'ADDRESS_CONFLICT',
              'error',
              { ...ctx, field: 'address' },
              `地址 "${addrInfo.normalized}" 与 ${conflictWith.sheet} 第 ${conflictWith.row} 行 "${conflictWith.tagName}" (${conflictWith.normalizedAddress}) 存在内存重叠冲突。`
            );
          } else {
            for (let b = 0; b < addrInfo.bitSpan; b++) {
              occupiedBits.set(`${addrInfo.area}:${startBit + b}`, entry);
            }
          }
        }
      }
    }

    // 4. Data type & address width compatibility
    let typeMeta = null;
    if (entry.dataType) {
      typeMeta = VALID_PLC_DATA_TYPES.get(entry.dataType.toLowerCase());
      if (!typeMeta) {
        addViolation(
          'ILLEGAL_DATA_TYPE',
          'error',
          { ...ctx, field: 'dataType' },
          `不支持的数据类型 "${entry.dataType}"（PLC 变量表仅支持 Bool/Byte/Word/DWord/Int/DInt/Real 等基本类型）。`
        );
      } else {
        entry.dataType = typeMeta.canonical;
        if (addrInfo && addrInfo.ok) {
          if (addrInfo.widthCode === 'X' && !typeMeta.isBit) {
            addViolation(
              'ADDRESS_TYPE_MISMATCH',
              'error',
              { ...ctx, field: 'dataType' },
              `位地址 "${addrInfo.normalized}" 只能绑定 Bool 类型，当前为 "${entry.dataType}"。`
            );
          } else if (addrInfo.widthCode !== 'X' && (typeMeta.isBit || typeMeta.bytes !== addrInfo.byteSpan)) {
            addViolation(
              'ADDRESS_TYPE_MISMATCH',
              'error',
              { ...ctx, field: 'dataType' },
              `地址 "${addrInfo.normalized}" 宽度为 ${addrInfo.byteSpan} 字节，与类型 "${entry.dataType}"（${typeMeta.bytes || 0} 字节）不匹配。`
            );
          }
        }
      }
    }

    // 5. IO direction vs address area & type check
    if (entry.ioType && addrInfo && addrInfo.ok) {
      if (entry.ioType === 'DI' && (addrInfo.area !== 'I' || (typeMeta && !typeMeta.isBit))) {
        addViolation(
          'IO_DIRECTION_MISMATCH',
          'error',
          { ...ctx, field: 'ioType' },
          `IO 类型 DI 必须使用输入位地址（%Ix.y + Bool），当前为 ${addrInfo.normalized} (${entry.dataType})。`
        );
      } else if (entry.ioType === 'DO' && (addrInfo.area !== 'Q' || (typeMeta && !typeMeta.isBit))) {
        addViolation(
          'IO_DIRECTION_MISMATCH',
          'error',
          { ...ctx, field: 'ioType' },
          `IO 类型 DO 必须使用输出位地址（%Qx.y + Bool），当前为 ${addrInfo.normalized} (${entry.dataType})。`
        );
      } else if (entry.ioType === 'AI' && (addrInfo.area !== 'I' || (typeMeta && typeMeta.isBit))) {
        addViolation(
          'IO_DIRECTION_MISMATCH',
          'error',
          { ...ctx, field: 'ioType' },
          `IO 类型 AI 必须使用模拟量输入字/双字地址（%IW/%ID），当前为 ${addrInfo.normalized} (${entry.dataType})。`
        );
      } else if (entry.ioType === 'AO' && (addrInfo.area !== 'Q' || (typeMeta && typeMeta.isBit))) {
        addViolation(
          'IO_DIRECTION_MISMATCH',
          'error',
          { ...ctx, field: 'ioType' },
          `IO 类型 AO 必须使用模拟量输出字/双字地址（%QW/%QD），当前为 ${addrInfo.normalized} (${entry.dataType})。`
        );
      }
    }

    // 6. Infer functional role & enforce safety fail-safe NC polarity
    entry.role = inferRoleFromRow(entry);
    if (SAFETY_NC_ROLES.has(entry.role)) {
      if (entry.polarity === 'NO') {
        addViolation(
          'SAFETY_POLARITY_VIOLATION',
          'error',
          { ...ctx, field: 'polarity' },
          `安全/保护信号 "${entry.tagName}"（角色 ${entry.role}）极性为 NO（常开），违反断线故障安全原则，必须改为 NC（常闭）。`,
          '将极性改为 NC，并确保现场硬件采用常闭触点（健康=TRUE，断开/断线=FALSE）。'
        );
      } else if (!entry.polarity && strictSafetyPolarity) {
        addViolation(
          'SAFETY_POLARITY_UNSPECIFIED',
          'error',
          { ...ctx, field: 'polarity' },
          `安全/保护信号 "${entry.tagName}"（角色 ${entry.role}）未明确标注极性（NC/常闭），前置安全门拦截写入。`,
          '请在「极性」列明确填写 NC（或常闭）。'
        );
      }
    }

    // 7. Analog range & alarm threshold validation
    if (entry.role === 'analog_in' || entry.role === 'analog_out') {
      const numericFields = ['rawMin', 'rawMax', 'engMin', 'engMax', 'alarmLL', 'alarmL', 'alarmH', 'alarmHH'];
      for (const nf of numericFields) {
        if (Number.isNaN(entry[nf])) {
          addViolation('ANALOG_RANGE_INVALID', 'error', { ...ctx, field: nf }, `模拟量参数 ${nf} 不是合法数值。`);
        }
      }
      if (entry.rawMin !== null && entry.rawMax !== null && entry.rawMin >= entry.rawMax) {
        addViolation(
          'ANALOG_RANGE_INVALID',
          'error',
          { ...ctx, field: 'rawMin' },
          `模拟量 "${entry.tagName}" 原始下限 (${entry.rawMin}) 必须小于上限 (${entry.rawMax})。`
        );
      }
      if (entry.engMin !== null && entry.engMax !== null && entry.engMin >= entry.engMax) {
        addViolation(
          'ANALOG_RANGE_INVALID',
          'error',
          { ...ctx, field: 'engMin' },
          `模拟量 "${entry.tagName}" 工程量下限 (${entry.engMin}) 必须小于上限 (${entry.engMax})。`
        );
      }
      const ll = entry.alarmLL !== null ? entry.alarmLL : entry.engMin;
      const l = entry.alarmL !== null ? entry.alarmL : ll;
      const hh = entry.alarmHH !== null ? entry.alarmHH : entry.engMax;
      const h = entry.alarmH !== null ? entry.alarmH : hh;
      if (ll !== null && l !== null && h !== null && hh !== null) {
        if (!(ll <= l && l <= h && h <= hh)) {
          addViolation(
            'ANALOG_RANGE_INVALID',
            'error',
            { ...ctx, field: 'alarmLL' },
            `模拟量 "${entry.tagName}" 报警阈值必须单调递增：LL(${ll}) <= L(${l}) <= H(${h}) <= HH(${hh})。`
          );
        }
      }
    }
  }

  // 8. Build grouped equipment topology & check completeness
  const equipment = extractEquipmentTopology(entries, addViolation);

  const errorCount = violations.filter((v) => v.severity === 'error').length;
  const warningCount = violations.filter((v) => v.severity === 'warning').length;

  return {
    ok: true,
    valid: errorCount === 0,
    errorCount,
    warningCount,
    violations,
    skippedSheets,
    processSheets,
    processSequence,
    summary: buildIoSummary(entries, equipment),
    entries,
    equipment,
  };
}

function extractEquipmentTopology(entries, addViolation) {
  const safety = {
    estopCh1: null,
    estopCh2: null,
    safetyGate: null,
    edmFeedback: null,
    safetyReset: null,
  };
  const panel = {
    startBtn: null,
    stopBtn: null,
    faultResetBtn: null,
    autoModeSw: null,
    airPressureOk: null,
    lampRun: null,
    lampFault: null,
    lampReady: null,
  };
  const motorMap = new Map();
  const cylMap = new Map();
  const analogs = [];
  const analogOutputs = [];
  const processSensors = [];
  const auxOutputs = [];
  const tableMap = new Map();

  const ensureMotor = (eq) => {
    const key = eq || 'M01';
    if (!motorMap.has(key)) {
      motorMap.set(key, {
        id: key,
        fwdOut: null,
        revOut: null,
        overloadIn: null,
        fbkFwdIn: null,
        fbkRevIn: null,
        useFeedback: false,
      });
    }
    return motorMap.get(key);
  };

  const ensureCyl = (eq) => {
    const key = eq || 'CYL01';
    if (!cylMap.has(key)) {
      cylMap.set(key, {
        id: key,
        extOut: null,
        retOut: null,
        extLimIn: null,
        retLimIn: null,
        doubleSolenoid: false,
      });
    }
    return cylMap.get(key);
  };

  for (const e of entries) {
    const tKey = e.tableName || 'IO_Default';
    if (!tableMap.has(tKey)) tableMap.set(tKey, []);
    tableMap.get(tKey).push({
      name: e.tagName,
      dataTypeName: e.dataType,
      logicalAddress: e.normalizedAddress,
      comment: e.comment,
    });

    switch (e.role) {
      case 'estop_ch1':
        safety.estopCh1 = safety.estopCh1 || e;
        break;
      case 'estop_ch2':
        safety.estopCh2 = safety.estopCh2 || e;
        break;
      case 'safety_gate':
        safety.safetyGate = safety.safetyGate || e;
        break;
      case 'edm_feedback':
        safety.edmFeedback = safety.edmFeedback || e;
        break;
      case 'safety_reset':
        safety.safetyReset = safety.safetyReset || e;
        break;
      case 'start_btn':
        panel.startBtn = panel.startBtn || e;
        break;
      case 'stop_btn':
        panel.stopBtn = panel.stopBtn || e;
        break;
      case 'fault_reset':
        panel.faultResetBtn = panel.faultResetBtn || e;
        break;
      case 'auto_mode':
        panel.autoModeSw = panel.autoModeSw || e;
        break;
      case 'air_pressure_ok':
        panel.airPressureOk = panel.airPressureOk || e;
        break;
      case 'lamp_run':
        panel.lampRun = panel.lampRun || e;
        break;
      case 'lamp_fault':
        panel.lampFault = panel.lampFault || e;
        break;
      case 'lamp_ready':
        panel.lampReady = panel.lampReady || e;
        break;
      case 'motor_fwd_cmd': {
        const m = ensureMotor(e.equipment);
        m.fwdOut = e;
        if (e.useFeedback) m.useFeedback = true;
        break;
      }
      case 'motor_rev_cmd': {
        const m = ensureMotor(e.equipment);
        m.revOut = e;
        if (e.useFeedback) m.useFeedback = true;
        break;
      }
      case 'motor_overload': {
        const m = ensureMotor(e.equipment);
        m.overloadIn = e;
        break;
      }
      case 'motor_fbk_fwd': {
        const m = ensureMotor(e.equipment);
        m.fbkFwdIn = e;
        m.useFeedback = true;
        break;
      }
      case 'motor_fbk_rev': {
        const m = ensureMotor(e.equipment);
        m.fbkRevIn = e;
        m.useFeedback = true;
        break;
      }
      case 'cyl_ext_cmd': {
        const c = ensureCyl(e.equipment);
        c.extOut = e;
        if (c.retOut) c.doubleSolenoid = true;
        break;
      }
      case 'cyl_ret_cmd': {
        const c = ensureCyl(e.equipment);
        c.retOut = e;
        if (c.extOut) c.doubleSolenoid = true;
        break;
      }
      case 'cyl_ext_lim': {
        const c = ensureCyl(e.equipment);
        c.extLimIn = e;
        break;
      }
      case 'cyl_ret_lim': {
        const c = ensureCyl(e.equipment);
        c.retLimIn = e;
        break;
      }
      case 'analog_in': {
        const engMin = e.engMin !== null ? e.engMin : 0.0;
        const engMax = e.engMax !== null ? e.engMax : 100.0;
        const span = engMax - engMin;
        analogs.push({
          id: e.equipment || `AI_${analogs.length + 1}`,
          tag: e,
          bipolar: Boolean(e.bipolar),
          rawMin: e.rawMin !== null ? e.rawMin : e.bipolar ? -27648.0 : 0.0,
          rawMax: e.rawMax !== null ? e.rawMax : 27648.0,
          engMin,
          engMax,
          unit: e.unit || '',
          alarmLL: e.alarmLL !== null ? e.alarmLL : engMin + span * 0.05,
          alarmL: e.alarmL !== null ? e.alarmL : engMin + span * 0.15,
          alarmH: e.alarmH !== null ? e.alarmH : engMin + span * 0.85,
          alarmHH: e.alarmHH !== null ? e.alarmHH : engMin + span * 0.95,
        });
        break;
      }
      case 'analog_out':
        analogOutputs.push({ id: e.equipment || `AO_${analogOutputs.length + 1}`, tag: e });
        break;
      case 'process_di':
        processSensors.push(e);
        break;
      case 'process_do':
        auxOutputs.push(e);
        break;
      default:
        break;
    }
  }

  for (const m of motorMap.values()) {
    if (!m.fwdOut && !m.revOut) {
      const ref = m.overloadIn || m.fbkFwdIn || m.fbkRevIn || { sheet: '', row: 0, tagName: m.id, address: '' };
      addViolation(
        'EQUIPMENT_INCOMPLETE_WIRING',
        'error',
        { sheet: ref.sheet, row: ref.row, tagName: m.id, address: ref.address, field: 'equipment' },
        `电机设备 "${m.id}" 声明了过载/反馈信号但缺少输出接触器（motor_fwd_cmd / motor_rev_cmd）。`
      );
    }
  }

  for (const c of cylMap.values()) {
    if (!c.extOut) {
      const ref = c.retOut || c.extLimIn || c.retLimIn || { sheet: '', row: 0, tagName: c.id, address: '' };
      addViolation(
        'EQUIPMENT_INCOMPLETE_WIRING',
        'error',
        { sheet: ref.sheet, row: ref.row, tagName: c.id, address: ref.address, field: 'equipment' },
        `气缸设备 "${c.id}" 缺少伸出电磁阀输出（cyl_ext_cmd）。`
      );
    }
    if (c.extOut && c.retOut) c.doubleSolenoid = true;
  }

  const tagTables = [...tableMap.entries()].map(([tableName, tags]) => ({ tableName, tags }));

  return {
    safety,
    panel,
    motors: [...motorMap.values()],
    cylinders: [...cylMap.values()],
    analogs,
    analogOutputs,
    processSensors,
    auxOutputs,
    tagTables,
  };
}

function buildIoSummary(entries, equipment) {
  const counts = { total: entries.length, DI: 0, DO: 0, AI: 0, AO: 0, M: 0 };
  for (const e of entries) {
    if (e.ioType === 'DI') counts.DI++;
    else if (e.ioType === 'DO') counts.DO++;
    else if (e.ioType === 'AI') counts.AI++;
    else if (e.ioType === 'AO') counts.AO++;
    else if (e._addrArea === 'I') counts.DI += e._addrParsed && e._addrParsed.widthCode === 'X' ? 1 : 0;
    else if (e._addrArea === 'Q') counts.DO += e._addrParsed && e._addrParsed.widthCode === 'X' ? 1 : 0;
    else if (e._addrArea === 'M') counts.M++;
  }
  return {
    ...counts,
    tagTableCount: equipment.tagTables.length,
    motorCount: equipment.motors.length,
    cylinderCount: equipment.cylinders.length,
    analogInCount: equipment.analogs.length,
    analogOutCount: equipment.analogOutputs.length,
    processSensorCount: equipment.processSensors.length,
    hasDualEStop: Boolean(equipment.safety.estopCh1 && equipment.safety.estopCh2),
  };
}

function validateIoExcel(args = {}) {
  const res = parseAndValidateIo(args, {
    strictSafetyPolarity: args.strict_safety_polarity !== false,
    maxIoByte: args.max_io_byte,
    maxMemoryByte: args.max_memory_byte,
  });
  return {
    ok: true,
    action: 'validate_io_excel',
    valid: res.valid,
    errorCount: res.errorCount,
    warningCount: res.warningCount,
    violations: res.violations,
    skippedSheets: res.skippedSheets,
    processSheets: res.processSheets || [],
    hasProcessSequence: Boolean(res.processSequence),
    summary: res.summary,
    tagTables: res.equipment.tagTables.map((t) => ({ tableName: t.tableName, count: t.tags.length })),
  };
}

module.exports = {
  readXlsxWorkbook,
  writeXlsxWorkbook,
  parsePlcAddress,
  parseAndValidateIo,
  validateIoExcel,
  parseProcessSheetRows,
};
