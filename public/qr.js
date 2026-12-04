/**
 * 纯前端二维码生成器（零依赖，离线可用）
 * 基于 QR Code 标准实现，支持 Byte 模式 + 纠错等级 M
 *
 * 为什么自己写：原来用 api.qrserver.com 生成，但公司内网访问不了外网，
 * 二维码就显示不出来。本地生成不依赖任何网络。
 */

// ---------- Reed-Solomon 纠错 ----------
const EXP_TABLE = new Uint8Array(512);
const LOG_TABLE = new Uint8Array(256);

(function initTables() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP_TABLE[i] = x;
    LOG_TABLE[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP_TABLE[i] = EXP_TABLE[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP_TABLE[LOG_TABLE[a] + LOG_TABLE[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= gfMul(poly[j], EXP_TABLE[i]);
      next[j + 1] ^= poly[j];
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Array(data.length + ecCount).fill(0);
  for (let i = 0; i < data.length; i++) res[i] = data[i];
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

// ---------- 版本容量表（纠错等级 M）----------
// [版本]: { totalCodewords, ecCodewordsPerBlock, blocks }
const VERSION_INFO_M = {
  1: { total: 26, ecPerBlock: 10, blocks: 1 },
  2: { total: 44, ecPerBlock: 16, blocks: 1 },
  3: { total: 70, ecPerBlock: 26, blocks: 1 },
  4: { total: 100, ecPerBlock: 18, blocks: 2 },
  5: { total: 134, ecPerBlock: 24, blocks: 2 },
  6: { total: 172, ecPerBlock: 16, blocks: 4 },
  7: { total: 196, ecPerBlock: 18, blocks: 4 },
  8: { total: 242, ecPerBlock: 22, blocks: 4 },
  9: { total: 292, ecPerBlock: 22, blocks: 5 },
  10: { total: 346, ecPerBlock: 26, blocks: 5 },
  11: { total: 404, ecPerBlock: 30, blocks: 5 },
  12: { total: 466, ecPerBlock: 22, blocks: 8 },
  13: { total: 532, ecPerBlock: 22, blocks: 9 },
  14: { total: 581, ecPerBlock: 24, blocks: 9 },
  15: { total: 655, ecPerBlock: 24, blocks: 10 },
  16: { total: 733, ecPerBlock: 28, blocks: 10 },
  17: { total: 815, ecPerBlock: 28, blocks: 11 },
  18: { total: 901, ecPerBlock: 26, blocks: 13 },
  19: { total: 991, ecPerBlock: 26, blocks: 14 },
  20: { total: 1085, ecPerBlock: 26, blocks: 16 },
};

// 对齐图案位置
const ALIGNMENT_POS = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
  6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46],
  10: [6, 28, 50], 11: [6, 30, 54], 12: [6, 32, 58],
  13: [6, 34, 62], 14: [6, 26, 46, 66], 15: [6, 26, 48, 70],
  16: [6, 26, 50, 74], 17: [6, 30, 54, 78], 18: [6, 30, 56, 82],
  19: [6, 30, 58, 86], 20: [6, 34, 62, 90],
};

/** 根据数据长度选版本 */
function pickVersion(byteLen) {
  // 每个版本可容纳的数据字节数（Byte 模式，纠错 M）
  for (let v = 1; v <= 20; v++) {
    const info = VERSION_INFO_M[v];
    const dataCodewords = info.total - info.ecPerBlock * info.blocks;
    // 扣除模式指示符(4bit) + 字符计数(8或16bit) + 终止符
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    const capacityBits = dataCodewords * 8 - headerBits;
    if (byteLen * 8 <= capacityBits) return v;
  }
  return 20;
}

/** 构造数据码字 */
function buildDataCodewords(bytes, version) {
  const info = VERSION_INFO_M[version];
  const dataCodewords = info.total - info.ecPerBlock * info.blocks;
  const bits = [];

  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  push(0b0100, 4); // Byte 模式
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);

  // 终止符
  const maxBits = dataCodewords * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    codewords.push(v);
  }

  // 填充
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (codewords.length < dataCodewords) {
    codewords.push(padBytes[pi % 2]);
    pi++;
  }
  return codewords;
}

/** 生成矩阵 */
function buildMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  const version = pickVersion(bytes.length);
  const info = VERSION_INFO_M[version];
  const size = 17 + version * 4;

  const dataCodewords = buildDataCodewords(bytes, version);
  const dataPerBlock = Math.floor(dataCodewords.length / info.blocks);

  // 分块 + 纠错
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let b = 0; b < info.blocks; b++) {
    const blockData = dataCodewords.slice(offset, offset + dataPerBlock);
    offset += dataPerBlock;
    dataBlocks.push(blockData);
    ecBlocks.push(rsEncode(blockData, info.ecPerBlock));
  }

  // 交织
  const finalCodewords = [];
  for (let i = 0; i < dataPerBlock; i++) {
    for (const block of dataBlocks) finalCodewords.push(block[i]);
  }
  for (let i = 0; i < info.ecPerBlock; i++) {
    for (const block of ecBlocks) finalCodewords.push(block[i]);
  }

  // 矩阵
  const modules = Array.from({ length: size }, () => new Array(size).fill(null));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));

  const setModule = (r, c, dark) => {
    if (r >= 0 && r < size && c >= 0 && c < size) modules[r][c] = dark;
  };
  const setReserved = (r, c) => {
    if (r >= 0 && r < size && c >= 0 && c < size) reserved[r][c] = true;
  };

  // 定位图案
  const placeFinder = (row, col) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = row + r;
        const cc = col + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const isDark =
          (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
          (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
          (r >= 2 && r <= 4 && c >= 2 && c <= 4);
        setModule(rr, cc, isDark);
        setReserved(rr, cc);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // 定时图案
  for (let i = 8; i < size - 8; i++) {
    setModule(6, i, i % 2 === 0);
    setReserved(6, i);
    setModule(i, 6, i % 2 === 0);
    setReserved(i, 6);
  }

  // 对齐图案
  const alignPos = ALIGNMENT_POS[version] || [];
  for (const r of alignPos) {
    for (const c of alignPos) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const isDark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setModule(r + dr, c + dc, isDark);
          setReserved(r + dr, c + dc);
        }
      }
    }
  }

  // 格式信息区预留
  for (let i = 0; i <= 8; i++) {
    setReserved(8, i);
    setReserved(i, 8);
  }
  for (let i = 0; i < 8; i++) {
    setReserved(8, size - 1 - i);
    setReserved(size - 1 - i, 8);
  }
  setModule(size - 8, 8, true);
  setReserved(size - 8, 8);

  // 版本信息（版本 >= 7）
  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        setReserved(size - 11 + j, i);
        setReserved(i, size - 11 + j);
      }
    }
  }

  // 放置数据
  let bitIndex = 0;
  const totalBits = finalCodewords.length * 8;
  const getBit = (idx) => {
    if (idx >= totalBits) return 0;
    return (finalCodewords[idx >> 3] >> (7 - (idx & 7))) & 1;
  };

  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col = 5;
    for (let i = 0; i < size; i++) {
      const row = upward ? size - 1 - i : i;
      for (let c = 0; c < 2; c++) {
        const cc = col - c;
        if (reserved[row][cc]) continue;
        modules[row][cc] = getBit(bitIndex) === 1;
        bitIndex++;
      }
    }
    upward = !upward;
  }

  // 掩码（用掩码 0：i+j 偶数取反）
  const maskFn = (r, c) => (r + c) % 2 === 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!reserved[r][c] && modules[r][c] !== null) {
        modules[r][c] = modules[r][c] !== maskFn(r, c);
      }
    }
  }

  // 格式信息（纠错等级 M=00，掩码 0）
  const formatBits = (0b00 << 3) | 0;
  let fmt = formatBits << 10;
  let rem = fmt;
  for (let i = 0; i < 10; i++) {
    if (rem & (1 << (14 - i))) rem ^= 0x537 << (4 - i);
  }
  const fmtFinal = ((formatBits << 10) | rem) ^ 0x5412;

  const fmtBit = (i) => ((fmtFinal >> i) & 1) === 1;

  // 左上
  for (let i = 0; i <= 5; i++) setModule(8, i, fmtBit(i));
  setModule(8, 7, fmtBit(6));
  setModule(8, 8, fmtBit(7));
  setModule(7, 8, fmtBit(8));
  for (let i = 9; i <= 14; i++) setModule(14 - i, 8, fmtBit(i));

  // 右上 / 左下
  for (let i = 0; i <= 7; i++) setModule(size - 1 - i, 8, fmtBit(i));
  for (let i = 8; i <= 14; i++) setModule(8, size - 15 + i, fmtBit(i));

  return modules;
}

/** 渲染成 SVG data URL */
export function qrDataUrl(text, scale = 5, margin = 4) {
  try {
    const modules = buildMatrix(text);
    const size = modules.length;
    const total = (size + margin * 2) * scale;

    let rects = '';
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (modules[r][c]) {
          const x = (c + margin) * scale;
          const y = (r + margin) * scale;
          rects += `<rect x="${x}" y="${y}" width="${scale}" height="${scale}"/>`;
        }
      }
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${total}" viewBox="0 0 ${total} ${total}"><rect width="${total}" height="${total}" fill="#fff"/><g fill="#000">${rects}</g></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  } catch (e) {
    console.error('[qr] 生成失败', e);
    return '';
  }
}
