import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
  Activity,
  Bell,
  BellOff,
  Check,
  Code2,
  Copy,
  FileUp,
  Keyboard,
  Plus,
  Search,
  Send,
  Settings,
  SlidersHorizontal,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { CommandPalette } from './components/CommandPalette';
import { CreateRoomModal } from './components/CreateRoomModal';
import { DiagnosticsScreen } from './components/DiagnosticsScreen';
import { FirstRunScreen } from './components/FirstRunScreen';
import { JoinRoomModal } from './components/JoinRoomModal';
import { MessageLine } from './components/MessageLine';
import { RoomSettingsScreen } from './components/RoomSettingsScreen';
import { RoomSigil } from './components/RoomSigil';
import { SettingsScreen } from './components/SettingsScreen';
import { ShortcutsDialog } from './components/ShortcutsDialog';
import { StatusDot } from './components/StatusDot';
import { createClock, tickLocal } from './engine/clock';
import {
  decryptRoomPayload,
  deriveAuthorId,
  encryptRoomPayload,
  generateIdentityKeypair,
  generateRoomKeyBase64,
  randomRoomId,
  sha256Hex,
} from './engine/crypto';
import { generateJoinCode } from './engine/joinCode';
import { signMessage, verifyMessage } from './engine/messageAuth';
import {
  applySendOutcomeToRoom,
  markMessageDeliveryPending,
  prepareDataPacketForSend,
} from './engine/delivery';
import {
  BrowserLanMesh,
  buildDataPacket,
  isValidGitHubRepoUrl,
  type LanWirePacket,
  wireMessageToMessage,
} from './engine/lanChannel';
import {
  applyKeyRotation,
  applySelfRemovalNotice,
  buildJoinAcceptPacket,
  buildJoinRejectPacket,
  buildKeyRotateAckPacket,
  buildMemberJoinedPacket,
  createJoinRequest,
  createSyncRequest,
  getCatchUpPacketsForPeer,
  getPendingRotationPacketsForRetry,
  markRotationAcked,
  matchJoinRequest,
  verifyAndUnwrapJoinAccept,
  verifyJoinRejectPacket,
  verifyKeyRotateAckPacket,
  verifyKeyRotation,
  verifyMemberJoined,
  verifySelfRemovalNotice,
  type JoinRequestPacket,
} from './engine/keyExchangePackets';
import { executeMemberRemoval } from './engine/memberRemoval';
import { NetworkPacketGuard } from './engine/packetSecurity';
import { nextDiscoveryStage, sanitizeWindowsFilename } from './engine/safety';
import {
  createInitialWorkspace,
  DISCOVERABLE_LAN_ROOMS,
  INITIAL_DIAGNOSTICS,
} from './engine/seed';
import {
  clearNativeWorkspace,
  deleteNativeRoomFts,
  indexNativeMessageFts,
  isTauriRuntime,
  loadNativeWorkspaceResult,
  saveNativeWorkspaceResult,
} from './engine/tauriBridge';
import {
  loadProtectedWorkspace,
  saveProtectedWorkspace,
  type WorkspaceLoadReason,
} from './engine/localStorageCrypto';
import {
  buildHaveSummary,
  computeWants,
  createEmptyLogState,
  filterMessagesForSync,
  getActiveMemberCount,
  getAuthorsWithGaps,
  getConnectedPeerCount,
  getOrderedMessages,
  highestSeen,
  ingestMessage,
  logContains,
  recordDrop,
  recordSequence,
} from './engine/sync';
import {
  MAX_FILE_BYTES,
  MAX_TEXT_MESSAGE_BYTES,
  type AuthorId,
  type DiagnosticsCounters,
  type DiscoveryStage,
  type LocalIdentity,
  type Member,
  type Message,
  type MessageKind,
  type RoomData,
  type RoomId,
  type SimNetSettings,
  type SyncDotState,
} from './engine/types';

type ScreenKind =
  | 'room'
  | 'first-run'
  | 'create'
  | 'join'
  | 'room-settings'
  | 'diagnostics'
  | 'settings';

const STORAGE_KEY = 'devchat-workspace-v1';

interface PersistedWorkspace {
  theme: 'dark' | 'light';
  identity: LocalIdentity;
  rooms: Record<RoomId, RoomData>;
  activeRoomId: RoomId | null;
  diagnostics: DiagnosticsCounters;
}

const CODE_LANGUAGES = ['rust', 'typescript', 'sql', 'powershell', 'bash', 'json', 'plaintext'];

