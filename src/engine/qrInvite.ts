import { parsePublicKeyFingerprint } from './crypto';
import { formatGroupedCode, parseJoinCode } from './joinCode';

export interface RoomInvitePayload {
  uri: string;
  canonicalCode: string;
  groupedCode: string;
  hostFingerprint: string;
  roomName?: string;
  hostAddr?: string;
  hostEndpointId?: string;
  hostRelayUrl?: string;
}

export interface ParsedRoomInvite {
  canonicalCode: string;
  groupedCode: string;
  hostFingerprint: string | null;
  roomName?: string;
  hostAddr?: string;
  hostEndpointId?: string;
  hostRelayUrl?: string;
  fromQrUri: boolean;
}

const FORBIDDEN_SECRET_FIELDS = ['keyBase64', 'roomKey', 'privateKeyJwk', '"keys"', '&keys='];

function cleanSafeText(raw: string | null, maxLen: number): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLen);
}

function validateSafeHostAddr(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^[a-zA-Z0-9._:[\]-]{3,128}$/.test(trimmed) || !trimmed.includes(':')) {
    return undefined;
  }
  return trimmed;
}

export function validateSafeEndpointId(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(clean) ? clean : undefined;
}

export function validateSafeRelayUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length > 256 || /[\s\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return undefined;
    }
    if (parsed.search !== '' || parsed.hash !== '') return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

/**
 * Builds a `devchat://join?...` invitation URI containing ONLY the short-lived
 * join code, host SHA-256 public-key fingerprint, and optional room label/LAN/P2P hints.
 * Never includes plaintext room encryption keys or private identity material.
 */
export function createRoomInviteUri(params: {
  joinCode: string;
  hostFingerprint: string;
  roomName?: string;
  hostAddr?: string;
  hostEndpointId?: string;
  hostRelayUrl?: string;
}): RoomInvitePayload {
  const parsedCode = parseJoinCode(params.joinCode);
  if (!parsedCode.ok) {
    throw new Error(parsedCode.error);
  }
  const fp = parsePublicKeyFingerprint(params.hostFingerprint);
  if (!fp) {
    throw new Error('Valid 64-character host public-key fingerprint is required for QR invites.');
  }

  const query = new URLSearchParams();
  query.set('code', parsedCode.grouped);
  query.set('fp', fp);

  const safeName = cleanSafeText(params.roomName ?? null, 24);
  if (safeName) {
    query.set('name', safeName);
  }
  const safeAddr = validateSafeHostAddr(params.hostAddr ?? null);
  if (safeAddr) {
    query.set('addr', safeAddr);
  }
  const safeEid = validateSafeEndpointId(params.hostEndpointId);
  if (safeEid) {
    query.set('eid', safeEid);
  }
  const safeRelay = validateSafeRelayUrl(params.hostRelayUrl);
  if (safeRelay) {
    query.set('relay', safeRelay);
  }

  return {
    uri: `devchat://join?${query.toString()}`,
    canonicalCode: parsedCode.canonical,
    groupedCode: parsedCode.grouped,
    hostFingerprint: fp,
    ...(safeName ? { roomName: safeName } : {}),
    ...(safeAddr ? { hostAddr: safeAddr } : {}),
    ...(safeEid ? { hostEndpointId: safeEid } : {}),
    ...(safeRelay ? { hostRelayUrl: safeRelay } : {}),
  };
}

/**
 * Parses and strictly validates an invite QR URI (`devchat://join?...`) or plain join code.
 * Rejects URLs containing plaintext key fields, unsupported schemes, or invalid codes/fingerprints.
 */
