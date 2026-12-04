import { useMemo, useState } from 'react';
import {
  ArrowLeft,
  Copy,
  Download,
  KeyRound,
  QrCode,
  RefreshCw,
  ShieldAlert,
  UserMinus,
} from 'lucide-react';
import { formatPublicKeyFingerprint } from '../engine/crypto';
import { createRoomInviteUri } from '../engine/qrInvite';
import { getOrderedMessages } from '../engine/sync';
import type { AuthorId, RoomData } from '../engine/types';
import { InviteQrCode } from './InviteQrCode';

interface RoomSettingsScreenProps {
  room: RoomData;
  selfId: AuthorId;
  hostFingerprint: string;
  hostListenAddr?: string;
  onBack: () => void;
  onToggleInvite: () => void;
  onResetJoinCode: () => void;
  onEmergencyRekey: () => void;
  onRequestEpochCatchUp?: () => void;
  onRemoveMember: (memberId: AuthorId) => void;
  onToggleMute: () => void;
  onLeaveRoom: (eraseHistory: boolean) => void;
  onToggleLabMode?: (enabled: boolean) => void;
  onSetMemberRole?: (memberId: AuthorId, role: 'teacher' | 'member') => void;
  onRequestLocalhostShare?: (params: {
    targetId: AuthorId;
    port: number;
    durationMinutes: number;
    label: string;
  }) => void;
}

