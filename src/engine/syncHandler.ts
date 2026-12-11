import {
  buildDataPacket,
  type LanWirePacket,
  type LanSendResult,
} from './lanChannel';
import {
  buildHaveSummary,
  computeWants,
  filterMessagesForSync,
  createEmptyLogState,
  recordSequence,
  highestSeen,
  type RoomData,
  type Message,
  type AuthorLogStateData,
  type HaveSummary,
  type WantRange,
} from './sync';
import { verifyMessageAckPacket, applyMessageAckToRoom, buildMessageAckPacket } from './delivery';
import type { LocalIdentity, AuthorId, RoomId, Epoch, Sequence } from './types';

export interface SyncHandlerDeps {
  /** Local identity for signing ACKs and sync packets */
  localIdentity: LocalIdentity;
  /** Current room data getter - called each time to get fresh room state */
  getRoom: () => RoomData | null;
  /** Send a packet to a specific peer */
  sendToPeer: (targetId: string, packet: LanWirePacket) => Promise<LanSendResult>;
  /** Broadcast to all peers */
  broadcast: (packet: LanWirePacket) => Promise<LanSendResult>;
  /** Get current timestamp */
  nowMs: () => number;
}

/**
 * Result of handling an incoming sync packet
 */
export interface SyncHandleResult {
  handled: boolean;
  /** Any response packets to send */
  responsePackets?: LanWirePacket[];
  /** Target peer ID for response packets (if unicast) */
  targetPeerId?: string;
  /** Updated room state (if room was modified) */
  updatedRoom?: RoomData;
}

/**
 * Handles incoming sync-related packets (have, want, sync_request, message_ack)
 * and generates appropriate responses.
 */
export class SyncHandler {
  private deps: SyncHandlerDeps;

  constructor(deps: SyncHandlerDeps) {
    this.deps = deps;
  }

  /**
   * Process an incoming packet. Returns result indicating if handled and any response packets.
   */
  async handleIncoming(packet: LanWirePacket): Promise<SyncHandleResult> {
    switch (packet.type) {
      case 'message_ack':
        return this.handleMessageAck(packet);
      case 'have':
        return this.handleHave(packet);
      case 'want':
        return this.handleWant(packet);
      case 'sync_request':
        return this.handleSyncRequest(packet);
      default:
        return { handled: false };
    }
  }

  /**
   * Handle incoming message acknowledgement.
   * Returns the updated room for the caller to apply.
   */
  private async handleMessageAck(packet: LanWirePacket): Promise<SyncHandleResult> {
    const room = this.deps.getRoom();
    if (!room) return { handled: false };

    const ackPacket = packet as { senderId: string; messageId: string };
    const isValid = await verifyMessageAckPacket({
      room,
      packet: packet as any,
    });

    if (!isValid) return { handled: false };

    // Return the updated room for the caller to apply
    const updatedRoom = applyMessageAckToRoom(room, ackPacket.senderId, ackPacket.messageId);
    return { handled: true, updatedRoom };
  }

  /**
   * Handle incoming HAVE summary from a peer.
   * Computes missing ranges and returns WANT request to send.
   */
  private async handleHave(packet: LanWirePacket): Promise<SyncHandleResult> {
    const room = this.deps.getRoom();
    if (!room) return { handled: false };

    const havePacket = packet as any;

    // Validate the HAVE summary is for our room and epoch
    if (havePacket.summary.roomId !== room.roomId) return { handled: false };
    if (havePacket.summary.currentEpoch !== undefined && havePacket.summary.currentEpoch !== room.currentEpoch) {
      return { handled: false };
    }

    // Build local logs from room
    const localLogs: Record<string, any> = {};
    for (const [authorId, log] of Object.entries(room.logs)) {
      localLogs[authorId] = log;
    }

    // Compute what we're missing
    const wants = computeWants(localLogs, havePacket.summary, 32);

    if (wants.length === 0) return { handled: true };

    // Return WANT request to send back to the sender
    const wantPacket: any = {
      type: 'want',
      senderId: this.deps.localIdentity.authorId,
      targetId: havePacket.senderId,
      roomId: room.roomId,
      wants,
      collabWants: [], // Could add collab sync later
    };

    return { handled: true, responsePackets: [wantPacket], targetPeerId: havePacket.senderId };
  }