export function parseRoomInviteInput(rawInput: string):
  | { ok: true; invite: ParsedRoomInvite }
  | { ok: false; error: string } {
  if (typeof rawInput !== 'string') {
    return { ok: false, error: 'Invite payload must be text.' };
  }
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 512) {
    return { ok: false, error: 'Invite payload is empty or exceeds maximum length.' };
  }

  for (const forbidden of FORBIDDEN_SECRET_FIELDS) {
    if (trimmed.includes(forbidden)) {
      return {
        ok: false,
        error: 'Rejected unsafe invite containing disallowed key material.',
      };
    }
  }

  if (trimmed.toLowerCase().startsWith('devchat://')) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return { ok: false, error: 'Malformed devchat:// invite URI.' };
    }
    const target = `${url.host}${url.pathname}`.toLowerCase();
    if (target !== 'join' && target !== 'join/') {
      return { ok: false, error: 'Unsupported devchat:// invite path; expected devchat://join.' };
    }
    const rawCode = url.searchParams.get('code') ?? '';
    const parsedCode = parseJoinCode(rawCode);
    if (!parsedCode.ok) {
      return { ok: false, error: `Invalid join code in QR invite: ${parsedCode.error}` };
    }

    const rawFp = url.searchParams.get('fp');
    let fp: string | null = null;
    if (rawFp !== null && rawFp.trim() !== '') {
      fp = parsePublicKeyFingerprint(rawFp);
      if (!fp) {
        return {
          ok: false,
          error: 'Invalid host public-key fingerprint in QR invite (expected 64 SHA-256 hex chars).',
        };
      }
    }

    return {
      ok: true,
      invite: {
        canonicalCode: parsedCode.canonical,
        groupedCode: parsedCode.grouped,
        hostFingerprint: fp,
        roomName: cleanSafeText(url.searchParams.get('name'), 48),
        hostAddr: validateSafeHostAddr(url.searchParams.get('addr')),
        hostEndpointId: validateSafeEndpointId(url.searchParams.get('eid')),
        hostRelayUrl: validateSafeRelayUrl(url.searchParams.get('relay')),
        fromQrUri: true,
      },
    };
  }

  if (trimmed.includes('://') || trimmed.toLowerCase().startsWith('javascript:')) {
    return { ok: false, error: 'Unsupported URL scheme in invite input; expected devchat://join or a 12-char join code.' };
  }

  const codeOnly = parseJoinCode(trimmed);
  if (!codeOnly.ok) {
    return { ok: false, error: codeOnly.error };
  }
  return {
    ok: true,
    invite: {
      canonicalCode: codeOnly.canonical,
      groupedCode: formatGroupedCode(codeOnly.canonical),
      hostFingerprint: null,
      fromQrUri: false,
    },
  };
}

// ---------------------------------------------------------------------------
// Compact standards-compliant ISO/IEC 18004 QR Code encoder (Byte mode, EC-M)
// Versions 1..10 supporting up to 213 UTF-8 bytes with zero external dependencies.
// ---------------------------------------------------------------------------

interface QrVersionSpec {
  version: number;
  maxBytes: number;
  ecPerBlock: number;
  blocks: Array<[number, number]>; // [count, dataCodewordsPerBlock]
  alignment: number[];
}

const QR_M_SPECS: QrVersionSpec[] = [
  { version: 1, maxBytes: 14, ecPerBlock: 10, blocks: [[1, 16]], alignment: [] },
  { version: 2, maxBytes: 26, ecPerBlock: 16, blocks: [[1, 28]], alignment: [6, 18] },
  { version: 3, maxBytes: 42, ecPerBlock: 26, blocks: [[1, 44]], alignment: [6, 22] },
  { version: 4, maxBytes: 62, ecPerBlock: 18, blocks: [[2, 32]], alignment: [6, 26] },
  { version: 5, maxBytes: 84, ecPerBlock: 24, blocks: [[2, 43]], alignment: [6, 30] },
  { version: 6, maxBytes: 106, ecPerBlock: 16, blocks: [[4, 27]], alignment: [6, 34] },
  { version: 7, maxBytes: 122, ecPerBlock: 18, blocks: [[4, 31]], alignment: [6, 22, 38] },
  { version: 8, maxBytes: 152, ecPerBlock: 22, blocks: [[2, 38], [2, 39]], alignment: [6, 24, 42] },
  { version: 9, maxBytes: 180, ecPerBlock: 22, blocks: [[3, 36], [2, 37]], alignment: [6, 26, 46] },
  { version: 10, maxBytes: 213, ecPerBlock: 26, blocks: [[4, 43], [1, 44]], alignment: [6, 28, 50] },
  { version: 11, maxBytes: 251, ecPerBlock: 30, blocks: [[1, 50], [4, 51]], alignment: [6, 30, 54] },
  { version: 12, maxBytes: 287, ecPerBlock: 22, blocks: [[6, 36], [2, 37]], alignment: [6, 32, 58] },
  { version: 13, maxBytes: 331, ecPerBlock: 22, blocks: [[8, 37], [1, 38]], alignment: [6, 34, 62] },
  { version: 14, maxBytes: 362, ecPerBlock: 24, blocks: [[4, 40], [5, 41]], alignment: [6, 26, 46, 66] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(data.length + ecCount);
  res.set(data, 0);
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

function computeFormatBits(maskPattern: number): number {
  // Error correction level M indicator = 00
  const data = maskPattern & 7;
  let bits = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((bits >> i) & 1) {
      bits ^= poly << (i - 10);
    }
  }
  return (((data << 10) | bits) ^ 0x5412) & 0x7fff;
}

function computeVersionBits(version: number): number {
  let bits = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((bits >> i) & 1) {
      bits ^= poly << (i - 12);
    }
  }
  return (version << 12) | bits;
}

export interface QrMatrixResult {
  version: number;
  size: number;
  modules: boolean[][];
}

