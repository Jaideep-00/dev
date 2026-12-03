import { compareMessages, tickReceive } from './clock';
import { buildDataPacket, validateLanWirePacket } from './lanChannel';
import {
  MAX_TEXT_MESSAGE_BYTES,
  type AuthorId,
  type AuthorLogStateData,
  type DiagnosticsCounters,
  type DropReason,
  type HaveSummary,
  type Message,
  type RoomData,
  type Sequence,
  type WantRange,
} from './types';

export const MAX_OUT_OF_ORDER_PER_AUTHOR = 256;
export const MAX_SEQUENCE_GAP = 10_000;
export const MAX_SYNC_BATCH = 64;
export const MAX_SYNC_WANT_RANGES = 32;

export function createEmptyLogState(): AuthorLogStateData {
  return { highestContiguous: 0, outOfOrder: [] };
}

export function highestSeen(log: AuthorLogStateData): Sequence {
  if (log.outOfOrder.length === 0) return log.highestContiguous;
  return log.outOfOrder[log.outOfOrder.length - 1];
}

export function logContains(log: AuthorLogStateData, seq: Sequence): boolean {
  if (!Number.isSafeInteger(seq) || seq <= 0) return false;
  return seq <= log.highestContiguous || log.outOfOrder.includes(seq);
}

/** Record a sequence number with contiguous advancement and bounded out-of-order gap tracking. */
export function recordSequence(
  log: AuthorLogStateData,
  seq: Sequence,
): { recorded: boolean; next: AuthorLogStateData } {
  if (!Number.isSafeInteger(seq) || seq <= 0 || logContains(log, seq)) {
    return { recorded: false, next: log };
  }
  if (seq > log.highestContiguous + MAX_SEQUENCE_GAP) {
    return { recorded: false, next: log };
  }

  let highest = log.highestContiguous;
  const ooo = new Set(log.outOfOrder);

  if (seq === highest + 1) {
    highest = seq;
    while (ooo.has(highest + 1)) {
      ooo.delete(highest + 1);
      highest += 1;
    }
  } else {
    if (ooo.size >= MAX_OUT_OF_ORDER_PER_AUTHOR) {
      return { recorded: false, next: log };
    }
    ooo.add(seq);
  }

  return {
    recorded: true,
    next: {
      highestContiguous: highest,
      outOfOrder: Array.from(ooo).sort((a, b) => a - b),
    },
  };
}

export function missingRangesUpTo(
  log: AuthorLogStateData,
  remoteHighest: Sequence,
  batchBudget: number,
): Array<[Sequence, Sequence]> {
  if (
    !Number.isSafeInteger(remoteHighest) ||
    remoteHighest <= log.highestContiguous ||
    !Number.isSafeInteger(batchBudget) ||
    batchBudget <= 0
  ) {
    return [];
  }

  const ooo = new Set(log.outOfOrder);
  const ranges: Array<[Sequence, Sequence]> = [];
  let remaining = Math.min(batchBudget, MAX_SYNC_BATCH);
  let cursor = log.highestContiguous + 1;
  let openStart: Sequence | null = null;
  let iterations = 0;
  const maxScan = remaining + ooo.size + 1;

  while (cursor <= remoteHighest && remaining > 0 && iterations < maxScan) {
    iterations += 1;
    if (ooo.has(cursor)) {
      if (openStart !== null) {
        ranges.push([openStart, cursor - 1]);
        openStart = null;
      }
    } else {
      if (openStart === null) openStart = cursor;
      remaining -= 1;
    }
    cursor += 1;
  }

  if (openStart !== null) {
    ranges.push([openStart, cursor - 1]);
  }
  return ranges;
}