  /**
   * Handle incoming WANT request from a peer.
   * Returns DATA packets for requested message ranges.
   */
  private async handleWant(packet: LanWirePacket): Promise<SyncHandleResult> {
    const room = this.deps.getRoom();
    if (!room) return { handled: false };

    const wantPacket = packet as any;

    // Validate the WANT is for our room
    if (wantPacket.roomId !== room.roomId) return { handled: false };

    // Filter messages for sync
    const messages = filterMessagesForSync(room, wantPacket.senderId, wantPacket.wants, 64);

    // Build DATA packets for each requested message
    const responsePackets: LanWirePacket[] = [];
    for (const msg of messages) {
      const dataPacket = buildDataPacket(this.deps.localIdentity.authorId, room.roomId, msg);
      responsePackets.push(dataPacket);
    }

    return { handled: true, responsePackets, targetPeerId: wantPacket.senderId };
  }

  /**
   * Handle incoming SYNC_REQUEST from a peer.
   * Responds with our HAVE summary.
   */
  private async handleSyncRequest(packet: LanWirePacket): Promise<SyncHandleResult> {
    const room = this.deps.getRoom();
    if (!room) return { handled: false };

    const syncPacket = packet as any;

    // Validate the sync request is for our room
    if (syncPacket.roomId !== room.roomId) return { handled: false };

    // Build and send our HAVE summary
    const haveSummary = buildHaveSummary(room);
    const havePacket: any = {
      type: 'have',
      senderId: this.deps.localIdentity.authorId,
      summary: haveSummary,
    };

    return { handled: true, responsePackets: [havePacket], targetPeerId: syncPacket.senderId };
  }

  /**
   * Automatically send ACK for a newly ingested message.
   * Called after successful message ingestion.
   */
  async sendAutoAck(msg: any): Promise<void> {
    const room = this.deps.getRoom();
    if (!room) return;

    const { localIdentity, sendToPeer } = this.deps;

    // Only ACK messages from other peers
    if (msg.authorId === localIdentity.authorId) return;

    try {
      const ackPacket = await buildMessageAckPacket({
        roomId: room.roomId,
        targetId: msg.authorId,
        messageId: msg.id,
        epoch: msg.epoch,
        sequence: msg.sequence,
        senderIdentity: localIdentity,
      });

      await sendToPeer(msg.authorId, ackPacket);
    } catch (err) {
      // Silently ignore ACK failures - they'll be retried
      console.warn('Failed to send auto ACK:', err);
    }
  }

  /**
   * Broadcast our HAVE summary to all peers (periodic or on connect).
   */
  async broadcastHave(): Promise<void> {
    const room = this.deps.getRoom();
    if (!room) return;

    const { localIdentity, broadcast } = this.deps;
    const haveSummary = buildHaveSummary(room);
    const havePacket: any = {
      type: 'have',
      senderId: localIdentity.authorId,
      summary: haveSummary,
    };
    await broadcast(havePacket);
  }

  /**
   * Request sync from a specific peer (send sync_request).
   */
  async requestSync(targetId: string): Promise<void> {
    const room = this.deps.getRoom();
    if (!room) return;

    const { localIdentity, sendToPeer } = this.deps;
    const syncPacket: any = {
      type: 'sync_request',
      senderId: localIdentity.authorId,
      targetId,
      roomId: room.roomId,
      currentEpoch: room.currentEpoch,
    };
    await sendToPeer(targetId, syncPacket);
  }
}

/**
 * Outbox for durable message storage and retry management.
 * Separates pending outbound messages from room message storage.
 */
export interface OutboxEntry {
  id: string;
  roomId: RoomId;
  targetId: AuthorId | null; // null = broadcast
  packet: LanWirePacket;
  status: 'pending' | 'sending' | 'sent' | 'delivered' | 'failed';
  retryCount: number;
  maxRetries: number;
  createdAtMs: number;
  lastAttemptAtMs: number;
  nextRetryAtMs: number;
  error?: string;
}

