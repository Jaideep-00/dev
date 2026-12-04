import { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileCode2,
  ShieldCheck,
  Pin,
  RotateCw,
  AlertTriangle,
  X,
} from 'lucide-react';
import { formatHlcTime } from '../engine/clock';
import { MAX_AUTO_RETRY_ATTEMPTS } from '../engine/delivery';
import type { TransferProgressView } from '../engine/fileTransfer';
import { formatBytes } from '../engine/safety';
import type { Message } from '../engine/types';

interface MessageLineProps {
  msg: Message;
  isSelf: boolean;
  showDelivery: boolean;
  totalActive: number;
  hasGapBefore: boolean;
  highlightQuery?: string;
  transferProgress?: TransferProgressView | null;
  canReviewLab?: boolean;
  labSubmissionStatus?: 'submitted' | 'reviewed';
  onFetchFile: (msg: Message) => void;
  onCancelFile?: (msg: Message) => void;
  onResumeFile?: (msg: Message) => void;
  onRetryMessage?: (msg: Message) => void;
  onReviewLabSubmission?: (msg: Message) => void;
  isPinnedTask: boolean;
  onTogglePinnedTask: () => void;
  isPinnedMessage: boolean;
  onTogglePinnedMessage: () => void;
}

function renderHighlightedText(text: string, query?: string) {
  if (!query || !query.trim()) return text;
  const escaped = query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
  return parts.map((part, idx) =>
    part.toLowerCase() === query.trim().toLowerCase() ? (
      <mark
        key={idx}
        className="px-0.5 rounded-[2px]"
        style={{ backgroundColor: 'var(--accent-fill)', color: 'var(--accent-on-fill)' }}
      >
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

export function MessageLine({
  msg,
  isSelf,
  showDelivery,
  totalActive,
  hasGapBefore,
  highlightQuery,
  transferProgress = null,
  canReviewLab = false,
  labSubmissionStatus,
  onFetchFile,
  onCancelFile,
  onResumeFile,
  onRetryMessage,
  onReviewLabSubmission,
  isPinnedTask,
  onTogglePinnedTask,
  isPinnedMessage,
  onTogglePinnedMessage,
}: MessageLineProps) {
  const [copied, setCopied] = useState(false);
  const [inspectOpen, setInspectOpen] = useState(false);

  const isSystem =
    msg.kind.type === 'system_join' ||
    msg.kind.type === 'system_removal' ||
    msg.kind.type === 'system_code_reset';

  async function handleCopyCode() {
    try {
      await navigator.clipboard.writeText(msg.body);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // clipboard blocked in sandbox fallback
    }
  }

  return (
    <div>
      {hasGapBefore && (
        <div
          role="status"
          className="mx-4 my-1.5 px-3 py-1.5 text-xs rounded-[4px] border flex items-center justify-between gap-2"
          style={{
            backgroundColor: 'var(--surface)',
            borderColor: 'var(--warning)',
            color: 'var(--warning)',
          }}
        >
          <span>
            Waiting for earlier messages from {msg.authorName} (sequence gap detected; requesting via Want)…
          </span>
          <span className="font-mono text-[11px] shrink-0">seq #{msg.sequence}</span>
        </div>
      )}

      <article
        id={`message-${msg.id}`}
        className="group grid grid-cols-[52px_124px_1fr] gap-2 px-4 py-1.5 items-baseline transition-colors duration-100 hover:bg-[var(--surface)]"
      >
        <button
          type="button"
          onClick={() => setInspectOpen((v) => !v)}
          title="Inspect cryptographic envelope (HLC, epoch, signature)"
          className="font-mono text-xs text-left tabular-nums cursor-pointer hover:underline"
          style={{ color: 'var(--muted)' }}
        >
          {formatHlcTime(msg.hlc)}
        </button>

        <span
          className="font-semibold truncate text-[14px]"
          style={{
            color: isSystem
              ? 'var(--muted)'
              : isSelf
                ? 'var(--accent-text)'
                : 'var(--text)',
          }}
          title={`${msg.authorName} (${msg.authorId.slice(0, 8)})`}
        >
          {isSystem ? 'system' : msg.authorName}
        </span>

        <div className="min-w-0">
          {!isSystem && (
            <div className="flex justify-end mb-0.5">
              <button
                type="button"
                onClick={onTogglePinnedTask}
                title={isPinnedTask ? 'Remove pinned task' : 'Pin as project task'}
                aria-pressed={isPinnedTask}
                className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border cursor-pointer opacity-70 hover:opacity-100"
                style={{
                  borderColor: isPinnedTask ? 'var(--accent-fill)' : 'var(--border)',
                  color: isPinnedTask ? 'var(--accent-text)' : 'var(--muted)',
                }}>
                <Pin className="w-3 h-3" />
                {isPinnedTask ? 'Task pinned' : 'Pin task'}
              </button>
              <button
                type="button"
                onClick={onTogglePinnedMessage}
                title={isPinnedMessage ? 'Unpin message' : 'Pin message'}
                aria-pressed={isPinnedMessage}
                className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border cursor-pointer opacity-70 hover:opacity-100"
                style={{
                  borderColor: isPinnedMessage ? 'var(--accent-fill)' : 'var(--border)',
                  color: isPinnedMessage ? 'var(--accent-text)' : 'var(--muted)',
                }}
              >
                <Pin className="w-3 h-3" />
                {isPinnedMessage ? 'Pinned' : 'Pin message'}
              </button>
            </div>
          )}
          {msg.kind.type === 'code' ? (
            <div
              className="my-0.5 rounded-[4px] border overflow-hidden"
              style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
            >
              <div
                className="flex items-center justify-between px-3 py-1 border-b text-xs font-mono"
                style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
              >
                <span className="inline-flex items-center gap-1.5">
                  <FileCode2 className="w-3.5 h-3.5" />
                  <span>{msg.kind.language || 'plaintext'}</span>
                  <span style={{ opacity: 0.7 }}>
                    · {msg.body.split('\n').length} line{msg.body.split('\n').length === 1 ? '' : 's'}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={handleCopyCode}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[4px] hover:bg-[var(--raised)] transition-colors cursor-pointer"
                  style={{ color: copied ? 'var(--success)' : 'var(--text)' }}
                >
                  {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copied ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              <pre className="m-0 p-2.5 overflow-x-auto text-[13px] leading-[19px] font-mono">
                <code>
                  {msg.body.split('\n').map((line, i) => (
                    <div key={i} className="table-row">
                      <span
                        className="table-cell pr-3 select-none text-right tabular-nums"
                        style={{ color: 'var(--muted)', minWidth: '28px' }}
                      >
                        {i + 1}
                      </span>
                      <span className="table-cell whitespace-pre">
                        {renderHighlightedText(line, highlightQuery)}
                      </span>
                    </div>
                  ))}
                </code>
              </pre>
            </div>
          ) : msg.kind.type === 'file_offer' ? (
            <div className="space-y-1.5">
              {msg.body && (
                <p className="m-0 whitespace-pre-wrap break-words">
                  {renderHighlightedText(msg.body, highlightQuery)}
                </p>
              )}
              <div
                className="flex flex-col gap-2 px-3 py-2.5 rounded-[4px] border max-w-md"
                style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-mono text-[13px] font-semibold truncate flex items-center gap-2">
                      <span>{msg.kind.name}</span>
                      {msg.kind.isPatch && (
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded border font-sans"
                          style={{ borderColor: 'var(--warning)', color: 'var(--warning)' }}
                        >
                          Git patch · inspect only
                        </span>
                      )}
                    </div>
                    <div className="text-xs tabular-nums" style={{ color: 'var(--muted)' }}>
                      {formatBytes(msg.kind.size)}
                      {msg.kind.mimeType ? ` · ${msg.kind.mimeType}` : ''} · SHA-256{' '}
                      {msg.kind.hash.slice(0, 12)} ·{' '}
                      {msg.kind.state === 'stored' || transferProgress?.status === 'completed'
                        ? 'SHA-256 verified (never auto-opened)'
                        : transferProgress?.status === 'transferring'
                          ? `Receiving chunks (${transferProgress.chunksCompleted}/${transferProgress.totalChunks})…`
                          : transferProgress?.status === 'paused'
                            ? `Paused (${transferProgress.chunksCompleted}/${transferProgress.totalChunks} chunks)`
                            : transferProgress?.status === 'verifying'
                              ? 'Verifying SHA-256 digest…'
                              : transferProgress?.status === 'cancelled'
                                ? 'Transfer cancelled'
                                : transferProgress?.status === 'failed'
                                  ? `Failed: ${transferProgress.error ?? 'verification error'}`
                                  : msg.kind.state === 'fetching'
                                    ? 'Transferring encrypted chunks…'
                                    : isSelf
                                      ? `Offered (${msg.kind.totalChunks ?? 1} encrypted chunks)`
                                      : 'Awaiting your acceptance (never auto-opened)'}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {(msg.kind.state === 'stored' ||
                      transferProgress?.status === 'completed') && (
                      <button
                        type="button"
                        onClick={() => onFetchFile(msg)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-[4px] cursor-pointer"
                        style={{
                          backgroundColor: 'var(--accent-fill)',
                          color: 'var(--accent-on-fill)',
                        }}
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Save file…</span>
                      </button>
                    )}

                    {!isSelf &&
                      msg.kind.state === 'offered' &&
                      (!transferProgress ||
                        transferProgress.status === 'failed' ||
                        transferProgress.status === 'cancelled') && (
                        <button
                          type="button"
                          onClick={() => onFetchFile(msg)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                          style={{
                            borderColor: 'var(--accent-fill)',
                            backgroundColor: 'var(--raised)',
                            color: 'var(--accent-text)',
                          }}
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>Accept & download</span>
                        </button>
                      )}

                    {!isSelf &&
                      (transferProgress?.status === 'paused' ||
                        (transferProgress?.status === 'failed' && msg.kind.state === 'fetching')) &&
                      onResumeFile && (
                        <button
                          type="button"
                          onClick={() => onResumeFile(msg)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                          style={{
                            borderColor: 'var(--warning)',
                            color: 'var(--warning)',
                            backgroundColor: 'var(--bg)',
                          }}
                        >
                          <RotateCw className="w-3 h-3" />
                          <span>Resume</span>
                        </button>
                      )}

                    {onCancelFile &&
                      ((transferProgress &&
                        (transferProgress.status === 'transferring' ||
                          transferProgress.status === 'paused' ||
                          transferProgress.status === 'offered')) ||
                        msg.kind.state === 'fetching') && (
                        <button
                          type="button"
                          onClick={() => onCancelFile(msg)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                          style={{
                            borderColor: 'var(--danger)',
                            color: 'var(--danger)',
                            backgroundColor: 'var(--bg)',
                          }}
                        >
                          <X className="w-3 h-3" />
                          <span>Cancel</span>
                        </button>
                      )}
                  </div>
                </div>

                {transferProgress &&
                  transferProgress.totalChunks > 0 &&
                  (transferProgress.status === 'transferring' ||
                    transferProgress.status === 'paused' ||
                    transferProgress.status === 'verifying') && (
                    <div className="space-y-1">
                      <div
                        className="w-full h-1.5 rounded overflow-hidden"
                        style={{ backgroundColor: 'var(--bg)' }}
                      >
                        <div
                          className="h-full transition-all duration-150"
                          style={{
                            width: `${Math.min(
                              100,
                              Math.round(
                                (transferProgress.chunksCompleted / transferProgress.totalChunks) *
                                  100,
                              ),
                            )}%`,
                            backgroundColor:
                              transferProgress.status === 'paused'
                                ? 'var(--warning)'
                                : 'var(--accent-fill)',
                          }}
                        />
                      </div>
                      <div
                        className="flex items-center justify-between text-[11px] font-mono tabular-nums"
                        style={{ color: 'var(--muted)' }}
                      >
                        <span>
                          {formatBytes(transferProgress.bytesTransferred)} /{' '}
                          {formatBytes(transferProgress.size)}
                        </span>
                        <span>
                          {Math.min(
                            100,
                            Math.round(
                              (transferProgress.chunksCompleted / transferProgress.totalChunks) * 100,
                            ),
                          )}
                          %
                        </span>
                      </div>
                    </div>
                  )}
              </div>
            </div>
          ) : msg.kind.type === 'lab_announcement' ? (
            <div
              className="my-0.5 p-3 rounded-[4px] border space-y-1"
              style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--accent-fill)' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold" style={{ color: 'var(--accent-text)' }}>
                  Lab announcement · {msg.kind.title}
                </span>
                <span className="font-mono text-[11px]" style={{ color: 'var(--muted)' }}>
                  ID {msg.kind.assignmentId}
                </span>
              </div>
              <div className="whitespace-pre-wrap break-words">
                {renderHighlightedText(msg.body, highlightQuery)}
              </div>
            </div>
          ) : msg.kind.type === 'lab_submission' ? (
            <div
              className="my-0.5 p-3 rounded-[4px] border space-y-1.5"
              style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold">
                  Lab submission · Assignment {msg.kind.assignmentId}
                </span>
                <div className="flex items-center gap-2">
                  <span
                    className="font-mono text-[11px] px-1.5 py-0.5 rounded border"
                    style={{
                      borderColor:
                        (labSubmissionStatus ?? msg.kind.status) === 'reviewed'
                          ? 'var(--success)'
                          : 'var(--info)',
                      color:
                        (labSubmissionStatus ?? msg.kind.status) === 'reviewed'
                          ? 'var(--success)'
                          : 'var(--info)',
                    }}
                  >
                    {labSubmissionStatus ?? msg.kind.status}
                  </span>
                  {canReviewLab &&
                    (labSubmissionStatus ?? msg.kind.status) !== 'reviewed' &&
                    onReviewLabSubmission && (
                      <button
                        type="button"
                        onClick={() => onReviewLabSubmission(msg)}
                        className="px-2 py-0.5 text-[11px] font-semibold rounded-[4px] border cursor-pointer"
                        style={{ borderColor: 'var(--success)', color: 'var(--success)' }}
                      >
                        Mark reviewed
                      </button>
                    )}
                </div>
              </div>
              <div className="whitespace-pre-wrap break-words">
                {renderHighlightedText(msg.body, highlightQuery)}
              </div>
            </div>
          ) : (
            <div
              className={`whitespace-pre-wrap break-words ${isSystem ? 'italic text-[13px]' : ''}`}
              style={{ color: isSystem ? 'var(--muted)' : 'var(--text)' }}
            >
              {renderHighlightedText(msg.body, highlightQuery)}
            </div>
          )}

          {!isSystem && isSelf && msg.deliveryStatus === 'failed' ? (
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
              <span
                className="inline-flex items-center gap-1 font-medium"
                style={{ color: 'var(--danger)' }}
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Failed to send{msg.deliveryError ? `: ${msg.deliveryError}` : ' over LAN'}
                </span>
              </span>
              {onRetryMessage && (
                <button
                  type="button"
                  onClick={() => onRetryMessage(msg)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-semibold rounded-[4px] border cursor-pointer"
                  style={{
                    borderColor: 'var(--danger)',
                    color: 'var(--danger)',
                    backgroundColor: 'var(--surface)',
                  }}
                >
                  <RotateCw className="w-3 h-3" />
                  <span>Retry</span>
                </button>
              )}
            </div>
          ) : !isSystem && isSelf && (msg.deliveryStatus === 'pending' || msg.deliveryStatus === 'sending') ? (
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs tabular-nums" style={{ color: 'var(--warning)' }}>
              <span>
                {msg.deliveryStatus === 'sending'
                  ? 'Sending over LAN…'
                  : msg.retryCount && msg.retryCount > 0
                    ? `Retrying (attempt ${msg.retryCount}/${MAX_AUTO_RETRY_ATTEMPTS})${msg.deliveryError ? ` · ${msg.deliveryError}` : ''}`
                    : 'Pending transmission · queued locally'}
              </span>
              {msg.deliveryStatus === 'pending' && onRetryMessage && (
                <button
                  type="button"
                  onClick={() => onRetryMessage(msg)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded-[4px] border cursor-pointer"
                  style={{
                    borderColor: 'var(--warning)',
                    color: 'var(--warning)',
                    backgroundColor: 'var(--surface)',
                  }}
                >
                  <RotateCw className="w-3 h-3" />
                  <span>Retry now</span>
                </button>
              )}
            </div>
          ) : (
            showDelivery &&
            !isSystem && (
              <div
                className="mt-0.5 text-xs tabular-nums"
                style={{
                  color:
                    msg.deliveryStatus === 'delivered' || msg.deliveredTo > 0
                      ? 'var(--success)'
                      : 'var(--muted)',
                }}
              >
                {msg.deliveryStatus === 'delivered' || msg.deliveredTo > 0
                  ? `Delivered · acknowledged by ${Math.min(msg.deliveredTo, totalActive)} of ${totalActive}`
                  : `Sent to LAN · awaiting recipient ack (0 of ${totalActive})`}
              </div>
            )
          )}

          {inspectOpen && (
            <div
              className="mt-2 p-2.5 rounded-[4px] border font-mono text-[11px] space-y-1"
              style={{
                backgroundColor: 'var(--surface)',
                borderColor: 'var(--border)',
                color: 'var(--muted)',
              }}
            >
              <div className="flex items-center gap-1.5" style={{ color: 'var(--success)' }}>
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>ECDSA P-256 signature verified · AES-256-GCM encrypted</span>
              </div>
              <div>
                epoch: {msg.epoch} · seq: {msg.sequence} · hlc: {msg.hlc.physicalMs}:
                {msg.hlc.logical}
              </div>
              <div className="truncate">author_key: {msg.authorId}</div>
              <div className="truncate">ciphertext: {msg.ciphertextHex.slice(0, 56)}…</div>
              <div className="truncate">signature: {msg.signatureHex.slice(0, 56)}…</div>
            </div>
          )}
        </div>
      </article>
    </div>
  );
}