export default function App() {
  const [ready, setReady] = useState(false);
  const [storageRecovery, setStorageRecovery] = useState<{
    reason: WorkspaceLoadReason;
    message: string;
    dataPreserved: boolean;
  } | null>(null);
  const [confirmResetChecked, setConfirmResetChecked] = useState(false);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [screen, setScreen] = useState<ScreenKind>('room');
  const [identity, setIdentity] = useState<LocalIdentity | null>(null);
  const [rooms, setRooms] = useState<Record<RoomId, RoomData>>({});
  const [repoShortcut] = useState(() => {
    const saved = localStorage.getItem('devchat-repository-url-v1');
    return saved && isValidGitHubRepoUrl(saved) ? saved : 'https://github.com/Jaideep-00/dev';
  });


  type PinnedTask = {
    roomId: string;
    messageId: string;
    assignedTo: string;
    status: 'To do' | 'In progress' | 'Done';
  };

  const [pinnedTasks, setPinnedTasks] = useState<PinnedTask[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('devchat-pinned-tasks-v1') || '[]');
    } catch {
      return [];
    }
  });

  useEffect(() => {
    localStorage.setItem('devchat-pinned-tasks-v1', JSON.stringify(pinnedTasks));
  }, [pinnedTasks]);

  function togglePinnedTask(message: Message) {
    setPinnedTasks((current) => {
      const exists = current.some((task) => task.messageId === message.id);
      if (exists) {
        return current.filter((task) => task.messageId !== message.id);
      }
      return [
        ...current,
        {
          roomId: message.roomId,
          messageId: message.id,
          assignedTo: message.authorId,
          status: 'To do',
        },
      ];
    });
  }

  function updatePinnedTask(messageId: string, patch: Partial<PinnedTask>) {
    setPinnedTasks((current) =>
      current.map((task) =>
        task.messageId === messageId ? { ...task, ...patch } : task
      )
    );
  }

  function jumpToPinnedTask(task: PinnedTask) {
    if (!rooms[task.roomId]) return;
    selectRoom(task.roomId);
    window.setTimeout(() => {
      document.getElementById(`message-${CSS.escape(task.messageId)}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 150);
  }

  // Local-only pinned messages, stored separately for each room.
  const [pinnedMessageIds, setPinnedMessageIds] = useState<Record<string, string[]>>(() => {
    try {
      return JSON.parse(localStorage.getItem('devchat-pinned-messages-v1') || '{}');
    } catch {
      return {};
    }
  });
  const [pinnedMessageIndex, setPinnedMessageIndex] = useState(0);

  useEffect(() => {
    localStorage.setItem(
      'devchat-pinned-messages-v1',
      JSON.stringify(pinnedMessageIds)
    );
  }, [pinnedMessageIds]);

  const [activeRoomId, setActiveRoomId] = useState<RoomId | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsCounters>(INITIAL_DIAGNOSTICS);
  const [discoveryStage, setDiscoveryStage] = useState<DiscoveryStage>('mdns');
  const [simNet, setSimNet] = useState<SimNetSettings>({
    dropRatePercent: 0,
    partitioned: false,
    autoReplyEnabled: false,
  });
  const [allPeersOffline, setAllPeersOffline] = useState(false);
  const [syncingRooms, setSyncingRooms] = useState<Record<RoomId, boolean>>({});

  // UI overlays & composer state
  const [rightPanelOpen, setRightPanelOpen] = useState(true);
  const [windowWidth, setWindowWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [draft, setDraft] = useState('');
  const [codeMode, setCodeMode] = useState(false);
  const [codeLanguage, setCodeLanguage] = useState('rust');
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [composerNotice, setComposerNotice] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  // Missing messages held by simulated peers for gap healing demonstration
  const heldGapMessagesRef = useRef<Record<RoomId, Message[]>>({});
  const failedJoinAttemptsRef = useRef<number>(0);
  const pendingJoinResolversRef = useRef<
    Map<
      string,
      (res: { ok: true; roomId: string } | { ok: false; kind: 'wrong-code'; message: string }) => void
    >
  >(new Map());
  // Join code typed by the local user, keyed by request id (never transmitted).
  const pendingJoinMetaRef = useRef<Map<string, { canonicalCode: string }>>(new Map());
  // Recently handled join request ids, used to reject exact replays.
  const seenJoinRequestsRef = useRef<Map<string, number>>(new Map());
  // Bounded automatic retry counter for unacknowledged key rotations: `${roomId}:${epoch}` -> attempts.
  const rotationRetryCountRef = useRef<Map<string, number>>(new Map());
  // Per-room lock preventing concurrent member removals / key rotations.
  const removingRoomsRef = useRef<Set<RoomId>>(new Set());
  // Serializes async workspace encryption & persistence writes to prevent stale overwrites.
  const persistQueueRef = useRef<Promise<void>>(Promise.resolve());
  const prevAllPeersOfflineRef = useRef<boolean>(false);
  const meshRef = useRef<BrowserLanMesh | null>(null);
  const logEndRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Refs for fresh state inside BroadcastChannel callback
  const stateRef = useRef({ identity, rooms, activeRoomId, screen, diagnostics, allPeersOffline });
  stateRef.current = { identity, rooms, activeRoomId, screen, diagnostics, allPeersOffline };

  // Apply theme to document root
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  // Responsive window tracking
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 1-second timer for Invite Mode countdown
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const runWorkspaceBoot = useCallback(async (isCancelled?: () => boolean) => {
    try {
      const result = await loadProtectedWorkspace({
        isTauri: isTauriRuntime(),
        storageKey: STORAGE_KEY,
        storage: localStorage,
        loadNative: loadNativeWorkspaceResult,
        saveNative: saveNativeWorkspaceResult,
      });
      if (isCancelled?.()) return;

      if (result.status === 'ok') {
        const parsed = JSON.parse(result.workspaceJson) as PersistedWorkspace;
        if (parsed.identity && parsed.rooms) {
          setStorageRecovery(null);
          setConfirmResetChecked(false);
          setTheme(parsed.theme ?? 'dark');
          setIdentity(parsed.identity);
          setRooms(parsed.rooms);
          setActiveRoomId(parsed.activeRoomId ?? Object.keys(parsed.rooms)[0] ?? null);
          setDiagnostics(parsed.diagnostics ?? INITIAL_DIAGNOSTICS);
          setReady(true);
          return;
        }
        setStorageRecovery({
          reason: 'corrupted_workspace',
          message:
            'Stored workspace data is missing required identity or room fields. Your existing data has been preserved.',
          dataPreserved: true,
        });
        setIdentity(null);
        setReady(true);
        return;
      }

      if (result.status === 'recovery_required') {
        setStorageRecovery({
          reason: result.reason,
          message: result.message,
          dataPreserved: result.dataPreserved,
        });
        setIdentity(null);
        setReady(true);
        return;
      }
    } catch (err) {
      if (isCancelled?.()) return;
      setStorageRecovery({
        reason: 'corrupted_workspace',
        message:
          err instanceof Error
            ? `Unable to load protected local workspace: ${err.message}`
            : 'Unable to load protected local workspace. Existing data has been preserved.',
        dataPreserved: true,
      });
      setIdentity(null);
      setReady(true);
      return;
    }

    // First launch (truly empty storage): wait for the user to choose a display name.
    if (!isCancelled?.()) {
      setStorageRecovery(null);
      setIdentity(null);
      setRooms({});
      setActiveRoomId(null);
      setDiagnostics(INITIAL_DIAGNOSTICS);
      setScreen('first-run');
      setReady(true);
    }
  }, []);

  // Load persisted workspace (Rust SQLite + Windows DPAPI in Tauri, or AES-GCM sealed storage in browser)
  useEffect(() => {
    let cancelled = false;
    void runWorkspaceBoot(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [runWorkspaceBoot]);

  // Persist workspace to Rust SQLite + DPAPI (Tauri) or sealed browser storage (never duplicate plaintext in localStorage)
  useEffect(() => {
    if (!ready || !identity || storageRecovery) return;
    try {
      const payload: PersistedWorkspace = {
        theme,
        identity,
        rooms,
        activeRoomId,
        diagnostics,
      };
      const serialized = JSON.stringify(payload);
      persistQueueRef.current = persistQueueRef.current
        .then(async () => {
          const res = await saveProtectedWorkspace(serialized, {
            isTauri: isTauriRuntime(),
            storageKey: STORAGE_KEY,
            storage: localStorage,
            loadNative: loadNativeWorkspaceResult,
            saveNative: saveNativeWorkspaceResult,
          });
          if (!res.ok && res.error) {
            setComposerNotice(res.error);
          }
        })
        .catch(() => {
          // keep queue alive across transient errors
        });
    } catch (err) {
      setComposerNotice(
        `Unable to prepare workspace for saving: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, [ready, storageRecovery, theme, identity, rooms, activeRoomId, diagnostics]);

  const pulseSync = useCallback((roomId: RoomId) => {
    setSyncingRooms((prev) => ({ ...prev, [roomId]: true }));
    window.setTimeout(() => {
      setSyncingRooms((prev) => ({ ...prev, [roomId]: false }));
    }, 900);
  }, []);

  // Real multi-tab LAN mesh over BroadcastChannel
  useEffect(() => {
    if (!ready) return;

    const guard = new NetworkPacketGuard();
    const mesh = new BrowserLanMesh((pkt: LanWirePacket) => {
      const { identity: me, rooms: currentRooms, activeRoomId: currentActive, screen: currentScreen } =
        stateRef.current;
      if (!me) return;
      if ('senderId' in pkt && pkt.senderId === me.authorId) return;

      if (pkt.type === 'data') {
        const room = currentRooms[pkt.roomId];
        if (!room) return;
        const relaySender = room.members[pkt.senderId];
        if (!relaySender) {
          setDiagnostics((d) => recordDrop(d, 'unknown_author'));
          return;
        }
        if (relaySender.status !== 'active') {
          setDiagnostics((d) => recordDrop(d, 'removed_author'));
          return;
        }
        const member = room.members[pkt.message.authorId];
        if (!member) {
          setDiagnostics((d) => recordDrop(d, 'unknown_author'));
          return;
        }
        if (
          member.status === 'removed' &&
          (member.removedEpoch === undefined || pkt.message.epoch >= member.removedEpoch)
        ) {
          setDiagnostics((d) => recordDrop(d, 'removed_author'));
          return;
        }
        if (!Number.isSafeInteger(pkt.message.epoch) || pkt.message.epoch <= 0 || pkt.message.epoch < room.currentEpoch) {
          setDiagnostics((d) => recordDrop(d, 'stale_epoch'));
          return;
        }
        if (pkt.message.epoch > room.currentEpoch && !room.keys[pkt.message.epoch]) {
          // Active peer is at a newer epoch; request catch-up rotations from the sender and owner.
          mesh.send(
            createSyncRequest({
              senderId: me.authorId,
              targetId: pkt.senderId,
              roomId: room.roomId,
              currentEpoch: room.currentEpoch,
            }),
          );
          if (room.ownerId !== pkt.senderId && room.ownerId !== me.authorId) {
            mesh.send(
              createSyncRequest({
                senderId: me.authorId,
                targetId: room.ownerId,
                roomId: room.roomId,
                currentEpoch: room.currentEpoch,
              }),
            );
          }
          return;
        }
        const existingLog = room.logs[pkt.message.authorId];
        if (existingLog && logContains(existingLog, pkt.message.sequence)) {
          setDiagnostics((d) => recordDrop(d, 'duplicate'));
          return;
        }
        const epochKey = room.keys[pkt.message.epoch];
        if (!epochKey) return;
        const aad = `${pkt.message.roomId}:${pkt.message.epoch}:${pkt.message.authorId}:${pkt.message.sequence}`;

        void (async () => {
          const sigValid = member?.publicKeyJwk
            ? await verifyMessage(member.publicKeyJwk, pkt.message, pkt.message.signatureHex)
            : false;
          if (!sigValid) {
            setDiagnostics((d) => recordDrop(d, 'invalid_signature'));
            return;
          }

          let decryptedBody: string;
          try {
            decryptedBody = await decryptRoomPayload(epochKey.keyBase64, aad, pkt.message.ciphertextHex);
          } catch {
            setDiagnostics((d) => recordDrop(d, 'invalid_signature'));
            return;
          }

          const isViewing = currentScreen === 'room' && currentActive === pkt.roomId;
          const messageForIngest = wireMessageToMessage(pkt.message, decryptedBody);
          setRooms((prev) => {
            const target = prev[pkt.roomId];
            if (!target) return prev;
            const res = ingestMessage(
              target,
              stateRef.current.diagnostics,
              messageForIngest,
              true,
              isViewing,
            );
            if (!res.accepted) {
              if (res.dropReason) {
                const reason = res.dropReason;
                queueMicrotask(() => setDiagnostics((d) => recordDrop(d, reason)));
              }
              return prev;
            }
            if (isTauriRuntime()) {
              void indexNativeMessageFts(
                messageForIngest.id,
                messageForIngest.roomId,
                messageForIngest.authorName,
                messageForIngest.body,
              );
            }
            return { ...prev, [pkt.roomId]: res.room };
          });
          pulseSync(pkt.roomId);
        })();
        return;
      }

      if (pkt.type === 'have') {
        const room = currentRooms[pkt.summary.roomId];
        if (!room) return;
        const sender = room.members[pkt.senderId];
        if (!sender || sender.status !== 'active') return;
        if (pkt.summary.currentEpoch !== undefined) {
          if (pkt.summary.currentEpoch > room.currentEpoch) {
            mesh.send(
              createSyncRequest({
                senderId: me.authorId,
                targetId: pkt.senderId,
                roomId: room.roomId,
                currentEpoch: room.currentEpoch,
              }),
            );
            return;
          }
          if (pkt.summary.currentEpoch < room.currentEpoch) {
            for (const catchUp of getCatchUpPacketsForPeer(
              room,
              pkt.senderId,
              pkt.summary.currentEpoch,
            )) {
              mesh.send(catchUp);
            }
          }
        }
        const wants = computeWants(room.logs, pkt.summary, 32);
        if (wants.length > 0) {
          mesh.send({
            type: 'want',
            senderId: me.authorId,
            targetId: pkt.senderId,
            roomId: room.roomId,
            wants,
          });
        }
        return;
      }

      if (pkt.type === 'want' && pkt.targetId === me.authorId) {
        const room = currentRooms[pkt.roomId];
        if (!room) return;
        const messages = filterMessagesForSync(room, pkt.senderId, pkt.wants, 64);
        void (async () => {
          for (const msg of messages) {
            // Wire format: use dedicated LanWireMessage type (no plaintext body)
            const wirePacket = buildDataPacket(me.authorId, room.roomId, msg);
            const sendRes = await mesh.send(wirePacket);
            if (!sendRes.ok) {
              setDiagnostics((d) =>
                recordDrop(
                  d,
                  sendRes.reason === 'oversized' ? 'oversized_body' : 'invalid_sequence',
                ),
              );
              setComposerNotice(`Sync retransmission failed: ${sendRes.error}`);
              break;
            }
            if (
              msg.authorId === me.authorId &&
              (msg.deliveryStatus === 'pending' || msg.deliveryStatus === 'failed')
            ) {
              setRooms((prev) => {
                const target = prev[pkt.roomId];
                if (!target) return prev;
                return {
                  ...prev,
                  [pkt.roomId]: applySendOutcomeToRoom(
                    target,
                    msg.id,
                    sendRes,
                    me.authorId,
                    stateRef.current.allPeersOffline,
                  ),
                };
              });
            }
          }
        })();
        return;
      }

      if (pkt.type === 'join_request') {
        void (async () => {
          const host = stateRef.current.identity;
          if (!host) return;
          // Bind the claimed author id to the presented public key.
          let requesterId: string;
          try {
            requesterId = await deriveAuthorId(pkt.publicKeyJwk);
          } catch {
            return;
          }
          if (requesterId !== pkt.senderId) return;

          // Reject exact replays of a recently handled request id.
          const now = Date.now();
          const seenKey = `${pkt.senderId}:${pkt.requestId}`;
          const seen = seenJoinRequestsRef.current;
          for (const [key, ts] of seen) {
            if (now - ts > 5 * 60_000) seen.delete(key);
          }
          if (seen.has(seenKey)) return;
          while (seen.size >= 2000) {
            const oldestKey = seen.keys().next().value;
            if (!oldestKey) break;
            seen.delete(oldestKey);
          }
          seen.set(seenKey, now);

          const match = await matchJoinRequest({
            rooms: stateRef.current.rooms,
            hostId: host.authorId,
            senderId: pkt.senderId,
            displayName: pkt.displayName,
            requestId: pkt.requestId,
            timestampMs: pkt.timestampMs,
            proofHex: pkt.proofHex,
            nowMs: now,
          });
          // A broadcast request that matches no room is ignored so unrelated
          // hosts cannot race a valid accept with a spoofed reject.
          if (match.status === 'no-match') return;
          if (match.status !== 'ok') {
            const reason =
              match.status === 'removed'
                ? 'You were removed from this room.'
                : match.status === 'full'
                  ? 'This room is full.'
                  : 'Invite mode is closed for this room.';
            const reject = await buildJoinRejectPacket({
              room: match.room,
              senderId: host.authorId,
              targetId: pkt.senderId,
              requestId: pkt.requestId,
              reason,
              attemptsRemaining: 0,
            });
            mesh.send(reject);
            return;
          }

          try {
            const accept = await buildJoinAcceptPacket({
              room: match.room,
              senderIdentity: host,
              request: pkt,
            });
            mesh.send(accept);

            const joiner = accept.roomMeta.members[pkt.senderId];
            const announcement = await buildMemberJoinedPacket({
              room: match.room,
              senderIdentity: host,
              member: joiner,
            });
            setRooms((prev) => {
              const target = prev[match.room.roomId];
              if (!target) return prev;
              if (target.members[pkt.senderId]?.status === 'active') return prev;
              if (target.members[pkt.senderId]?.status === 'removed') return prev;
              return {
                ...prev,
                [match.room.roomId]: {
                  ...target,
                  members: { ...target.members, [joiner.id]: joiner },
                  logs: {
                    ...target.logs,
                    [joiner.id]: target.logs[joiner.id] ?? createEmptyLogState(),
                  },
                  memberAnnouncements: {
                    ...(target.memberAnnouncements ?? {}),
                    [joiner.id]: announcement,
                  },
                },
              };
            });

            mesh.send(announcement);
            mesh.send({
              type: 'have',
              senderId: host.authorId,
              summary: buildHaveSummary(match.room),
            });
          } catch {
            // Ignore malformed or unsupported join attempts.
          }
        })();
        return;
      }

      if (pkt.type === 'join_accept' && pkt.targetId === me.authorId) {
        const pending = pendingJoinMetaRef.current.get(pkt.requestId);
        // Only accept an accept for a request this tab actually made. This
        // rejects unsolicited packets and replayed accepts.
        if (!pending) return;
        void (async () => {
          try {
            const joinedRoom = await verifyAndUnwrapJoinAccept({
              identity: me,
              packet: pkt,
              localJoinCode: pending.canonicalCode,
              expectedRequestId: pkt.requestId,
            });
            pendingJoinMetaRef.current.delete(pkt.requestId);
            setRooms((prev) => {
              const existing = prev[joinedRoom.roomId];
              if (!existing) return { ...prev, [joinedRoom.roomId]: joinedRoom };
              // Never downgrade an already-installed newer epoch.
              if (joinedRoom.currentEpoch < existing.currentEpoch) return prev;
              return {
                ...prev,
                [joinedRoom.roomId]: {
                  ...existing,
                  name: joinedRoom.name,
                  ownerId: joinedRoom.ownerId,
                  currentEpoch: joinedRoom.currentEpoch,
                  joinCode: joinedRoom.joinCode,
                  keys: { ...existing.keys, ...joinedRoom.keys },
                  members: { ...existing.members, ...joinedRoom.members },
                },
              };
            });
            setActiveRoomId(joinedRoom.roomId);
            setScreen('room');
            pulseSync(joinedRoom.roomId);
            const resolver = pendingJoinResolversRef.current.get(pkt.requestId);
            pendingJoinResolversRef.current.delete(pkt.requestId);
            failedJoinAttemptsRef.current = 0;
            resolver?.({ ok: true, roomId: joinedRoom.roomId });

            // Ask the host for its have summary once the room state is installed.
            window.setTimeout(() => {
              meshRef.current?.send(
                createSyncRequest({
                  senderId: me.authorId,
                  targetId: pkt.senderId,
                  roomId: joinedRoom.roomId,
                  currentEpoch: joinedRoom.currentEpoch,
                }),
              );
            }, 50);
          } catch {
            // Leave the pending request open; another host may still accept.
          }
        })();
        return;
      }

      if (pkt.type === 'join_reject' && pkt.targetId === me.authorId) {
        const pending = pendingJoinMetaRef.current.get(pkt.requestId);
        if (!pending) return;
        void (async () => {
          // Only a host that knows the join code can produce a valid rejection.
          const valid = await verifyJoinRejectPacket({
            packet: pkt,
            localJoinCode: pending.canonicalCode,
          });
          if (!valid) return;
          const resolver = pendingJoinResolversRef.current.get(pkt.requestId);
          if (!resolver) return;
          pendingJoinResolversRef.current.delete(pkt.requestId);
          pendingJoinMetaRef.current.delete(pkt.requestId);
          failedJoinAttemptsRef.current += 1;
          const remaining = Math.max(0, 5 - failedJoinAttemptsRef.current);
          resolver({
            ok: false,
            kind: 'wrong-code',
            message:
              remaining === 0
                ? 'Rate limited: 5 failed join attempts reached. Wait before retrying or confirm the code with your teammate.'
                : `${pkt.reason} (${remaining} tries remaining).`,
          });
        })();
        return;
      }

      if (pkt.type === 'member_joined') {
        const room = currentRooms[pkt.roomId];
        if (!room || room.ownerId !== pkt.senderId) return;
        if (room.members[pkt.member.id]) return;
        void (async () => {
          try {
            const member = await verifyMemberJoined({ room, packet: pkt });
            setRooms((prev) => {
              const target = prev[pkt.roomId];
              if (!target) return prev;
              if (target.members[member.id]) return prev;
              return {
                ...prev,
                [pkt.roomId]: {
                  ...target,
                  members: {
                    ...target.members,
                    [member.id]: { ...member, presence: 'connected' },
                  },
                  memberAnnouncements: {
                    ...(target.memberAnnouncements ?? {}),
                    [member.id]: pkt,
                  },
                },
              };
            });
          } catch {
            // Ignore unauthenticated member announcements.
          }
        })();
        return;
      }

      if (pkt.type === 'key_rotate') {
        const room = currentRooms[pkt.roomId];
        if (!room) return;
        if (pkt.senderId !== room.ownerId) {
          setDiagnostics((d) => recordDrop(d, 'invalid_signature'));
          return;
        }
        if (pkt.newEpoch <= room.currentEpoch) {
          if (room.rotationHistory?.[pkt.newEpoch]?.signatureHex === pkt.signatureHex) {
            // Duplicate retry of an already-applied rotation: re-acknowledge idempotently if active.
            if (
              pkt.removedMemberId !== me.authorId &&
              room.members[me.authorId]?.status === 'active'
            ) {
              void buildKeyRotateAckPacket({
                roomId: room.roomId,
                targetId: room.ownerId,
                epoch: pkt.newEpoch,
                senderIdentity: me,
              }).then((ack) => mesh.send(ack));
            }
            return;
          }
          setDiagnostics((d) => recordDrop(d, 'stale_epoch'));
          return;
        }
        if (pkt.newEpoch > room.currentEpoch + 1) {
          // Missed one or more earlier rotations while offline; ask for ordered catch-up.
          mesh.send(
            createSyncRequest({
              senderId: me.authorId,
              targetId: room.ownerId,
              roomId: room.roomId,
              currentEpoch: room.currentEpoch,
            }),
          );
          return;
        }
        if (pkt.removedMemberId === me.authorId) {
          void (async () => {
            try {
              const notice = await verifySelfRemovalNotice({ room, packet: pkt, identity: me });
              setRooms((prev) => {
                const target = prev[pkt.roomId];
                if (!target) return prev;
                return { ...prev, [pkt.roomId]: applySelfRemovalNotice(target, notice) };
              });
            } catch {
              setDiagnostics((d) => recordDrop(d, 'invalid_signature'));
            }
          })();
          return;
        }
        void (async () => {
          try {
            const rotation = await verifyKeyRotation({ room, packet: pkt, identity: me });
            setRooms((prev) => {
              const target = prev[pkt.roomId];
              if (!target) return prev;
              if (target.currentEpoch !== rotation.fromEpoch) return prev;
              return {
                ...prev,
                [pkt.roomId]: applyKeyRotation(target, rotation, Date.now(), { packet: pkt }),
              };
            });
            const ack = await buildKeyRotateAckPacket({
              roomId: room.roomId,
              targetId: room.ownerId,
              epoch: rotation.newEpoch,
              senderIdentity: me,
            });
            mesh.send(ack);
            mesh.send(
              createSyncRequest({
                senderId: me.authorId,
                targetId: room.ownerId,
                roomId: room.roomId,
                currentEpoch: rotation.newEpoch,
              }),
            );
            pulseSync(pkt.roomId);
          } catch {
            setDiagnostics((d) => recordDrop(d, 'invalid_signature'));
          }
        })();
        return;
      }

      if (pkt.type === 'key_rotate_ack' && pkt.targetId === me.authorId) {
        const room = currentRooms[pkt.roomId];
        if (!room || room.ownerId !== me.authorId) return;
        void (async () => {
          const valid = await verifyKeyRotateAckPacket({ room, packet: pkt });
          if (!valid) return;
          setRooms((prev) => {
            const target = prev[pkt.roomId];
            if (!target) return prev;
            return { ...prev, [pkt.roomId]: markRotationAcked(target, pkt.senderId, pkt.epoch) };
          });
        })();
        return;
      }

      if (pkt.type === 'sync_request' && pkt.targetId === me.authorId) {
        const room = currentRooms[pkt.roomId];
        if (!room) return;
        const sender = room.members[pkt.senderId];
        if (!sender || sender.status !== 'active') return;
        if (pkt.currentEpoch !== undefined && pkt.currentEpoch < room.currentEpoch) {
          for (const catchUp of getCatchUpPacketsForPeer(room, pkt.senderId, pkt.currentEpoch)) {
            mesh.send(catchUp);
          }
        }
        mesh.send({
          type: 'have',
          senderId: me.authorId,
          summary: buildHaveSummary(room),
        });
        return;
      }
    }, {
      guard,
      onRejected: (reason) => {
        if (reason === 'oversized') {
          setDiagnostics((d) => recordDrop(d, 'oversized_body'));
        } else if (reason === 'replay') {
          setDiagnostics((d) => recordDrop(d, 'duplicate'));
        } else {
          setDiagnostics((d) => recordDrop(d, 'invalid_sequence'));
        }
      },
    });

    meshRef.current = mesh;
    return () => {
      mesh.close();
      meshRef.current = null;
    };
  }, [ready, pulseSync]);

  // Bounded retries for unacknowledged key rotations and recovery when coming back online.
  useEffect(() => {
    if (!ready || !identity) return;
    const wasOffline = prevAllPeersOfflineRef.current;
    prevAllPeersOfflineRef.current = allPeersOffline;

    if (allPeersOffline) return;

    const mesh = meshRef.current;
    if (wasOffline && mesh) {
      rotationRetryCountRef.current.clear();
      for (const room of Object.values(stateRef.current.rooms)) {
        const selfMember = room.members[identity.authorId];
        if (!selfMember || selfMember.status !== 'active') continue;
        if (room.ownerId === identity.authorId) {
          for (const rot of getPendingRotationPacketsForRetry(room)) {
            mesh.send(rot);
          }
        } else {
          mesh.send(
            createSyncRequest({
              senderId: identity.authorId,
              targetId: room.ownerId,
              roomId: room.roomId,
              currentEpoch: room.currentEpoch,
            }),
          );
        }
        mesh.send({
          type: 'have',
          senderId: identity.authorId,
          summary: buildHaveSummary(room),
        });
      }
    }

    const timer = window.setInterval(() => {
      const currentMesh = meshRef.current;
      const me = stateRef.current.identity;
      if (!currentMesh || !me || stateRef.current.allPeersOffline) return;
      for (const room of Object.values(stateRef.current.rooms)) {
        if (room.ownerId !== me.authorId) continue;
        for (const rot of getPendingRotationPacketsForRetry(room)) {
          const retryKey = `${room.roomId}:${rot.newEpoch}`;
          const count = rotationRetryCountRef.current.get(retryKey) ?? 0;
          if (count >= 12) continue;
          rotationRetryCountRef.current.set(retryKey, count + 1);
          currentMesh.send(rot);
        }
      }
    }, 5000);

    return () => window.clearInterval(timer);
  }, [ready, identity, allPeersOffline]);

  // Global keyboard shortcuts (Ctrl+K, Ctrl+/, Ctrl+F, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.key === '/') {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        if (screen === 'room' && activeRoomId) {
          e.preventDefault();
          setSearchOpen(true);
          setTimeout(() => searchInputRef.current?.focus(), 10);
        }
      } else if (e.key === 'Escape') {
        if (searchOpen) {
          setSearchOpen(false);
          setSearchQuery('');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [screen, activeRoomId, searchOpen]);

  // Store pinned rooms locally.
  const [pinnedRoomIds, setPinnedRoomIds] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('devchat-pinned-rooms-v1') || '[]');
    } catch {
      return [];
    }
  });

  useEffect(() => {
    localStorage.setItem(
      'devchat-pinned-rooms-v1',
      JSON.stringify(pinnedRoomIds)
    );
  }, [pinnedRoomIds]);

  const roomList = useMemo(
    () => Object.values(rooms).sort((a, b) => a.joinedAtMs - b.joinedAtMs),
    [rooms],
  );

  // WhatsApp-style ordering: pinned rooms first.
  const sortedRoomList = useMemo(() => {
    const pinned = new Set(pinnedRoomIds);

    return [...roomList].sort((a, b) => {
      const aPinned = pinned.has(a.roomId);
      const bPinned = pinned.has(b.roomId);

      if (aPinned !== bPinned) {
        return aPinned ? -1 : 1;
      }

      return a.joinedAtMs - b.joinedAtMs;
    });
  }, [roomList, pinnedRoomIds]);

  const pinnedRoomCount = sortedRoomList.filter(
    (room) => pinnedRoomIds.includes(room.roomId)
  ).length;

  const activeRoom = activeRoomId ? rooms[activeRoomId] ?? null : null;
  const orderedMessages = useMemo(
    () => (activeRoom ? getOrderedMessages(activeRoom) : []),
    [activeRoom],
  );
  const activePinnedMessages = activeRoom
    ? orderedMessages.filter((message) =>
        (pinnedMessageIds[activeRoom.roomId] || []).includes(message.id)
      )
    : [];

  const currentPinnedMessage =
    activePinnedMessages.length > 0
      ? activePinnedMessages[
          pinnedMessageIndex % activePinnedMessages.length
        ]
      : null;

  const filteredMessages = useMemo(() => {
    if (!searchOpen || !searchQuery.trim()) return orderedMessages;
    const q = searchQuery.trim().toLowerCase();
    return orderedMessages.filter(
      (m) =>
        m.body.toLowerCase().includes(q) ||
        m.authorName.toLowerCase().includes(q) ||
        (m.kind.type === 'file_offer' && m.kind.name.toLowerCase().includes(q)),
    );
  }, [orderedMessages, searchOpen, searchQuery]);

  // Scroll to bottom when active room messages grow
  useEffect(() => {
    if (screen === 'room' && !searchOpen) {
      logEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [orderedMessages.length, activeRoomId, screen, searchOpen]);

  function getRoomSyncState(room: RoomData): SyncDotState {
    if (!identity) return 'offline';
    if (syncingRooms[room.roomId]) return 'syncing';
    if (allPeersOffline) return 'offline';
    const connected = getConnectedPeerCount(room, identity.authorId);
    const activeTotal = getActiveMemberCount(room);
    if (activeTotal <= 1) return 'connected';
    return connected > 0 ? 'connected' : 'offline';
  }

  function selectRoom(roomId: RoomId) {
    setActiveRoomId(roomId);
    setScreen('room');
    setSearchOpen(false);
    setSearchQuery('');
    setRooms((prev) => {
      const target = prev[roomId];
      if (!target || target.unreadCount === 0) return prev;
      return {
        ...prev,
        [roomId]: { ...target, unreadCount: 0, lastReadHlc: target.clock },
      };
    });
  }

  function togglePinnedMessage(messageId: string) {
    if (!activeRoom) return;

    setPinnedMessageIds((current) => {
      const existing = current[activeRoom.roomId] || [];
      const updated = existing.includes(messageId)
        ? existing.filter((id) => id !== messageId)
        : [...existing, messageId];

      return {
        ...current,
        [activeRoom.roomId]: updated,
      };
    });

    setPinnedMessageIndex(0);
  }

  function jumpToPinnedMessage(messageId: string) {
    document
      .getElementById(`message-${messageId}`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function exportActiveRoom(format: 'json' | 'txt') {
    if (!activeRoom) return;
    const messages = getOrderedMessages(activeRoom);
    const payload = format === 'json'
      ? JSON.stringify({
          app: 'DevChat',
          room: { id: activeRoom.roomId, name: activeRoom.name },
          exportedAt: new Date().toISOString(),
          messages: messages.map((m) => ({
            id: m.id, author: m.authorName, authorId: m.authorId,
            time: new Date(m.hlc.physicalMs).toISOString(),
            kind: m.kind.type, body: m.body,
          })),
        }, null, 2)
      : messages.map((m) =>
          `[${new Date(m.hlc.physicalMs).toLocaleString()}] ${m.authorName}: ${m.body || (m.kind.type === 'file_offer' ? `[File: ${m.kind.name}]` : `[${m.kind.type}]`)}`
        ).join('\n');
    const blob = new Blob([payload], { type: format === 'json' ? 'application/json' : 'text/plain' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `devchat-${sanitizeWindowsFilename(activeRoom.name)}-${Date.now()}.${format}`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function handleCreateRoom(
    name: string,
    githubRepoUrl: string,
  ): Promise<{ roomId: string; joinCode: string }> {
    if (!identity) throw new Error('Identity not initialized');
    const roomId = randomRoomId();
    const joinCode = generateJoinCode();
    const roomKey = generateRoomKeyBase64();
    const now = Date.now();

    const ownerMember: Member = {
      id: identity.authorId,
      displayName: identity.displayName,
      role: 'owner',
      status: 'active',
      joinedEpoch: 1,
      presence: 'connected',
      lanIp: identity.listenAddr,
      publicKeyJwk: identity.publicKeyJwk,
    };

    const newRoom: RoomData = {
      roomId,
      name,
      ...(githubRepoUrl ? { githubRepoUrl } : {}),
      ownerId: identity.authorId,
      currentEpoch: 1,
      joinCode,
      inviteActive: true,
      inviteExpiresAtMs: now + 5 * 60_000,
      muted: false,
      createdAtMs: now,
      joinedAtMs: now,
      lastReadHlc: createClock(now),
      unreadCount: 0,
      keys: {
        1: { epoch: 1, keyBase64: roomKey, createdAtMs: now },
      },
      members: { [ownerMember.id]: ownerMember },
      logs: {},
      messages: {},
      clock: createClock(now),
      localNextSeq: 1,
    };

    setRooms((prev) => ({ ...prev, [roomId]: newRoom }));
    return { roomId, joinCode };
  }

  async function handleJoinRoom(
    canonicalCode: string,
    manualAddr: string | null,
  ): Promise<
    | { ok: true; roomId: string }
    | { ok: false; kind: 'wrong-code' | 'not-found'; message: string; attemptsRemaining?: number }
  > {
    if (!identity) {
      return { ok: false, kind: 'not-found', message: 'Local identity is not initialized.' };
    }

    // 1. Check live multi-tab peers first via BroadcastChannel
    if (meshRef.current) {
      const requestId = randomRoomId();
      let request: JoinRequestPacket;
      try {
        request = await createJoinRequest({
          identity,
          canonicalCode,
          requestId,
          timestampMs: Date.now(),
        });
      } catch (err) {
        return {
          ok: false,
          kind: 'wrong-code',
          message: err instanceof Error ? err.message : 'Invalid join code.',
        };
      }

      pendingJoinMetaRef.current.set(requestId, { canonicalCode });

      const tabResult = await new Promise<
        { ok: true; roomId: string } | { ok: false; kind: 'wrong-code'; message: string } | null
      >((resolve) => {
        const timeout = window.setTimeout(() => {
          pendingJoinResolversRef.current.delete(requestId);
          pendingJoinMetaRef.current.delete(requestId);
          resolve(null);
        }, 1500);

        pendingJoinResolversRef.current.set(requestId, (res) => {
          window.clearTimeout(timeout);
          resolve(res);
        });

        // Only a proof of the join code is sent; the code itself never leaves
        // this device in a LAN packet.
        meshRef.current?.send(request);
      });

      if (tabResult) return tabResult;
    }

    // 2. Check discoverable simulated LAN rooms
    const match = DISCOVERABLE_LAN_ROOMS.find(
      (r) => r.joinCode.replace(/-/g, '').toUpperCase() === canonicalCode.toUpperCase(),
    );

    if (match) {
      if (rooms[match.roomId]) {
        selectRoom(match.roomId);
        return { ok: true, roomId: match.roomId };
      }

      const hostKey = await generateIdentityKeypair(match.hostName, match.hostAddr);
      const roomKey = generateRoomKeyBase64();
      const now = Date.now();

      const hostMember: Member = {
        id: hostKey.authorId,
        displayName: match.hostName,
        role: 'owner',
        status: 'active',
        joinedEpoch: 1,
        presence: allPeersOffline ? 'offline' : 'connected',
        lanIp: manualAddr ?? match.hostAddr,
        publicKeyJwk: hostKey.publicKeyJwk,
      };
      const selfMember: Member = {
        id: identity.authorId,
        displayName: identity.displayName,
        role: 'member',
        status: 'active',
        joinedEpoch: 1,
        presence: 'connected',
        lanIp: identity.listenAddr,
        publicKeyJwk: identity.publicKeyJwk,
      };

      const joinedRoom: RoomData = {
        roomId: match.roomId,
        name: match.name,
        ownerId: hostMember.id,
        currentEpoch: 1,
        joinCode: match.joinCode,
        inviteActive: false,
        inviteExpiresAtMs: null,
        muted: false,
        createdAtMs: now - 15 * 60_000,
        joinedAtMs: now,
        lastReadHlc: createClock(now),
        unreadCount: 0,
        keys: { 1: { epoch: 1, keyBase64: roomKey, createdAtMs: now } },
        members: { [hostMember.id]: hostMember, [selfMember.id]: selfMember },
        logs: {},
        messages: {},
        clock: createClock(now - 5 * 60_000),
        localNextSeq: 1,
      };

      let seq = 1;
      for (const pm of match.previewMessages) {
        const hlc = tickLocal(joinedRoom.clock, now - (3 - seq) * 60_000);
        joinedRoom.clock = hlc;
        const aad = `${joinedRoom.roomId}:1:${hostMember.id}:${seq}`;
        const ct = await encryptRoomPayload(roomKey, aad, pm.body);
        const msg: Message = {
          id: `${hostMember.id}:${seq}`,
          roomId: joinedRoom.roomId,
          epoch: 1,
          authorId: hostMember.id,
          authorName: pm.authorName,
          sequence: seq,
          hlc,
          kind: pm.kind,
          body: pm.body,
          ciphertextHex: ct,
          signatureHex: '',
          verified: true,
          deliveredTo: 2,
        };
        msg.signatureHex = await signMessage(hostKey.privateKeyJwk, msg);
        joinedRoom.messages[msg.id] = msg;
        const prevLog = joinedRoom.logs[hostMember.id] ?? createEmptyLogState();
        joinedRoom.logs[hostMember.id] = recordSequence(prevLog, seq).next;
        seq += 1;
      }

      // System join notice
      const joinHlc = tickLocal(joinedRoom.clock, now);
      joinedRoom.clock = joinHlc;
      const joinSeq = seq;
      const joinBody = `${identity.displayName} joined via PAKE handshake (${manualAddr ? `manual ${manualAddr}` : 'mDNS LAN'}).`;
      const aad = `${joinedRoom.roomId}:1:${hostMember.id}:${joinSeq}`;
      const ct = await encryptRoomPayload(roomKey, aad, joinBody);
      const joinMsg: Message = {
        id: `${hostMember.id}:${joinSeq}`,
        roomId: joinedRoom.roomId,
        epoch: 1,
        authorId: hostMember.id,
        authorName: 'system',
        sequence: joinSeq,
        hlc: joinHlc,
        kind: { type: 'system_join', memberName: identity.displayName },
        body: joinBody,
        ciphertextHex: ct,
        signatureHex: '',
        verified: true,
        deliveredTo: 2,
      };
      joinMsg.signatureHex = await signMessage(hostKey.privateKeyJwk, joinMsg);
      joinedRoom.messages[joinMsg.id] = joinMsg;
      joinedRoom.logs[hostMember.id] = recordSequence(
        joinedRoom.logs[hostMember.id] ?? createEmptyLogState(),
        joinSeq,
      ).next;

      failedJoinAttemptsRef.current = 0;
      setRooms((prev) => ({ ...prev, [joinedRoom.roomId]: joinedRoom }));
      setActiveRoomId(joinedRoom.roomId);
      setScreen('room');
      pulseSync(joinedRoom.roomId);
      return { ok: true, roomId: joinedRoom.roomId };
    }

    failedJoinAttemptsRef.current += 1;
    const remaining = Math.max(0, 5 - failedJoinAttemptsRef.current);
    if (remaining === 0) {
      return {
        ok: false,
        kind: 'wrong-code',
        attemptsRemaining: 0,
        message: 'Rate limited: 5 failed PAKE attempts reached. Wait before retrying or confirm the code with your teammate.',
      };
    }

    if (manualAddr) {
      return {
        ok: false,
        kind: 'wrong-code',
        attemptsRemaining: remaining,
        message: `Wrong join code for ${manualAddr} (${remaining} tries remaining before rate limit).`,
      };
    }

    return {
      ok: false,
      kind: 'not-found',
      attemptsRemaining: remaining,
      message: `No LAN peer matched that code (${remaining} tries remaining). Ensure Invite Mode is open on the host machine or try one of the nearby invites listed below.`,
    };
  }

  async function appendLocalMessage(
    roomId: RoomId,
    kind: MessageKind,
    body: string,
  ): Promise<{ acceptedLocal: boolean; transmitted: boolean }> {
    if (!identity) return { acceptedLocal: false, transmitted: false };
    if (removingRoomsRef.current.has(roomId)) {
      setComposerNotice('Key rotation is in progress; please try again.');
      return { acceptedLocal: false, transmitted: false };
    }
    const room = stateRef.current.rooms[roomId];
    if (!room) return { acceptedLocal: false, transmitted: false };
    const selfMember = room.members[identity.authorId];
    if (!selfMember || selfMember.status !== 'active') {
      setComposerNotice('You were removed from this room and cannot send messages.');
      return { acceptedLocal: false, transmitted: false };
    }
    const epochKey = room.keys[room.currentEpoch];
    if (!epochKey) {
      setComposerNotice('Missing encryption key for the current epoch.');
      return { acceptedLocal: false, transmitted: false };
    }

    const byteLen = new TextEncoder().encode(body).length;
    if (byteLen > MAX_TEXT_MESSAGE_BYTES) {
      setDiagnostics((d) => recordDrop(d, 'oversized_body'));
      setComposerNotice(
        `Message (${byteLen.toLocaleString()} bytes) exceeds the ${MAX_TEXT_MESSAGE_BYTES.toLocaleString()}-byte (28 KB) plaintext limit and was blocked.`,
      );
      return { acceptedLocal: false, transmitted: false };
    }

    const seq = room.localNextSeq;
    const hlc = tickLocal(room.clock, Date.now());
    const aad = `${room.roomId}:${room.currentEpoch}:${identity.authorId}:${seq}`;
    const roomKey = epochKey.keyBase64;
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, body);

    const msg: Message = {
      id: `${identity.authorId}:${seq}`,
      roomId: room.roomId,
      epoch: room.currentEpoch,
      authorId: identity.authorId,
      authorName: identity.displayName,
      sequence: seq,
      hlc,
      kind,
      body,
      ciphertextHex,
      signatureHex: '',
      verified: true,
      deliveredTo: 0,
      deliveryStatus: 'pending',
    };
    msg.signatureHex = await signMessage(identity.privateKeyJwk, msg);

    const prep = prepareDataPacketForSend(identity.authorId, roomId, msg);
    if (!prep.ok) {
      setDiagnostics((d) => recordDrop(d, 'oversized_body'));
      setComposerNotice(prep.error);
      return { acceptedLocal: false, transmitted: false };
    }

    setRooms((prev) => {
      const target = prev[roomId];
      if (!target) return prev;
      const prevLog = target.logs[identity.authorId] ?? createEmptyLogState();
      const { next: nextLog } = recordSequence(prevLog, seq);
      return {
        ...prev,
        [roomId]: {
          ...target,
          clock: hlc,
          localNextSeq: Math.max(target.localNextSeq, seq + 1),
          logs: { ...target.logs, [identity.authorId]: nextLog },
          messages: { ...target.messages, [msg.id]: msg },
        },
      };
    });
    setComposerNotice(null);

    if (isTauriRuntime()) {
      void indexNativeMessageFts(msg.id, msg.roomId, msg.authorName, msg.body);
    }

    if (allPeersOffline || !meshRef.current) {
      return { acceptedLocal: true, transmitted: false };
    }

    // Broadcast to live browser tabs or native LAN UDP peers and record explicit outcome
    const sendRes = await meshRef.current.send(prep.packet);
    setRooms((prev) => {
      const target = prev[roomId];
      if (!target) return prev;
      return {
        ...prev,
        [roomId]: applySendOutcomeToRoom(
          target,
          msg.id,
          sendRes,
          identity.authorId,
          stateRef.current.allPeersOffline,
        ),
      };
    });

    if (!sendRes.ok) {
      setDiagnostics((d) =>
        recordDrop(d, sendRes.reason === 'oversized' ? 'oversized_body' : 'invalid_sequence'),
      );
      setComposerNotice(`Failed to send message over LAN: ${sendRes.error}`);
      return { acceptedLocal: true, transmitted: false };
    }

    if (getConnectedPeerCount(room, identity.authorId) > 0) {
      pulseSync(roomId);
    }

    return { acceptedLocal: true, transmitted: true };
  }

  async function handleRetryMessage(roomId: RoomId, msgId: string): Promise<boolean> {
    if (!identity) return false;
    if (stateRef.current.allPeersOffline) {
      setComposerNotice('Go back online to retry sending pending or failed messages.');
      return false;
    }
    const mesh = meshRef.current;
    if (!mesh) {
      setComposerNotice('LAN mesh is not ready yet.');
      return false;
    }
    const room = stateRef.current.rooms[roomId];
    if (!room) return false;
    const selfMember = room.members[identity.authorId];
    if (!selfMember || selfMember.status !== 'active') {
      setComposerNotice('You were removed from this room and cannot retry messages.');
      return false;
    }
    const existing = room.messages[msgId];
    if (!existing) return false;

    const prep = prepareDataPacketForSend(identity.authorId, roomId, existing);
    if (!prep.ok) {
      setDiagnostics((d) => recordDrop(d, 'oversized_body'));
      setComposerNotice(prep.error);
      return false;
    }

    setRooms((prev) => {
      const target = prev[roomId];
      if (!target) return prev;
      return { ...prev, [roomId]: markMessageDeliveryPending(target, msgId) };
    });

    const sendRes = await mesh.send(prep.packet);
    setRooms((prev) => {
      const target = prev[roomId];
      if (!target) return prev;
      return {
        ...prev,
        [roomId]: applySendOutcomeToRoom(
          target,
          msgId,
          sendRes,
          identity.authorId,
          stateRef.current.allPeersOffline,
        ),
      };
    });

    if (!sendRes.ok) {
      setDiagnostics((d) =>
        recordDrop(d, sendRes.reason === 'oversized' ? 'oversized_body' : 'invalid_sequence'),
      );
      setComposerNotice(`Retry failed: ${sendRes.error}`);
      return false;
    }

    setComposerNotice(null);
    if (getConnectedPeerCount(room, identity.authorId) > 0) {
      pulseSync(roomId);
    }
    return true;
  }

  async function deliverSimulatedPeerMessage(
    roomId: RoomId,
    peer: Member,
    kind: MessageKind,
    body: string,
    skipSequenceCount: number = 0,
  ) {
    const currentRoom = stateRef.current.rooms[roomId];
    const me = stateRef.current.identity;
    if (!currentRoom || !me || stateRef.current.allPeersOffline) return;

    const currentMember = currentRoom.members[peer.id];
    if (!currentMember || currentMember.status !== 'active') return;

    const prevLog = currentRoom.logs[peer.id] ?? createEmptyLogState();
    const baseSeq = highestSeen(prevLog) + 1;
    const roomKey = currentRoom.keys[currentRoom.currentEpoch].keyBase64;
    const activeCount = getActiveMemberCount(currentRoom);

    // If skipping sequences, build and hold missing messages for Have/Want recovery
    if (skipSequenceCount > 0) {
      const held: Message[] = heldGapMessagesRef.current[roomId] ?? [];
      for (let i = 0; i < skipSequenceCount; i++) {
        const missingSeq = baseSeq + i;
        const missingHlc = tickLocal(currentRoom.clock, Date.now() - 2000 + i * 200);
        const missingBody = `[Recovered via Want seq #${missingSeq}] Earlier message from ${peer.displayName} that arrived after WiFi reconnect.`;
        const aad = `${roomId}:${currentRoom.currentEpoch}:${peer.id}:${missingSeq}`;
        const ct = await encryptRoomPayload(roomKey, aad, missingBody);
        const heldMsg: Message = {
          id: `${peer.id}:${missingSeq}`,
          roomId,
          epoch: currentRoom.currentEpoch,
          authorId: peer.id,
          authorName: peer.displayName,
          sequence: missingSeq,
          hlc: missingHlc,
          kind: { type: 'text' },
          body: missingBody,
          ciphertextHex: ct,
          signatureHex: '',
          verified: true,
          deliveredTo: activeCount,
        };
        heldMsg.signatureHex = await signMessage(me.privateKeyJwk, heldMsg);
        held.push(heldMsg);
      }
      heldGapMessagesRef.current[roomId] = held;
    }

    const deliveredSeq = baseSeq + skipSequenceCount;
    const hlc = tickLocal(currentRoom.clock, Date.now());
    const aad = `${roomId}:${currentRoom.currentEpoch}:${peer.id}:${deliveredSeq}`;
    const ct = await encryptRoomPayload(roomKey, aad, body);

    const msg: Message = {
      id: `${peer.id}:${deliveredSeq}`,
      roomId,
      epoch: currentRoom.currentEpoch,
      authorId: peer.id,
      authorName: peer.displayName,
      sequence: deliveredSeq,
      hlc,
      kind,
      body,
      ciphertextHex: ct,
      signatureHex: '',
      verified: true,
      deliveredTo: activeCount,
    };
    msg.signatureHex = await signMessage(me.privateKeyJwk, msg);

    const isViewing =
      stateRef.current.screen === 'room' && stateRef.current.activeRoomId === roomId;

    setRooms((prev) => {
      const latest = prev[roomId];
      if (!latest) return prev;
      const res = ingestMessage(latest, stateRef.current.diagnostics, msg, true, isViewing);
      setDiagnostics(res.diagnostics);
      if (!res.accepted) return prev;
      return { ...prev, [roomId]: res.room };
    });
    pulseSync(roomId);
  }

  async function handleSendComposer() {
    const trimmed = draft.trim();
    if (!trimmed || !activeRoom) return;
    const kind: MessageKind = codeMode
      ? { type: 'code', language: codeLanguage }
      : { type: 'text' };
    const result = await appendLocalMessage(activeRoom.roomId, kind, draft);
    if (result.acceptedLocal) {
      setDraft('');
      setCodeMode(false);
    }
  }

  async function handleFileOffer(file: File) {
  // TEMPORARY SAFETY: browser blob URLs cannot be transferred to LAN peers.
  void file;
  setComposerNotice(
    'File sharing is temporarily disabled until secure LAN file transfer is implemented.',
  );
  }

  function handleFetchFile(msg: Message) {
  // TEMPORARY SAFETY: do not download placeholder data as an attachment.
  void msg;
  setComposerNotice(
    'File downloads are temporarily disabled until secure LAN file transfer is implemented.',
  );
  }

  function handleToggleInvite(roomId: RoomId) {
    setRooms((prev) => {
      const r = prev[roomId];
      if (!r) return prev;
      const nextActive = !r.inviteActive;
      return {
        ...prev,
        [roomId]: {
          ...r,
          inviteActive: nextActive,
          inviteExpiresAtMs: nextActive ? Date.now() + 5 * 60_000 : null,
        },
      };
    });
  }

  async function handleResetJoinCode(roomId: RoomId) {
    if (!identity) return;
    if (removingRoomsRef.current.has(roomId)) {
      setComposerNotice('Key rotation is in progress; please try again.');
      return;
    }
    const room = stateRef.current.rooms[roomId];
    if (!room || room.ownerId !== identity.authorId) return;

    const newCode = generateJoinCode();
    const hlc = tickLocal(room.clock, Date.now());
    const seq = room.localNextSeq;
    const body = `Join code reset by room owner. Previous code is now invalid.`;
    const aad = `${room.roomId}:${room.currentEpoch}:${identity.authorId}:${seq}`;
    const ct = await encryptRoomPayload(room.keys[room.currentEpoch].keyBase64, aad, body);

    const sysMsg: Message = {
      id: `${identity.authorId}:${seq}`,
      roomId: room.roomId,
      epoch: room.currentEpoch,
      authorId: identity.authorId,
      authorName: 'system',
      sequence: seq,
      hlc,
      kind: { type: 'system_code_reset', epoch: room.currentEpoch },
      body,
      ciphertextHex: ct,
      signatureHex: '',
      verified: true,
      deliveredTo: getActiveMemberCount(room),
    };
    sysMsg.signatureHex = await signMessage(identity.privateKeyJwk, sysMsg);

    const nextLog = recordSequence(room.logs[identity.authorId] ?? createEmptyLogState(), seq).next;

    setRooms((prev) => ({
      ...prev,
      [roomId]: {
        ...room,
        joinCode: newCode,
        inviteActive: true,
        inviteExpiresAtMs: Date.now() + 5 * 60_000,
        clock: hlc,
        localNextSeq: seq + 1,
        logs: { ...room.logs, [identity.authorId]: nextLog },
        messages: { ...room.messages, [sysMsg.id]: sysMsg },
      },
    }));
  }

  async function handleRemoveMember(roomId: RoomId, targetId: AuthorId) {
    const result = await executeMemberRemoval({
      roomId,
      targetId,
      inFlightRooms: removingRoomsRef.current,
      getIdentity: () => stateRef.current.identity,
      getRoom: (id) => stateRef.current.rooms[id],
      commitRoom: (id, validateAndBuild) => {
        const current = stateRef.current.rooms[id];
        if (!current) return false;
        const nextRoom = validateAndBuild(current);
        if (!nextRoom) return false;

        // Synchronously advance stateRef so back-to-back calls see the committed
        // epoch and sequence immediately before React schedules the next render.
        stateRef.current = {
          ...stateRef.current,
          rooms: { ...stateRef.current.rooms, [id]: nextRoom },
        };
        setRooms((prev) => {
          const prevCurrent = prev[id];
          if (!prevCurrent) return prev;
          const built = validateAndBuild(prevCurrent);
          return built ? { ...prev, [id]: built } : prev;
        });
        return true;
      },
    });

    if (!result.ok || !result.rotationPacket || !result.systemMessage) {
      if (result.error) setComposerNotice(result.error);
      return;
    }

    const activeIdentity = stateRef.current.identity;
    if (!activeIdentity) return;

    if (isTauriRuntime()) {
      void indexNativeMessageFts(
        result.systemMessage.id,
        result.systemMessage.roomId,
        result.systemMessage.authorName,
        result.systemMessage.body,
      );
    }

    // Rotation and system message are broadcast only after the local state
    // transition has committed successfully.
    meshRef.current?.send(result.rotationPacket);
    meshRef.current?.send(
      buildDataPacket(activeIdentity.authorId, roomId, result.systemMessage),
    );
  }

  function handleLeaveRoom(roomId: RoomId, eraseHistory: boolean) {
    if (eraseHistory) {
      if (isTauriRuntime()) {
        void deleteNativeRoomFts(roomId);
      }
      setPinnedMessageIds((prev) => {
        if (!(roomId in prev)) return prev;
        const next = { ...prev };
        delete next[roomId];
        return next;
      });
      setPinnedTasks((prev) => prev.filter((task) => task.roomId !== roomId));
    }
    setRooms((prev) => {
      const next = { ...prev };
      delete next[roomId];
      return next;
    });
    const remaining = Object.keys(rooms).filter((id) => id !== roomId);
    setActiveRoomId(remaining[0] ?? null);
    setScreen('room');
  }

  function handleToggleMute(roomId: RoomId) {
    setRooms((prev) => {
      const r = prev[roomId];
      if (!r) return prev;
      return { ...prev, [roomId]: { ...r, muted: !r.muted } };
    });
  }

  function handleInjectGap() {
    if (!activeRoom || !identity) return;
    const remote = Object.values(activeRoom.members).find(
      (m) => m.id !== identity.authorId && m.status === 'active',
    );
    if (!remote) return;
    void deliverSimulatedPeerMessage(
      activeRoom.roomId,
      remote,
      { type: 'text' },
      'Latest status update from LAN peer — an earlier packet was dropped over WiFi, creating a sequence gap.',
      1,
    );
  }

  function handleRunHaveWantSync() {
    if (!activeRoom || !identity) return;
    const selfMember = activeRoom.members[identity.authorId];
    if (!selfMember || selfMember.status !== 'active') return;
    rotationRetryCountRef.current.clear();
    if (activeRoom.ownerId === identity.authorId) {
      for (const rot of getPendingRotationPacketsForRetry(activeRoom)) {
        meshRef.current?.send(rot);
      }
    } else {
      meshRef.current?.send(
        createSyncRequest({
          senderId: identity.authorId,
          targetId: activeRoom.ownerId,
          roomId: activeRoom.roomId,
          currentEpoch: activeRoom.currentEpoch,
        }),
      );
    }
    // Broadcast real Have summary to any open tabs
    meshRef.current?.send({
      type: 'have',
      senderId: identity.authorId,
      summary: buildHaveSummary(activeRoom),
    });

    // Heal any held simulated gap messages using computeWants
    const held = heldGapMessagesRef.current[activeRoom.roomId] ?? [];
    if (held.length > 0) {
      const remoteHave = {
        roomId: activeRoom.roomId,
        authors: {} as Record<AuthorId, number>,
      };
      for (const m of held) {
        remoteHave.authors[m.authorId] = Math.max(remoteHave.authors[m.authorId] ?? 0, m.sequence);
      }
      const wants = computeWants(activeRoom.logs, remoteHave, 32);
      const toDeliver = held.filter((m) =>
        wants.some((w) => w.authorId === m.authorId && m.sequence >= w.start && m.sequence <= w.end),
      );

      setRooms((prev) => {
        let updated = prev[activeRoom.roomId];
        if (!updated) return prev;
        let diag = stateRef.current.diagnostics;
        for (const msg of toDeliver) {
          const res = ingestMessage(updated, diag, msg, true, true);
          updated = res.room;
          diag = res.diagnostics;
        }
        setDiagnostics(diag);
        return { ...prev, [activeRoom.roomId]: updated };
      });
      heldGapMessagesRef.current[activeRoom.roomId] = [];
    }
    pulseSync(activeRoom.roomId);
  }

  function handleSimulateSecurityTest(
    kind: 'forged_sig' | 'duplicate_replay' | 'oversized' | 'removed_peer',
  ) {
    if (!activeRoom || !identity) return;
    if (kind === 'forged_sig') {
      const fakeMsg: Message = {
        id: `${identity.authorId}:99999`,
        roomId: activeRoom.roomId,
        epoch: activeRoom.currentEpoch,
        authorId: identity.authorId,
        authorName: identity.displayName,
        sequence: 99999,
        hlc: tickLocal(activeRoom.clock),
        kind: { type: 'text' },
        body: 'forged payload',
        ciphertextHex: 'deadbeef',
        signatureHex: '0000',
        verified: false,
        deliveredTo: 0,
      };
      const res = ingestMessage(activeRoom, diagnostics, fakeMsg, false, true);
      setDiagnostics(res.diagnostics);
      return;
    }

    if (kind === 'duplicate_replay') {
      const existing = Object.values(activeRoom.messages)[0];
      if (existing) {
        const res = ingestMessage(activeRoom, diagnostics, existing, true, true);
        setDiagnostics(res.diagnostics);
      } else {
        setDiagnostics((d) => recordDrop(d, 'duplicate'));
      }
      return;
    }

    if (kind === 'oversized') {
      const bigMsg: Message = {
        id: `${identity.authorId}:88888`,
        roomId: activeRoom.roomId,
        epoch: activeRoom.currentEpoch,
        authorId: identity.authorId,
        authorName: identity.displayName,
        sequence: 88888,
        hlc: tickLocal(activeRoom.clock),
        kind: { type: 'text' },
        body: 'X'.repeat(MAX_TEXT_MESSAGE_BYTES + 128),
        ciphertextHex: '',
        signatureHex: '',
        verified: false,
        deliveredTo: 0,
      };
      const res = ingestMessage(activeRoom, diagnostics, bigMsg, true, true);
      setDiagnostics(res.diagnostics);
      return;
    }

    if (kind === 'removed_peer') {
      const removed = Object.values(activeRoom.members).find((m) => m.status === 'removed');
      if (removed) {
        const bannedMsg: Message = {
          id: `${removed.id}:77777`,
          roomId: activeRoom.roomId,
          epoch: activeRoom.currentEpoch,
          authorId: removed.id,
          authorName: removed.displayName,
          sequence: 77777,
          hlc: tickLocal(activeRoom.clock),
          kind: { type: 'text' },
          body: 'post-removal message attempt',
          ciphertextHex: '',
          signatureHex: '',
          verified: false,
          deliveredTo: 0,
        };
        const res = ingestMessage(activeRoom, diagnostics, bannedMsg, true, true);
        setDiagnostics(res.diagnostics);
      } else {
        setDiagnostics((d) => recordDrop(d, 'removed_author'));
      }
    }
  }

  function handleUpdateDisplayName(newName: string) {
    if (!identity) return;
    setIdentity({ ...identity, displayName: newName });
    setRooms((prev) => {
      const next: Record<RoomId, RoomData> = {};
      for (const [id, r] of Object.entries(prev)) {
        const selfMember = r.members[identity.authorId];
        next[id] = selfMember
          ? {
              ...r,
              members: {
                ...r.members,
                [identity.authorId]: { ...selfMember, displayName: newName },
              },
            }
          : r;
      }
      return next;
    });
  }

  async function handleFirstRunComplete(newName: string) {
    if (storageRecovery) {
      throw new Error(
        'Cannot create a new workspace while existing local storage is awaiting recovery or reset.',
      );
    }
    const fresh = await createInitialWorkspace(newName);
    const initialPayload: PersistedWorkspace = {
      theme,
      identity: fresh.identity,
      rooms: fresh.rooms,
      activeRoomId: fresh.activeRoomId,
      diagnostics: INITIAL_DIAGNOSTICS,
    };
    const saveRes = await saveProtectedWorkspace(JSON.stringify(initialPayload), {
      isTauri: isTauriRuntime(),
      storageKey: STORAGE_KEY,
      storage: localStorage,
      loadNative: loadNativeWorkspaceResult,
      saveNative: saveNativeWorkspaceResult,
    });
    if (!saveRes.ok) {
      throw new Error(
        saveRes.error ?? 'Secure local storage could not be initialized.',
      );
    }
    setIdentity(fresh.identity);
    setRooms(fresh.rooms);
    setActiveRoomId(fresh.activeRoomId);
    setDiagnostics(INITIAL_DIAGNOSTICS);
    setReady(true);
    setScreen('room');
  }

  async function handleDestructiveRecoveryReset() {
    if (!confirmResetChecked) return;
    await persistQueueRef.current;
    localStorage.removeItem(STORAGE_KEY);
    if (isTauriRuntime()) {
      await clearNativeWorkspace();
    }
    setStorageRecovery(null);
    setConfirmResetChecked(false);
    setIdentity(null);
    setRooms({});
    setActiveRoomId(null);
    setDiagnostics(INITIAL_DIAGNOSTICS);
    setScreen('first-run');
    setReady(true);
  }

  async function handleResetWorkspace() {
    await persistQueueRef.current;
    localStorage.removeItem(STORAGE_KEY);
    if (isTauriRuntime()) {
      await clearNativeWorkspace();
    }
    heldGapMessagesRef.current = {};
    failedJoinAttemptsRef.current = 0;
    const seeded = await createInitialWorkspace('Jaideep');
    setIdentity(seeded.identity);
    setRooms(seeded.rooms);
    setActiveRoomId(seeded.activeRoomId);
    setDiagnostics(INITIAL_DIAGNOSTICS);
    setAllPeersOffline(false);
    setScreen('room');
  }

  if (ready && storageRecovery) {
    return (
      <div className="h-full overflow-y-auto px-4 py-8 flex items-start justify-center" style={{ backgroundColor: 'var(--bg)' }}>
        <div
          role="alert"
          className="max-w-[560px] w-full p-6 rounded-[6px] border space-y-5"
          style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--danger)' }}
        >
          <div className="space-y-1.5">
            <h1 className="text-[20px] font-semibold m-0" style={{ color: 'var(--danger)' }}>
              Protected local storage recovery required
            </h1>
            <p className="text-sm m-0" style={{ color: 'var(--text)' }}>
              {storageRecovery.message}
            </p>
            <p className="text-xs m-0" style={{ color: 'var(--muted)' }}>
              Reason code: <code className="font-mono">{storageRecovery.reason}</code> · Normal workspace creation and overwriting are blocked to prevent data loss.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void runWorkspaceBoot()}
              className="px-4 py-2 text-xs font-semibold rounded-[4px] cursor-pointer"
              style={{ backgroundColor: 'var(--accent-fill)', color: 'var(--accent-on-fill)' }}
            >
              Retry recovery
            </button>
          </div>

          <div
            className="p-4 rounded-[4px] border space-y-3"
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}
          >
            <h2 className="text-sm font-semibold m-0" style={{ color: 'var(--danger)' }}>
              Destructive reset (only if recovery is impossible)
            </h2>
            <p className="text-xs m-0" style={{ color: 'var(--muted)' }}>
              Resetting will permanently erase the preserved local workspace data on this device. Any rooms, keys, and local message history that were not backed up will become inaccessible.
            </p>
            <label className="flex items-start gap-2 text-xs cursor-pointer" style={{ color: 'var(--text)' }}>
              <input
                type="checkbox"
                checked={confirmResetChecked}
                onChange={(e) => setConfirmResetChecked(e.target.checked)}
              />
              <span>
                I understand that erasing local storage will permanently destroy my existing inaccessible workspace data on this device.
              </span>
            </label>
            <button
              type="button"
              disabled={!confirmResetChecked}
              onClick={() => void handleDestructiveRecoveryReset()}
              className="px-3.5 py-2 text-xs font-semibold rounded-[4px] border cursor-pointer disabled:opacity-45"
              style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
            >
              Erase local data &amp; start fresh
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (ready && !identity && screen === 'first-run') {
    return <FirstRunScreen onComplete={handleFirstRunComplete} />;
  }

  if (!ready || !identity) {
    return (
      <div className="h-full flex items-center justify-center text-sm" style={{ color: 'var(--muted)' }}>
        Initializing local cryptographic workspace…
      </div>
    );
  }

  const showRightPanel = rightPanelOpen && windowWidth >= 960 && screen === 'room' && activeRoom !== null;
  const activeMembers = activeRoom ? Object.values(activeRoom.members) : [];
  const activeCount = activeRoom ? getActiveMemberCount(activeRoom) : 0;
  const connectedPeers = activeRoom
    ? allPeersOffline
      ? 0
      : getConnectedPeerCount(activeRoom, identity.authorId)
    : 0;
  const isAllOfflineInRoom = activeRoom !== null && activeCount > 1 && connectedPeers === 0;
  const gapAuthors = activeRoom ? getAuthorsWithGaps(activeRoom) : [];
  const lastSelfMessageId = [...orderedMessages]
    .reverse()
    .find((m) => m.authorId === identity.authorId)?.id;

  const inviteSecondsRemaining =
    activeRoom?.inviteActive && activeRoom.inviteExpiresAtMs
      ? Math.max(0, Math.floor((activeRoom.inviteExpiresAtMs - nowTick) / 1000))
      : 0;
  const inviteMin = String(Math.floor(inviteSecondsRemaining / 60)).padStart(2, '0');
  const inviteSec = String(inviteSecondsRemaining % 60).padStart(2, '0');

  return (
    <div className="flex h-full w-full overflow-hidden" style={{ backgroundColor: 'var(--bg)' }}>
      {/* Left Rail (240px) */}
      <aside
        aria-label="Rooms and navigation"
        className="w-[240px] shrink-0 flex flex-col border-r p-3 gap-3"
        style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center justify-between gap-2 px-1">
          <button
            type="button"
            onClick={() => setScreen('room')}
            className="text-[20px] font-semibold tracking-tight bg-transparent border-0 p-0 cursor-pointer text-left whitespace-nowrap"
            style={{ color: 'var(--text)' }}
          >
            DevChat
          </button>
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            title="Switch room (Ctrl+K)"
            className="font-mono text-[11px] px-1.5 py-0.5 rounded-[4px] border cursor-pointer whitespace-nowrap shrink-0"
            style={{
              backgroundColor: 'var(--bg)',
              borderColor: 'var(--border)',
              color: 'var(--muted)',
            }}
          >
            Ctrl+K
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setScreen('create')}
            className="min-h-[32px] px-2.5 py-1.5 text-xs font-semibold rounded-[4px] inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
            style={{ backgroundColor: 'var(--accent-fill)', color: 'var(--accent-on-fill)' }}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Create</span>
          </button>
          <button
            type="button"
            onClick={() => setScreen('join')}
            className="min-h-[32px] px-2.5 py-1.5 text-xs font-semibold rounded-[4px] border inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap"
            style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
          >
            <UserPlus className="w-3.5 h-3.5" />
            <span>Join</span>
          </button>
        </div>

        <section className="shrink-0 border-b pb-2 space-y-2"
          style={{ borderColor: 'var(--border)' }}>
          <div className="px-1 text-xs font-semibold flex items-center justify-between"
            style={{ color: 'var(--muted)' }}>
            <span>Pinned tasks</span>
            <span className="font-mono">{pinnedTasks.length}</span>
          </div>

          <div className="max-h-[220px] overflow-y-auto space-y-1">
            {pinnedTasks.map((task) => {
              const room = rooms[task.roomId];
              const message = room?.messages[task.messageId];
              const assigned = room?.members[task.assignedTo];
              if (!room || !message) return null;

              return (
                <div key={task.messageId}
                  className="rounded border p-2 space-y-1.5"
                  style={{ borderColor: 'var(--border)' }}>
                  <button type="button"
                    onClick={() => jumpToPinnedTask(task)}
                    className="w-full text-left text-xs font-medium truncate cursor-pointer"
                    style={{ color: 'var(--text)' }}
                    title={message.body}>
                    {message.body || `[${message.kind.type}]`}
                  </button>
                  <div className="text-[10px] truncate"
                    style={{ color: 'var(--muted)' }}>
                    {room.name} · {assigned?.displayName || 'Unassigned'}
                  </div>
                  <div className="flex gap-1">
                    <select
                      aria-label="Assign task"
                      value={task.assignedTo}
                      onChange={(e) => updatePinnedTask(task.messageId, { assignedTo: e.target.value })}
                      className="min-w-0 flex-1 text-[10px] rounded border px-1 py-1"
                      style={{ backgroundColor: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}>
                      {Object.values(room.members).filter((member) => member.status === 'active').map((member) => (
                        <option key={member.id} value={member.id}>{member.displayName}</option>
                      ))}
                    </select>
                    <select
                      aria-label="Task status"
                      value={task.status}
                      onChange={(e) => updatePinnedTask(task.messageId, { status: e.target.value as PinnedTask['status'] })}
                      className="min-w-0 flex-1 text-[10px] rounded border px-1 py-1"
                      style={{ backgroundColor: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}>
                      <option>To do</option>
                      <option>In progress</option>
                      <option>Done</option>
                    </select>
                  </div>
                </div>
              );
            })}
            {pinnedTasks.length === 0 && (
              <p className="px-2 py-1 text-[11px]" style={{ color: 'var(--muted)' }}>
                Use Pin task on a message to add project work here.
              </p>
            )}
          </div>
        </section>

        <div className="flex-1 min-h-0 flex flex-col">
          <div className="px-1 mb-1.5 text-xs font-semibold" style={{ color: 'var(--muted)' }}>
            Joined rooms
          </div>
          <ul role="listbox" aria-label="Joined rooms" className="m-0 p-0 list-none space-y-1 overflow-y-auto flex-1">
            {sortedRoomList.map((room, index) => {
              const selected = screen === 'room' && room.roomId === activeRoomId;
              const syncState = getRoomSyncState(room);
              return (
                <li
                  key={room.roomId}
                  className={
                    index === pinnedRoomCount && pinnedRoomCount > 0
                      ? 'mt-2 pt-2 border-t'
                      : ''
                  }
                  style={
                    index === pinnedRoomCount && pinnedRoomCount > 0
                      ? { borderColor: 'var(--border)' }
                      : undefined
                  }
                >
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => selectRoom(room.roomId)}
                    className="w-full min-h-[34px] px-2 py-1.5 rounded-[4px] border flex items-center gap-2 text-left cursor-pointer transition-colors duration-100"
                    style={{
                      backgroundColor: selected ? 'var(--raised)' : 'transparent',
                      borderColor: selected ? 'var(--border)' : 'transparent',
                      color: 'var(--text)',
                    }}
                  >
                    <RoomSigil roomId={room.roomId} />
                    <span className="flex-1 truncate text-sm font-medium">{room.name}</span>
                    {room.muted && (
                      <BellOff
                        className="w-3 h-3 shrink-0"
                        style={{ color: 'var(--muted)' }}
                        aria-label="Muted"
                      />
                    )}
                    {room.unreadCount > 0 && (
                      <span
                        className="text-xs font-semibold font-mono tabular-nums shrink-0"
                        style={{ color: 'var(--accent-text)' }}
                      >
                        {room.unreadCount}
                      </span>
                    )}
                    <StatusDot state={syncState} />
                  </button>
                </li>
              );
            })}
            {roomList.length === 0 && (
              <li className="px-2 py-3 text-xs" style={{ color: 'var(--muted)' }}>
                No rooms joined yet. Create a room or join with a 12-character code.
              </li>
            )}
          </ul>
        </div>

        {/* Bottom rail utility links */}
        <div className="pt-3 border-t space-y-1" style={{ borderColor: 'var(--border)' }}>
          <button
            type="button"
            onClick={() => setScreen('diagnostics')}
            className="w-full min-h-[32px] px-2 py-1.5 rounded-[4px] flex items-center justify-between gap-2 text-xs font-semibold cursor-pointer hover:bg-[var(--raised)]"
            style={{
              backgroundColor: screen === 'diagnostics' ? 'var(--raised)' : 'transparent',
              color: screen === 'diagnostics' ? 'var(--accent-text)' : 'var(--text)',
            }}
          >
            <span className="inline-flex items-center gap-2">
              <Activity className="w-3.5 h-3.5" />
              <span>Network diagnostics</span>
            </span>
            {diagnostics.droppedInvalidSignature + diagnostics.droppedRemovedAuthor > 0 && (
              <span className="font-mono tabular-nums" style={{ color: 'var(--warning)' }}>
                {diagnostics.droppedInvalidSignature + diagnostics.droppedRemovedAuthor}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setScreen('settings')}
            className="w-full min-h-[32px] px-2 py-1.5 rounded-[4px] flex items-center justify-between gap-2 text-xs font-semibold cursor-pointer hover:bg-[var(--raised)]"
            style={{
              backgroundColor: screen === 'settings' ? 'var(--raised)' : 'transparent',
              color: screen === 'settings' ? 'var(--accent-text)' : 'var(--text)',
            }}
          >
            <span className="inline-flex items-center gap-2 min-w-0">
              <Settings className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{identity.displayName}</span>
            </span>
            <span className="font-mono text-[11px] shrink-0" style={{ color: 'var(--muted)' }}>
              {identity.authorId.slice(0, 6)}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setShortcutsOpen(true)}
            className="w-full min-h-[30px] px-2 py-1 rounded-[4px] flex items-center justify-between gap-2 text-xs cursor-pointer hover:bg-[var(--raised)]"
            style={{ color: 'var(--muted)' }}
          >
            <span className="inline-flex items-center gap-2">
              <Keyboard className="w-3.5 h-3.5" />
              <span>Keyboard shortcuts</span>
            </span>
            <span className="font-mono text-[11px]">Ctrl+/</span>
          </button>
        </div>
      </aside>

      {/* Main Content Pane */}
      <main
        className="flex-1 min-w-0 flex flex-col overflow-hidden"
        style={{ backgroundColor: 'var(--bg)' }}
        onDragOver={(e) => {
          if (screen === 'room' && activeRoom) {
            e.preventDefault();
            setDragActive(true);
          }
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragActive(false);
          const file = e.dataTransfer.files?.[0];
          if (file && screen === 'room' && activeRoom) {
            void handleFileOffer(file);
          }
        }}
      >
        {screen === 'first-run' && (
          <div className="flex-1 overflow-y-auto px-4">
            <FirstRunScreen
              initialName={identity?.displayName ?? ''}
              onComplete={handleFirstRunComplete}
              onCancel={() => setScreen('room')}
            />
          </div>
        )}

        {screen === 'create' && (
          <div className="flex-1 overflow-y-auto px-4">
            <CreateRoomModal
              listenAddr={identity.listenAddr}
              onCreate={handleCreateRoom}
              onCancel={() => setScreen('room')}
              onEnterRoom={(roomId) => selectRoom(roomId)}
            />
          </div>
        )}

        {screen === 'join' && (
          <div className="flex-1 overflow-y-auto px-4">
            <JoinRoomModal
              existingRoomIds={Object.keys(rooms)}
              onJoin={handleJoinRoom}
              onCancel={() => setScreen('room')}
            />
          </div>
        )}

        {screen === 'room-settings' && activeRoom && (
          <div className="flex-1 overflow-y-auto">
            <RoomSettingsScreen
              room={activeRoom}
              selfId={identity.authorId}
              onBack={() => setScreen('room')}
              onToggleInvite={() => handleToggleInvite(activeRoom.roomId)}
              onResetJoinCode={() => void handleResetJoinCode(activeRoom.roomId)}
              onRemoveMember={(id) => void handleRemoveMember(activeRoom.roomId, id)}
              onToggleMute={() => handleToggleMute(activeRoom.roomId)}
              onLeaveRoom={(erase) => handleLeaveRoom(activeRoom.roomId, erase)}
            />
          </div>
        )}

        {screen === 'diagnostics' && (
          <div className="flex-1 overflow-y-auto">
            <DiagnosticsScreen
              rooms={roomList}
              activeRoom={activeRoom}
              diagnostics={diagnostics}
              discoveryStage={discoveryStage}
              simNet={simNet}
              allPeersOffline={allPeersOffline}
              onBack={() => setScreen('room')}
              onCycleDiscoveryStage={() =>
                setDiscoveryStage((curr) =>
                  curr === 'manual' ? 'mdns' : nextDiscoveryStage(curr, 10, 0),
                )
              }
              onToggleAllPeersOffline={() => setAllPeersOffline((v) => !v)}
              onUpdateSimNet={(patch) => setSimNet((prev) => ({ ...prev, ...patch }))}
              onInjectGap={handleInjectGap}
              onRunHaveWantSync={handleRunHaveWantSync}
              onSimulateSecurityTest={handleSimulateSecurityTest}
            />
          </div>
        )}

        {screen === 'settings' && (
          <div className="flex-1 overflow-y-auto">
            <SettingsScreen
              identity={identity}
              theme={theme}
              onBack={() => setScreen('room')}
              onUpdateDisplayName={handleUpdateDisplayName}
              onChangeTheme={setTheme}
              onRestoreIdentity={(restored) => setIdentity(restored)}
              onOpenFirstRun={() => setScreen('first-run')}
              onResetWorkspace={() => void handleResetWorkspace()}
            />
          </div>
        )}

        {screen === 'room' && activeRoom && (
          <>
            {/* Room Header */}
            <header
              className="px-3 py-2 border-b flex items-center justify-between gap-2 shrink-0"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg)' }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <RoomSigil roomId={activeRoom.roomId} />
                <h1 className="text-[18px] font-semibold m-0 truncate">{activeRoom.name}</h1>
                <button
                  type="button"
                  onClick={() => {
                    const targetUrl = activeRoom.githubRepoUrl || repoShortcut;
                    if (!isValidGitHubRepoUrl(targetUrl)) {
                      setComposerNotice(
                        'Blocked unsafe or invalid repository URL (only https://github.com/<owner>/<repo> links are permitted).',
                      );
                      return;
                    }
                    void openUrl(targetUrl).catch((err) => {
                      setComposerNotice(
                        `Unable to open external link: ${err instanceof Error ? err.message : String(err)}`,
                      );
                    });
                  }}
                  title="Open GitHub repository in your default browser"
                  className="min-h-[26px] px-2 py-1 text-[11px] font-semibold rounded-[4px] border inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                  style={{ borderColor: 'var(--border)', color: 'var(--accent-text)' }}
                >
                  <span aria-hidden="true">↗</span>
                  <span>GitHub</span>
                </button>
                <div className="flex items-center gap-1 shrink-0">
                  <button type="button" onClick={() => exportActiveRoom('txt')} title="Export chat as TXT"
                    className="px-2 py-1 rounded border text-[11px]"
                    style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>TXT</button>
                  <button type="button" onClick={() => exportActiveRoom('json')} title="Export chat as JSON"
                    className="px-2 py-1 rounded border text-[11px]"
                    style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>JSON</button>
                </div>
                <StatusDot
                  state={getRoomSyncState(activeRoom)}
                  showLabel
                  labelOverride={
                    syncingRooms[activeRoom.roomId]
                      ? 'Syncing'
                      : isAllOfflineInRoom
                        ? 'Offline (local queue)'
                        : `${connectedPeers} peer${connectedPeers === 1 ? '' : 's'} · E${activeRoom.currentEpoch}`
                  }
                />
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setSearchOpen((v) => !v);
                    if (!searchOpen) setTimeout(() => searchInputRef.current?.focus(), 10);
                    else setSearchQuery('');
                  }}
                  title="Search room history (Ctrl+F)"
                  className="min-h-[26px] px-2 py-0.5 text-[11px] font-semibold rounded-[4px] border inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                  style={{
                    borderColor: searchOpen ? 'var(--accent-fill)' : 'var(--border)',
                    color: searchOpen ? 'var(--accent-text)' : 'var(--text)',
                  }}
                >
                  <Search className="w-3.5 h-3.5" />
                  <span>Search</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleToggleMute(activeRoom.roomId)}
                  title={activeRoom.muted ? 'Unmute room' : 'Mute room notifications'}
                  className="min-h-[26px] px-2 py-0.5 text-[11px] font-semibold rounded-[4px] border inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                  style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                >
                  {activeRoom.muted ? (
                    <BellOff className="w-3.5 h-3.5" style={{ color: 'var(--muted)' }} />
                  ) : (
                    <Bell className="w-3.5 h-3.5" />
                  )}
                  <span className="hidden sm:inline">{activeRoom.muted ? 'Muted' : 'Notify'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setScreen('room-settings')}
                  className="min-h-[26px] px-2 py-0.5 text-[11px] font-semibold rounded-[4px] border inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                  style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span className="hidden md:inline">Room settings</span>
                </button>

                <button
                  type="button"
                  onClick={() => setRightPanelOpen((v) => !v)}
                  className="min-h-[26px] px-2 py-0.5 text-[11px] font-semibold rounded-[4px] border inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                  style={{
                    borderColor: showRightPanel ? 'var(--accent-fill)' : 'var(--border)',
                    color: showRightPanel ? 'var(--accent-text)' : 'var(--text)',
                  }}
                >
                  <Users className="w-3.5 h-3.5" />
                  <span className="tabular-nums">Members ({activeCount})</span>
                </button>
              </div>
            </header>

            {/* Pinned Messages Banner */}
            {currentPinnedMessage && (
              <div
                className="px-4 py-2 border-b flex items-center gap-3 shrink-0"
                style={{
                  backgroundColor: 'var(--surface)',
                  borderColor: 'var(--border)',
                }}
              >
                <button
                  type="button"
                  onClick={() => jumpToPinnedMessage(currentPinnedMessage.id)}
                  className="flex-1 min-w-0 text-left cursor-pointer"
                  title="Jump to pinned message"
                >
                  <div
                    className="text-[10px] font-semibold uppercase tracking-wide"
                    style={{ color: 'var(--accent-text)' }}
                  >
                    <span>📌 Pinned message</span>
                    <span className="ml-2" style={{ color: 'var(--muted)' }}>
                      {pinnedMessageIndex + 1}/{activePinnedMessages.length}
                    </span>
                  </div>
                  <div
                    className="text-xs truncate mt-0.5"
                    style={{ color: 'var(--text)' }}
                  >
                    {currentPinnedMessage.authorName}: {currentPinnedMessage.body || `[${currentPinnedMessage.kind.type}]`}
                  </div>
                </button>

                {activePinnedMessages.length > 1 && (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        setPinnedMessageIndex((i) =>
                          (i - 1 + activePinnedMessages.length) %
                          activePinnedMessages.length
                        )
                      }
                      title="Previous pinned message"
                      className="px-2 py-1 rounded border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setPinnedMessageIndex((i) =>
                          (i + 1) % activePinnedMessages.length
                        )
                      }
                      title="Next pinned message"
                      className="px-2 py-1 rounded border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                    >
                      ›
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => togglePinnedMessage(currentPinnedMessage.id)}
                  title="Unpin message"
                  className="px-2 py-1 rounded border text-xs cursor-pointer"
                  style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
                >
                  Unpin
                </button>
              </div>
            )}

            {/* Offline Banner */}
            {isAllOfflineInRoom && (
              <div
                role="status"
                className="px-4 py-2 border-b text-xs flex items-center justify-between gap-3 shrink-0"
                style={{
                  backgroundColor: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--warning)',
                }}
              >
                <span>
                  You are not connected to any peer in this room. Messages are signed and queued locally until a peer returns.
                </span>
                <button
                  type="button"
                  onClick={() => setAllPeersOffline(false)}
                  className="px-2.5 py-1 text-xs font-semibold rounded-[4px] border cursor-pointer shrink-0"
                  style={{ borderColor: 'var(--warning)', color: 'var(--warning)' }}
                >
                  Reconnect LAN
                </button>
              </div>
            )}

            {/* Gap Reconciliation Banner */}
            {gapAuthors.length > 0 && (
              <div
                role="status"
                className="px-4 py-2 border-b text-xs flex items-center justify-between gap-3 shrink-0"
                style={{
                  backgroundColor: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--warning)',
                }}
              >
                <span>
                  Sequence gap detected for {gapAuthors.length} author
                  {gapAuthors.length === 1 ? '' : 's'}. Missing earlier messages will fill automatically on next sync.
                </span>
                <button
                  type="button"
                  onClick={handleRunHaveWantSync}
                  className="px-2.5 py-1 text-xs font-semibold rounded-[4px] border cursor-pointer shrink-0"
                  style={{ borderColor: 'var(--accent-fill)', color: 'var(--accent-text)' }}
                >
                  Sync missing ranges now
                </button>
              </div>
            )}

            {/* Inline FTS5-style Search Bar */}
            {searchOpen && (
              <div
                className="px-4 py-2 border-b flex items-center gap-3 shrink-0"
                style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
              >
                <Search className="w-4 h-4 shrink-0" style={{ color: 'var(--muted)' }} />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={`Search messages and code in ${activeRoom.name}…`}
                  className="flex-1 h-8 px-2.5 rounded-[4px] border text-sm"
                  style={{
                    backgroundColor: 'var(--bg)',
                    borderColor: 'var(--border)',
                    color: 'var(--text)',
                  }}
                />
                <span className="text-xs font-mono tabular-nums shrink-0" style={{ color: 'var(--muted)' }}>
                  {filteredMessages.length} match{filteredMessages.length === 1 ? '' : 'es'}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSearchOpen(false);
                    setSearchQuery('');
                  }}
                  aria-label="Close search"
                  className="p-1 rounded-[4px] hover:bg-[var(--raised)] cursor-pointer"
                  style={{ color: 'var(--muted)' }}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Message Log */}
            <section
              aria-label="Message history"
              aria-live="polite"
              className="flex-1 overflow-y-auto py-2 relative"
            >
              {dragActive && (
                <div
                  className="absolute inset-3 z-20 rounded-[6px] border-2 border-dashed flex items-center justify-center text-sm font-semibold pointer-events-none"
                  style={{
                    backgroundColor: 'rgba(18, 17, 16, 0.85)',
                    borderColor: 'var(--accent-fill)',
                    color: 'var(--accent-text)',
                  }}
                >
                  Drop file to offer encrypted LAN transfer (up to 100 MB, filename auto-sanitized)
                </div>
              )}

              {filteredMessages.length === 0 ? (
                <div className="px-6 py-10 text-sm" style={{ color: 'var(--muted)' }}>
                  {searchOpen && searchQuery.trim()
                    ? `No messages in ${activeRoom.name} matched "${searchQuery}".`
                    : 'No messages yet. Type below, press Ctrl+Shift+V for a code block, or drop a file here.'}
                </div>
              ) : (
                filteredMessages.map((msg) => {
                  const authorLog = activeRoom.logs[msg.authorId];
                  const hasGapBefore =
                    authorLog !== undefined &&
                    authorLog.outOfOrder.length > 0 &&
                    authorLog.outOfOrder[0] === msg.sequence;
                  return (
                    <MessageLine
                      key={msg.id}
                      msg={msg}
                      isSelf={msg.authorId === identity.authorId}
                      showDelivery={msg.id === lastSelfMessageId}
                      totalActive={activeCount}
                      hasGapBefore={hasGapBefore}
                      highlightQuery={searchOpen ? searchQuery : undefined}
                      onFetchFile={handleFetchFile}
                      onRetryMessage={(m) => void handleRetryMessage(activeRoom.roomId, m.id)}
            isPinnedMessage={(pinnedMessageIds[activeRoom.roomId] || []).includes(msg.id)}
            onTogglePinnedMessage={() => togglePinnedMessage(msg.id)}
                      isPinnedTask={pinnedTasks.some((task) => task.messageId === msg.id)}
                      onTogglePinnedTask={() => togglePinnedTask(msg)}
                    />
                  );
                })
              )}
              <div ref={logEndRef} />
            </section>

            {/* Composer */}
            <footer
              className="px-4 py-3 border-t shrink-0 space-y-2"
              style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
            >
              {composerNotice && (
                <div className="text-xs flex items-center justify-between gap-2" style={{ color: 'var(--warning)' }}>
                  <span>{composerNotice}</span>
                  <button
                    type="button"
                    onClick={() => setComposerNotice(null)}
                    className="underline cursor-pointer bg-transparent border-0"
                    style={{ color: 'var(--muted)' }}
                  >
                    Dismiss
                  </button>
                </div>
              )}

              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCodeMode((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[4px] border font-semibold cursor-pointer"
                    style={{
                      backgroundColor: codeMode ? 'var(--raised)' : 'transparent',
                      borderColor: codeMode ? 'var(--accent-fill)' : 'var(--border)',
                      color: codeMode ? 'var(--accent-text)' : 'var(--muted)',
                    }}
                  >
                    <Code2 className="w-3.5 h-3.5" />
                    <span>{codeMode ? 'Code block mode' : 'Code block'}</span>
                  </button>

                  {codeMode && (
                    <select
                      aria-label="Code language"
                      value={codeLanguage}
                      onChange={(e) => setCodeLanguage(e.target.value)}
                      className="h-7 px-2 rounded-[4px] border font-mono text-xs"
                      style={{
                        backgroundColor: 'var(--bg)',
                        borderColor: 'var(--border)',
                        color: 'var(--text)',
                      }}
                    >
                      {CODE_LANGUAGES.map((lang) => (
                        <option key={lang} value={lang}>
                          {lang}
                        </option>
                      ))}
                    </select>
                  )}

                  <input
                    ref={fileInputRef}
                    type="file"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) void handleFileOffer(file);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[4px] border font-semibold cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
                  >
                    <FileUp className="w-3.5 h-3.5" />
                    <span>Attach file</span>
                  </button>
                </div>

                <span className="font-mono text-[11px] hidden sm:inline" style={{ color: 'var(--muted)' }}>
                  {draft.length > 0 && (
                    <span
                      style={{
                        color:
                          new TextEncoder().encode(draft).length > MAX_TEXT_MESSAGE_BYTES
                            ? 'var(--danger)'
                            : 'var(--muted)',
                        marginRight: '0.75rem',
                      }}
                    >
                      {new TextEncoder().encode(draft).length.toLocaleString()} /{' '}
                      {MAX_TEXT_MESSAGE_BYTES.toLocaleString()} B
                    </span>
                  )}
                  Enter sends · Shift+Enter newline · Click any timestamp to inspect crypto
                </span>
              </div>

              <div className="flex items-end gap-2">
                <textarea
                  rows={codeMode ? 4 : 2}
                  value={draft}
                  disabled={activeRoom.members[identity.authorId]?.status === 'removed'}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendComposer();
                    } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'v') {
                      setCodeMode(true);
                    }
                  }}
                  placeholder={
                    activeRoom.members[identity.authorId]?.status === 'removed'
                      ? 'You were removed from this room (read-only archive).'
                      : codeMode
                        ? `Paste or type ${codeLanguage} code…`
                        : `Message #${activeRoom.name} (encrypted with Epoch ${activeRoom.currentEpoch} key)`
                  }
                  className={`flex-1 resize-none p-2.5 rounded-[4px] border text-sm leading-5 disabled:opacity-55 ${
                    codeMode ? 'font-mono text-[13px]' : ''
                  }`}
                  style={{
                    backgroundColor: 'var(--bg)',
                    borderColor: 'var(--border)',
                    color: 'var(--text)',
                  }}
                />
                <button
                  type="button"
                  onClick={() => void handleSendComposer()}
                  disabled={!draft.trim() || activeRoom.members[identity.authorId]?.status === 'removed'}
                  className="h-9 px-4 text-sm font-semibold rounded-[4px] inline-flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-45"
                  style={{ backgroundColor: 'var(--accent-fill)', color: 'var(--accent-on-fill)' }}
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Send</span>
                </button>
              </div>
            </footer>
          </>
        )}

        {screen === 'room' && !activeRoom && (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
            <h1 className="text-[20px] font-semibold m-0">No room selected</h1>
            <p className="text-sm max-w-[380px] m-0" style={{ color: 'var(--muted)' }}>
              Create a new encrypted LAN room or join a teammate using a 12-character code. Press Ctrl+K anytime to switch.
            </p>
            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => setScreen('create')}
                className="px-4 py-2 text-sm font-semibold rounded-[4px] cursor-pointer"
                style={{ backgroundColor: 'var(--accent-fill)', color: 'var(--accent-on-fill)' }}
              >
                Create room
              </button>
              <button
                type="button"
                onClick={() => setScreen('join')}
                className="px-4 py-2 text-sm font-semibold rounded-[4px] border cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
              >
                Join with code
              </button>
            </div>
          </div>
        )}
      </main>

      {/* Collapsible Right Panel (260px; auto-closes below 960px wide) */}
      {showRightPanel && activeRoom && (
        <aside
          aria-label="Members and Invite"
          className="w-[260px] shrink-0 border-l p-4 flex flex-col gap-6 overflow-y-auto"
          style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold m-0" style={{ color: 'var(--muted)' }}>
                Members ({activeCount})
              </h2>
              <button
                type="button"
                onClick={() => setScreen('room-settings')}
                className="text-xs underline bg-transparent border-0 p-0 cursor-pointer"
                style={{ color: 'var(--muted)' }}
              >
                Manage
              </button>
            </div>

            <ul className="m-0 p-0 list-none space-y-2">
              {activeMembers.map((member) => {
                const effectivePresence =
                  member.status === 'removed'
                    ? 'removed'
                    : member.id === identity.authorId
                      ? 'you'
                      : allPeersOffline
                        ? 'offline'
                        : member.presence;
                return (
                  <li key={member.id} className="flex items-center justify-between gap-2 text-sm">
                    <div className="min-w-0 truncate">
                      <span
                        className={member.status === 'removed' ? 'line-through' : 'font-medium'}
                        style={{
                          color:
                            member.status === 'removed'
                              ? 'var(--muted)'
                              : member.id === identity.authorId
                                ? 'var(--accent-text)'
                                : 'var(--text)',
                        }}
                      >
                        {member.displayName}
                      </span>
                      {member.role === 'owner' && (
                        <span className="text-[11px] ml-1.5" style={{ color: 'var(--muted)' }}>
                          owner
                        </span>
                      )}
                    </div>
                    <span
                      className="text-xs font-mono shrink-0"
                      style={{
                        color:
                          effectivePresence === 'connected' || effectivePresence === 'you'
                            ? 'var(--success)'
                            : effectivePresence === 'nearby'
                              ? 'var(--info)'
                              : effectivePresence === 'removed'
                                ? 'var(--danger)'
                                : 'var(--muted)',
                      }}
                    >
                      {effectivePresence}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>

          <section className="pt-4 border-t space-y-2.5" style={{ borderColor: 'var(--border)' }}>
            <h2 className="text-xs font-semibold m-0" style={{ color: 'var(--muted)' }}>
              Invite to room
            </h2>

            {activeRoom.inviteActive && inviteSecondsRemaining > 0 ? (
              <div
                className="p-3 rounded-[4px] border space-y-2"
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}
              >
                <div
                  className="font-mono text-base font-semibold tracking-wider"
                  style={{ color: 'var(--accent-text)' }}
                >
                  {activeRoom.joinCode}
                </div>
                <div className="text-xs font-mono tabular-nums" style={{ color: 'var(--muted)' }}>
                  {identity.listenAddr}
                </div>
                <div className="text-xs font-mono tabular-nums" style={{ color: 'var(--success)' }}>
                  Open · {inviteMin}:{inviteSec} remaining
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(activeRoom.joinCode);
                        setCopiedInvite(true);
                        setTimeout(() => setCopiedInvite(false), 1400);
                      } catch {
                        // ignore
                      }
                    }}
                    className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 text-xs font-semibold rounded-[4px] border cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                  >
                    {copiedInvite ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedInvite ? 'Copied' : 'Copy'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleToggleInvite(activeRoom.roomId)}
                    className="px-2 py-1 text-xs font-semibold rounded-[4px] border cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
                  >
                    Close
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <p className="text-xs m-0" style={{ color: 'var(--muted)' }}>
                  Invite mode is closed. Open a 5-minute window to let a teammate join over LAN or in another browser tab.
                </p>
                <button
                  type="button"
                  onClick={() => handleToggleInvite(activeRoom.roomId)}
                  className="w-full py-1.5 px-3 text-xs font-semibold rounded-[4px] border cursor-pointer"
                  style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                >
                  Open invite mode
                </button>
              </div>
            )}
          </section>

          <section className="pt-4 border-t space-y-1.5 text-xs" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
            <div className="font-semibold" style={{ color: 'var(--text)' }}>
              Room security
            </div>
            <div>Encryption: AES-256-GCM (Epoch {activeRoom.currentEpoch})</div>
            <div>Signing: ECDSA P-256 per message</div>
            <div>Ordering: Hybrid Logical Clock</div>
          </section>
        </aside>
      )}

      {/* Global Dialogs */}
      <CommandPalette
        open={commandPaletteOpen}
        rooms={roomList}
        onSelectRoom={selectRoom}
        onNavigate={(target) => setScreen(target)}
        onClose={() => setCommandPaletteOpen(false)}
      />

      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}