export function RoomSettingsScreen({
  room,
  selfId,
  hostFingerprint,
  hostListenAddr,
  onBack,
  onToggleInvite,
  onResetJoinCode,
  onEmergencyRekey,
  onRequestEpochCatchUp,
  onRemoveMember,
  onToggleMute,
  onLeaveRoom,
  onToggleLabMode,
  onSetMemberRole,
  onRequestLocalhostShare,
}: RoomSettingsScreenProps) {
  const [confirmRemoveId, setConfirmRemoveId] = useState<AuthorId | null>(null);
  const [confirmRekey, setConfirmRekey] = useState(false);
  const [copiedFp, setCopiedFp] = useState(false);
  const [copiedQrUri, setCopiedQrUri] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [eraseOnLeave, setEraseOnLeave] = useState(false);
  const [sharePort, setSharePort] = useState('3000');
  const [shareDuration, setShareDuration] = useState('15');
  const [shareLabel, setShareLabel] = useState('Local dev server');
  const [shareTargetId, setShareTargetId] = useState<AuthorId>(
    Object.values(room.members).find((m) => m.id !== selfId && m.status === 'active')?.id ?? '',
  );

  const inviteQrPayload = useMemo(() => {
    if (!hostFingerprint || !room.inviteActive) return null;
    try {
      return createRoomInviteUri({
        joinCode: room.joinCode,
        hostFingerprint,
        roomName: room.name,
        hostAddr: hostListenAddr,
      });
    } catch {
      return null;
    }
  }, [hostFingerprint, room.inviteActive, room.joinCode, room.name, hostListenAddr]);

  const isOwner = room.ownerId === selfId;
  const members = Object.values(room.members);
  const epochs = Object.values(room.keys).sort((a, b) => b.epoch - a.epoch);

  function handleExportArchive() {
    const ordered = getOrderedMessages(room);
    const payload = {
      format: 'devchat-room-archive-v1',
      exportedAt: new Date().toISOString(),
      roomId: room.roomId,
      roomName: room.name,
      ownerId: room.ownerId,
      currentEpoch: room.currentEpoch,
      memberCount: members.length,
      messages: ordered.map((m) => ({
        id: m.id,
        epoch: m.epoch,
        authorId: m.authorId,
        authorName: m.authorName,
        sequence: m.sequence,
        hlc: m.hlc,
        kind: m.kind,
        body: m.body,
        signatureHex: m.signatureHex,
      })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${room.name}-archive.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="max-w-[660px] mx-auto my-6 px-4 pb-10">
      <div
        className="p-6 rounded-[6px] border space-y-6"
        style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-[20px] font-semibold m-0 truncate">Room settings — {room.name}</h1>
            <p className="text-xs font-mono m-0 mt-1" style={{ color: 'var(--muted)' }}>
              Room ID {room.roomId.slice(0, 12)} · Current Epoch {room.currentEpoch} ·{' '}
              {isOwner ? 'Owner authority' : 'Member'}
            </p>
          </div>
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-[4px] border shrink-0 cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to room</span>
          </button>
        </div>

        {/* Invite & Join Code */}
        <section className="pt-5 border-t space-y-3" style={{ borderColor: 'var(--border)' }}>
          <h2 className="text-base font-semibold m-0">Invite & join code</h2>
          <div
            className="p-3.5 rounded-[4px] border flex flex-wrap items-center justify-between gap-3"
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}
          >
            <div>
              <div className="font-mono text-base font-semibold" style={{ color: 'var(--accent-text)' }}>
                {room.joinCode}
              </div>
              <div className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
                {room.inviteActive
                  ? 'Invite mode open — peers on your LAN can join via PAKE'
                  : 'Invite mode closed — code is not currently advertised'}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onToggleInvite}
                className="px-3 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
              >
                {room.inviteActive ? 'Close invite mode' : 'Open invite mode'}
              </button>
              {isOwner && (
                <button
                  type="button"
                  onClick={onResetJoinCode}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                  style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Reset join code</span>
                </button>
              )}
            </div>
          </div>

          {inviteQrPayload && (
            <div
              className="p-3 rounded-[4px] border space-y-2.5"
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold">Invite QR code (no room keys included)</div>
                  <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                    Contains only temporary join code, host SHA-256 fingerprint, and optional room address. Host approval still applies.
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setShowQr((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                  >
                    <QrCode className="w-3.5 h-3.5" />
                    <span>{showQr ? 'Hide QR' : 'Show QR'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(inviteQrPayload.uri).catch(() => {});
                      setCopiedQrUri(true);
                      setTimeout(() => setCopiedQrUri(false), 1800);
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>{copiedQrUri ? 'Copied URI' : 'Copy QR URI'}</span>
                  </button>
                </div>
              </div>
              {showQr && (
                <div className="flex flex-col items-start gap-2 pt-1">
                  <InviteQrCode value={inviteQrPayload.uri} sizePx={164} />
                  <div className="font-mono text-[10px] break-all" style={{ color: 'var(--muted)' }}>
                    {inviteQrPayload.uri}
                  </div>
                </div>
              )}
            </div>
          )}

          {hostFingerprint && (
            <div
              className="p-3 rounded-[4px] border flex flex-wrap items-center justify-between gap-2"
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              <div className="min-w-0">
                <div className="text-xs font-semibold">Host public-key fingerprint (SHA-256)</div>
                <div
                  className="font-mono text-[11px] break-all mt-0.5"
                  style={{ color: 'var(--accent-text)' }}
                >
                  {formatPublicKeyFingerprint(hostFingerprint)}
                </div>
                <div className="text-[11px] mt-0.5" style={{ color: 'var(--muted)' }}>
                  Share this fingerprint out-of-band so joiners can verify the room owner before trusting keys.
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(hostFingerprint).catch(() => {});
                  setCopiedFp(true);
                  setTimeout(() => setCopiedFp(false), 1800);
                }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer shrink-0"
                style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
              >
                <Copy className="w-3.5 h-3.5" />
                <span>{copiedFp ? 'Copied' : 'Copy fingerprint'}</span>
              </button>
            </div>
          )}
        </section>

        {/* Members */}
        <section className="pt-5 border-t space-y-3" style={{ borderColor: 'var(--border)' }}>
          <h2 className="text-base font-semibold m-0">Members ({members.length})</h2>
          <ul className="m-0 p-0 list-none divide-y" style={{ borderColor: 'var(--border)' }}>
            {members.map((m) => (
              <li
                key={m.id}
                className="py-2.5 flex flex-wrap items-center justify-between gap-3 border-b last:border-b-0"
                style={{ borderColor: 'var(--border)' }}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold">{m.displayName}</span>
                    <span className="text-xs font-mono" style={{ color: 'var(--muted)' }}>
                      {m.role} · joined epoch {m.joinedEpoch}
                      {m.status === 'removed' && m.removedEpoch
                        ? ` · removed at epoch ${m.removedEpoch}`
                        : ` · ${m.presence}`}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono" style={{ color: 'var(--muted)' }}>
                    key {m.id.slice(0, 16)} · {m.status === 'active' ? `epoch ${room.currentEpoch}` : 'revoked'}{' '}
                    {m.lanIp ? `· ${m.lanIp}` : ''}
                  </div>
                </div>

                {isOwner && m.id !== selfId && m.status === 'active' && (
                  <div className="flex items-center gap-2 shrink-0">
                    {room.labModeEnabled && onSetMemberRole && (
                      <button
                        type="button"
                        onClick={() =>
                          onSetMemberRole(m.id, m.role === 'teacher' ? 'member' : 'teacher')
                        }
                        className="px-2.5 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                        style={{ borderColor: 'var(--border)', color: 'var(--accent-text)' }}
                      >
                        {m.role === 'teacher' ? 'Set participant' : 'Make teacher'}
                      </button>
                    )}
                    {confirmRemoveId === m.id ? (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            onRemoveMember(m.id);
                            setConfirmRemoveId(null);
                          }}
                          className="px-3 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                          style={{
                            borderColor: 'var(--danger)',
                            color: 'var(--danger)',
                            backgroundColor: 'var(--bg)',
                          }}
                        >
                          Confirm remove & rotate key
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRemoveId(null)}
                          className="px-2.5 py-1.5 text-xs rounded-[4px] cursor-pointer"
                          style={{ color: 'var(--muted)' }}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmRemoveId(m.id)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                        style={{ borderColor: 'var(--border)', color: 'var(--danger)' }}
                      >
                        <UserMinus className="w-3.5 h-3.5" />
                        <span>Remove</span>
                      </button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>

        {/* Lab Mode & Scoped Localhost Server Sharing */}
        {(isOwner || onRequestLocalhostShare) && (
          <section className="pt-5 border-t space-y-4" style={{ borderColor: 'var(--border)' }}>
            {isOwner && onToggleLabMode && (
              <div
                className="p-3.5 rounded-[4px] border flex flex-wrap items-center justify-between gap-3"
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold">
                    Lab mode ({room.labModeEnabled ? 'enabled' : 'disabled'})
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                    Supports role-checked teacher/admin announcements and participant lab submissions.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onToggleLabMode(!room.labModeEnabled)}
                  className="px-3 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer shrink-0"
                  style={{
                    borderColor: room.labModeEnabled ? 'var(--accent-fill)' : 'var(--border)',
                    color: room.labModeEnabled ? 'var(--accent-text)' : 'var(--text)',
                  }}
                >
                  {room.labModeEnabled ? 'Disable Lab mode' : 'Enable Lab mode'}
                </button>
              </div>
            )}

            {onRequestLocalhostShare &&
              members.some((m) => m.id !== selfId && m.status === 'active') && (
                <div
                  className="p-3.5 rounded-[4px] border space-y-2.5"
                  style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}
                >
                  <div>
                    <div className="text-xs font-semibold">
                      Request scoped localhost server sharing (127.0.0.1 only)
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                      Requires explicit peer approval, binds loopback only (never 0.0.0.0), expires automatically, and can be revoked anytime.
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs">
                    <select
                      aria-label="Target peer for localhost sharing"
                      value={shareTargetId}
                      onChange={(e) => setShareTargetId(e.target.value)}
                      className="h-8 px-2 rounded-[4px] border"
                      style={{
                        backgroundColor: 'var(--surface)',
                        borderColor: 'var(--border)',
                        color: 'var(--text)',
                      }}
                    >
                      {members
                        .filter((m) => m.id !== selfId && m.status === 'active')
                        .map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.displayName}
                          </option>
                        ))}
                    </select>
                    <input
                      type="number"
                      min={1024}
                      max={65535}
                      value={sharePort}
                      onChange={(e) => setSharePort(e.target.value)}
                      placeholder="Port (1024-65535)"
                      className="h-8 px-2 rounded-[4px] border font-mono"
                      style={{
                        backgroundColor: 'var(--surface)',
                        borderColor: 'var(--border)',
                        color: 'var(--text)',
                      }}
                    />
                    <input
                      type="number"
                      min={1}
                      max={120}
                      value={shareDuration}
                      onChange={(e) => setShareDuration(e.target.value)}
                      placeholder="Minutes (1-120)"
                      className="h-8 px-2 rounded-[4px] border font-mono"
                      style={{
                        backgroundColor: 'var(--surface)',
                        borderColor: 'var(--border)',
                        color: 'var(--text)',
                      }}
                    />
                    <input
                      type="text"
                      value={shareLabel}
                      onChange={(e) => setShareLabel(e.target.value)}
                      placeholder="Label (e.g. Vite preview)"
                      className="h-8 px-2 rounded-[4px] border"
                      style={{
                        backgroundColor: 'var(--surface)',
                        borderColor: 'var(--border)',
                        color: 'var(--text)',
                      }}
                    />
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={!shareTargetId}
                      onClick={() => {
                        onRequestLocalhostShare({
                          targetId: shareTargetId,
                          port: Number(sharePort),
                          durationMinutes: Number(shareDuration),
                          label: shareLabel,
                        });
                        onBack();
                      }}
                      className="px-3 py-1.5 text-xs font-semibold rounded-[4px] cursor-pointer disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--accent-fill)',
                        color: 'var(--accent-on-fill)',
                      }}
                    >
                      Send share request
                    </button>
                  </div>
                </div>
              )}
          </section>
        )}

        {/* Key Epochs & Export */}
        <section className="pt-5 border-t space-y-3" style={{ borderColor: 'var(--border)' }}>
          <h2 className="text-base font-semibold m-0">Key epochs & export</h2>
          <div className="space-y-1.5">
            {epochs.map((ep) => (
              <div
                key={ep.epoch}
                className="flex items-center justify-between text-xs font-mono px-3 py-2 rounded-[4px] border"
                style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}
              >
                <span className="inline-flex items-center gap-2">
                  <KeyRound className="w-3.5 h-3.5" style={{ color: 'var(--accent-text)' }} />
                  <span>Epoch {ep.epoch}</span>
                </span>
                <span style={{ color: 'var(--muted)' }}>
                  {ep.epoch === room.currentEpoch
                    ? 'Active AES-256-GCM key'
                    : 'Retained for pre-rotation history'}
                </span>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="button"
              onClick={handleExportArchive}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export signed room archive</span>
            </button>
            <button
              type="button"
              onClick={onToggleMute}
              className="px-3 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              {room.muted ? 'Unmute room notifications' : 'Mute room notifications'}
            </button>
            {!isOwner && onRequestEpochCatchUp && (
              <button
                type="button"
                onClick={onRequestEpochCatchUp}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Request missed epoch catch-up</span>
              </button>
            )}
          </div>

          {isOwner && (
            <div
              className="p-3.5 rounded-[4px] border space-y-2 mt-2"
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold">
                    Emergency room re-key (Epoch {room.currentEpoch} → Epoch {room.currentEpoch + 1})
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                    Generates a fresh AES-256-GCM room key and join code immediately, excludes removed members, and invalidates prior-epoch sends.
                  </div>
                </div>
                {confirmRekey ? (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        onEmergencyRekey();
                        setConfirmRekey(false);
                      }}
                      className="px-3 py-1.5 text-xs font-semibold rounded-[4px] cursor-pointer"
                      style={{ backgroundColor: 'var(--danger)', color: '#fff' }}
                    >
                      Confirm emergency re-key
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmRekey(false)}
                      className="px-2.5 py-1.5 text-xs rounded-[4px] cursor-pointer"
                      style={{ color: 'var(--muted)' }}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmRekey(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer shrink-0"
                    style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                  >
                    <ShieldAlert className="w-3.5 h-3.5" />
                    <span>Emergency re-key</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </section>

        {/* Leave Room */}
        <section className="pt-5 border-t space-y-3" style={{ borderColor: 'var(--border)' }}>
          <h2 className="text-base font-semibold m-0">Leave room</h2>
          <label className="flex items-center gap-2 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={eraseOnLeave}
              onChange={(e) => setEraseOnLeave(e.target.checked)}
            />
            <span>Erase local room history and FTS5 index entries from this device</span>
          </label>
          <button
            type="button"
            onClick={() => onLeaveRoom(eraseOnLeave)}
            className="px-4 py-2 text-xs font-semibold rounded-[4px] border cursor-pointer"
            style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
          >
            Leave {room.name}
          </button>
        </section>
      </div>
    </div>
  );
}