export function computeWants(
  localLogs: Record<AuthorId, AuthorLogStateData>,
  remoteHave: HaveSummary,
  maxMessagesPerBatch: number = 32,
): WantRange[] {
  const wants: WantRange[] = [];
  let budget = Math.max(0, Math.min(maxMessagesPerBatch, MAX_SYNC_BATCH));
  if (budget === 0 || !remoteHave || !remoteHave.authors || typeof remoteHave.authors !== 'object') {
    return wants;
  }

  for (const [authorId, remoteHighest] of Object.entries(remoteHave.authors)) {
    if (budget <= 0 || wants.length >= MAX_SYNC_WANT_RANGES) break;
    if (!Number.isSafeInteger(remoteHighest) || remoteHighest <= 0) continue;
    const state = localLogs[authorId] ?? createEmptyLogState();
    for (const [start, end] of missingRangesUpTo(state, remoteHighest, budget)) {
      if (wants.length >= MAX_SYNC_WANT_RANGES) break;
      budget -= end - start + 1;
      wants.push({ authorId, start, end });
    }
  }
  return wants;
}

export function buildHaveSummary(room: RoomData): HaveSummary {
  const authors: Record<AuthorId, Sequence> = {};
  for (const [authorId, log] of Object.entries(room.logs)) {
    authors[authorId] = highestSeen(log);
  }
  return { roomId: room.roomId, currentEpoch: room.currentEpoch, authors };
}

/**
 * Filters stored room messages for a `want` sync request.
 *
 * Enforces member removal and epoch boundaries so removed or unknown peers
 * can never pull post-removal history or metadata via synchronization.
 */
export function filterMessagesForSync(
  room: RoomData,
  requesterId: AuthorId,
  wants: WantRange[],
  maxTotal: number = MAX_SYNC_BATCH,
): Message[] {
  const requester = room.members[requesterId];
  if (!requester || requester.status !== 'active') return [];
  const effectiveMax = Math.max(0, Math.min(maxTotal, MAX_SYNC_BATCH));
  if (effectiveMax <= 0 || !Array.isArray(wants)) return [];

  const result: Message[] = [];
  for (const w of wants.slice(0, MAX_SYNC_WANT_RANGES)) {
    if (result.length >= effectiveMax) break;
    if (
      !w ||
      typeof w.authorId !== 'string' ||
      !Number.isSafeInteger(w.start) ||
      !Number.isSafeInteger(w.end) ||
      w.start <= 0 ||
      w.end < w.start ||
      w.end - w.start + 1 > MAX_SYNC_BATCH
    ) {
      continue;
    }
    const cappedEnd = Math.min(w.end, w.start + (effectiveMax - result.length) - 1);
    for (let seq = w.start; seq <= cappedEnd; seq += 1) {
      const msg = room.messages[`${w.authorId}:${seq}`];
      if (!msg) continue;
      if (requester.removedEpoch !== undefined && msg.epoch >= requester.removedEpoch) {
        continue;
      }
      if (msg.epoch < requester.joinedEpoch) {
        continue;
      }
      const author = room.members[msg.authorId];
      if (
        author?.status === 'removed' &&
        (author.removedEpoch === undefined || msg.epoch >= author.removedEpoch)
      ) {
        continue;
      }
      if (new TextEncoder().encode(msg.body).length > MAX_TEXT_MESSAGE_BYTES) {
        continue;
      }
      const wireSenderId = requesterId.length >= msg.authorId.length ? requesterId : msg.authorId;
      if (!validateLanWirePacket(buildDataPacket(wireSenderId, room.roomId, msg))) {
        continue;
      }
      result.push(msg);
      if (result.length >= effectiveMax) break;
    }
  }
  return result;
}

export function getAuthorsWithGaps(room: RoomData): AuthorId[] {
  return Object.entries(room.logs)
    .filter(([, log]) => log.outOfOrder.length > 0)
    .map(([authorId]) => authorId);
}

export function getOrderedMessages(room: RoomData): Message[] {
  return Object.values(room.messages).sort(compareMessages);
}