export interface Outbox {
  enqueue(entry: Omit<OutboxEntry, 'id' | 'status' | 'retryCount' | 'createdAtMs' | 'lastAttemptAtMs' | 'nextRetryAtMs'>): string;
  getPending(nowMs: number, maxBatch: number): OutboxEntry[];
  markSending(id: string, nowMs: number): boolean;
  markSent(id: string, nowMs: number): boolean;
  markDelivered(id: string, nowMs: number): boolean;
  markFailed(id: string, error: string, nowMs: number): boolean;
  remove(id: string): boolean;
  getAll(): OutboxEntry[];
}

/**
 * Creates an in-memory outbox (can be extended to persist to SQLite).
 */
export function createMemoryOutbox(): Outbox {
  const entries = new Map<string, OutboxEntry>();

  return {
    enqueue(entry) {
      const id = `${entry.roomId}:${entry.targetId ?? 'broadcast'}:${Date.now()}:${Math.random().toString(36).slice(2, 9)}`;
      const now = Date.now();
      const fullEntry: OutboxEntry = {
        ...entry,
        id,
        status: 'pending',
        retryCount: 0,
        createdAtMs: now,
        lastAttemptAtMs: 0,
        nextRetryAtMs: now,
      };
      entries.set(id, fullEntry);
      return id;
    },

    getPending(nowMs: number, maxBatch: number) {
      return Array.from(entries.values())
        .filter(e => e.status === 'pending' || (e.status === 'sending' && e.nextRetryAtMs <= nowMs))
        .sort((a, b) => a.nextRetryAtMs - b.nextRetryAtMs)
        .slice(0, maxBatch);
    },

    markSending(id: string, nowMs: number) {
      const entry = entries.get(id);
      if (!entry || entry.status !== 'pending') return false;
      entry.status = 'sending';
      entry.lastAttemptAtMs = nowMs;
      return true;
    },

    markSent(id: string, nowMs: number) {
      const entry = entries.get(id);
      if (!entry || entry.status !== 'sending') return false;
      entry.status = 'sent';
      return true;
    },

    markDelivered(id: string, nowMs: number) {
      const entry = entries.get(id);
      if (!entry || entry.status !== 'sent') return false;
      entry.status = 'delivered';
      return true;
    },

    markFailed(id: string, error: string, nowMs: number) {
      const entry = entries.get(id);
      if (!entry || entry.status === 'delivered') return false;
      entry.retryCount += 1;
      entry.status = entry.retryCount >= entry.maxRetries ? 'failed' : 'pending';
      entry.error = error;
      entry.lastAttemptAtMs = nowMs;
      if (entry.status === 'pending') {
        entry.nextRetryAtMs = nowMs + Math.min(30000, 1500 * 2 ** (entry.retryCount - 1));
      }
      return true;
    },

    remove(id: string) {
      return entries.delete(id);
    },

    getAll() {
      return Array.from(entries.values());
    },
  };
}

/**
 * Peer-to-peer message forwarding.
 * When peer A has messages for peer B, and peer C connects to both,
 * C can forward A's messages to B.
 */
export interface ForwardingRequest {
  sourcePeerId: AuthorId;
  targetPeerId: AuthorId;
  roomId: RoomId;
  messageIds: string[];
}

export async function forwardMessages(
  room: RoomData,
  request: ForwardingRequest,
  sendToPeer: (targetId: string, packet: any) => Promise<LanSendResult>,
): Promise<{ forwarded: number; failed: number }> {
  let forwarded = 0;
  let failed = 0;

  for (const msgId of request.messageIds) {
    const msg = room.messages[msgId];
    if (!msg) {
      failed++;
      continue;
    }

    // Only forward if source peer authored the message
    if (msg.authorId !== request.sourcePeerId) {
      failed++;
      continue;
    }

    // Check if target peer is an active member
    const targetMember = room.members[request.targetPeerId];
    if (!targetMember || targetMember.status !== 'active') {
      failed++;
      continue;
    }

    const dataPacket = buildDataPacket(request.sourcePeerId, room.roomId, {
      ...room.messages[msg.id],
    } as any);

    const res = await sendToPeer(request.targetPeerId, dataPacket);
    if (res.ok) {
      forwarded++;
    } else {
      failed++;
    }
  }

  return { forwarded, failed };
}