/** Encodes `text` into a deterministic ISO/IEC 18004 QR matrix (Byte mode, EC Level M). */
export function encodeQrMatrix(text: string): QrMatrixResult {
  const bytes = new TextEncoder().encode(text);
  const spec = QR_M_SPECS.find((s) => bytes.length <= s.maxBytes);
  if (!spec) {
    throw new Error(`QR payload (${bytes.length} bytes) exceeds supported Version 14 EC-M limit.`);
  }

  const totalDataCodewords = spec.blocks.reduce((sum, [cnt, dcw]) => sum + cnt * dcw, 0);
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };

  // Mode: Byte (0100) + length (8 bits for V1..9, 16 bits for V10)
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) {
    pushBits(b, 8);
  }
  const capacityBits = totalDataCodewords * 8;
  pushBits(0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCodewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    dataCodewords.push(byte);
  }
  let padIdx = 0;
  const padBytes = [0xec, 0x11];
  while (dataCodewords.length < totalDataCodewords) {
    dataCodewords.push(padBytes[padIdx % 2]);
    padIdx += 1;
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let cursor = 0;
  for (const [count, dcw] of spec.blocks) {
    for (let b = 0; b < count; b++) {
      const slice = new Uint8Array(dataCodewords.slice(cursor, cursor + dcw));
      cursor += dcw;
      dataBlocks.push(slice);
      ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
    }
  }

  const interleaved: number[] = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) interleaved.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      interleaved.push(ec[i]);
    }
  }

  const size = 17 + spec.version * 4;
  const baseModules = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const isFixed = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  const setFixed = (r: number, c: number, val: boolean) => {
    baseModules[r][c] = val;
    isFixed[r][c] = true;
  };

  const placeFinder = (row: number, col: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = row + dr;
        const c = col + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dark =
          dr >= 0 &&
          dr <= 6 &&
          dc >= 0 &&
          dc <= 6 &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFixed(r, c, dark);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    if (!isFixed[6][i]) setFixed(6, i, dark);
    if (!isFixed[i][6]) setFixed(i, 6, dark);
  }

  // Alignment patterns
  for (const ar of spec.alignment) {
    for (const ac of spec.alignment) {
      if (isFixed[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setFixed(ar + dr, ac + dc, dark);
        }
      }
    }
  }

  // Reserve format info & dark module
  setFixed(4 * spec.version + 9, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (!isFixed[8][i]) setFixed(8, i, false);
    if (!isFixed[i][8]) setFixed(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    setFixed(8, size - 1 - i, false);
    if (i < 7) setFixed(size - 1 - i, 8, false);
  }

  // Version info (Version >= 7)
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFixed(r, c, dark);
      setFixed(c, r, dark);
    }
  }

  // Fill data bits in zig-zag order
  let bitIdx = 0;
  const totalBits = interleaved.length * 8;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    const upward = ((size - 1 - col) >> 1) % 2 === 0;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (const c of [col, col - 1]) {
        if (isFixed[r][c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          const b = interleaved[bitIdx >> 3];
          dark = ((b >> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
        baseModules[r][c] = dark;
      }
    }
  }

  // Evaluate all 8 standard masks and pick lowest penalty score
  const maskFns: Array<(r: number, c: number) => boolean> = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  let bestPenalty = Infinity;
  let bestModules = baseModules;

  for (let mask = 0; mask < 8; mask++) {
    const grid = baseModules.map((row, r) =>
      row.map((val, c) => (isFixed[r][c] ? val : maskFns[mask](r, c) ? !val : val)),
    );
    const fmt = computeFormatBits(mask);
    for (let i = 0; i < 15; i++) {
      const dark = ((fmt >> i) & 1) === 1;
      if (i < 6) grid[i][8] = dark;
      else if (i < 8) grid[i + 1][8] = dark;
      else grid[size - 15 + i][8] = dark;

      if (i < 8) grid[8][size - 1 - i] = dark;
      else if (i < 9) grid[8][15 - i] = dark;
      else grid[8][14 - i] = dark;
    }

    const penalty = evaluateQrPenalty(grid);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestModules = grid;
    }
  }

  return { version: spec.version, size, modules: bestModules };
}

function evaluateQrPenalty(grid: boolean[][]): number {
  const n = grid.length;
  let penalty = 0;
  let darkCount = 0;

  for (let r = 0; r < n; r++) {
    let runLen = 1;
    let runVal = grid[r][0];
    if (runVal) darkCount += 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c]) darkCount += 1;
      if (grid[r][c] === runVal) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runVal = grid[r][c];
        runLen = 1;
      }
    }
  }

  for (let c = 0; c < n; c++) {
    let runLen = 1;
    let runVal = grid[0][c];
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === runVal) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runVal = grid[r][c];
        runLen = 1;
      }
    }
  }

  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (grid[r + 1][c] === v && grid[r][c + 1] === v && grid[r + 1][c + 1] === v) {
        penalty += 3;
      }
    }
  }

  const percent = (darkCount * 100) / (n * n);
  const k = Math.min(
    Math.abs(Math.floor(percent / 5) * 5 - 50) / 5,
    Math.abs(Math.ceil(percent / 5) * 5 - 50) / 5,
  );
  penalty += k * 10;
  return penalty;
}