export function recordDrop(
  diag: DiagnosticsCounters,
  reason: DropReason,
): DiagnosticsCounters {
  const next = { ...diag };
  switch (reason) {
    case 'duplicate':
      next.droppedDuplicate += 1;
      break;
    case 'invalid_signature':
      next.droppedInvalidSignature += 1;
      break;
    case 'unknown_author':
      next.droppedUnknownAuthor += 1;
      break;
    case 'removed_author':
    case 'stale_epoch':
      next.droppedRemovedAuthor += 1;
      break;
    case 'oversized_body':
      next.droppedOversized += 1;
      break;
    default:
      next.droppedOther += 1;
      break;
  }
  return next;
}

export interface IngestResult {
  accepted: boolean;
  dropReason?: DropReason;
  room: RoomData;
  diagnostics: DiagnosticsCounters;
}

/** Pure message ingestion enforcing room ID, size ceiling, signature, membership, epoch ban, and deduplication. */
export function ingestMessage(
  room: RoomData,
  diagnostics: DiagnosticsCounters,
  msg: Message,
  signatureValid: boolean,
  isViewingRoom: boolean,
  nowMs: number = Date.now(),
): IngestResult {
  const drop = (reason: DropReason): IngestResult => ({
    accepted: false,
    dropReason: reason,
    room,
    diagnostics: recordDrop(diagnostics, reason),
  });

  if (msg.roomId !== room.roomId) return drop('wrong_room');
  if (!Number.isSafeInteger(msg.sequence) || msg.sequence <= 0) return drop('invalid_sequence');
  if (msg.id !== `${msg.authorId}:${msg.sequence}`) return drop('invalid_sequence');
  if (
    new TextEncoder().encode(msg.body).length > MAX_TEXT_MESSAGE_BYTES ||
    msg.ciphertextHex.length > (MAX_TEXT_MESSAGE_BYTES + 12 + 16) * 2
  ) {
    return drop('oversized_body');
  }
  if (!signatureValid) return drop('invalid_signature');

  const member = room.members[msg.authorId];
  if (!member) return drop('unknown_author');

  if (member.status === 'removed') {
    if (member.removedEpoch === undefined || msg.epoch >= member.removedEpoch) {
      return drop('removed_author');
    }
  }

  // Reject messages with epoch older or newer than the current room epoch to prevent
  // rollback and unauthenticated future-epoch injection.
  if (!Number.isSafeInteger(msg.epoch) || msg.epoch <= 0 || msg.epoch !== room.currentEpoch) {
    return drop('stale_epoch');
  }

  const prevLog = room.logs[msg.authorId] ?? createEmptyLogState();
  if (logContains(prevLog, msg.sequence)) return drop('duplicate');
  if (msg.sequence > prevLog.highestContiguous + MAX_SEQUENCE_GAP) {
    return drop('invalid_sequence');
  }
  if (
    msg.sequence !== prevLog.highestContiguous + 1 &&
    prevLog.outOfOrder.length >= MAX_OUT_OF_ORDER_PER_AUTHOR
  ) {
    return drop('invalid_sequence');
  }
  const { recorded, next: nextLog } = recordSequence(prevLog, msg.sequence);
  if (!recorded) return drop('duplicate');

  const nextClock = tickReceive(room.clock, msg.hlc, nowMs);
  const nextRoom: RoomData = {
    ...room,
    clock: nextClock,
    unreadCount: isViewingRoom ? 0 : room.unreadCount + 1,
    logs: { ...room.logs, [msg.authorId]: nextLog },
    messages: { ...room.messages, [msg.id]: { ...msg, verified: true } },
  };

  return { accepted: true, room: nextRoom, diagnostics };
}

export function getActiveMemberCount(room: RoomData): number {
  return Object.values(room.members).filter((m) => m.status === 'active').length;
}

export function getConnectedPeerCount(room: RoomData, selfId: AuthorId): number {
  return Object.values(room.members).filter(
    (m) => m.id !== selfId && m.status === 'active' && m.presence === 'connected',
  ).length;
}
