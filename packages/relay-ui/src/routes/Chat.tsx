import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  Actions,
  ActionsButton,
  ActionsGroup,
  Navbar,
  NavbarBackLink,
  Page,
} from 'konsta/react';
import { Avatar } from '../components/Avatar';
import { ChallengeCard } from '../components/golf/ChallengeCard';
import { NewChallengeSheet } from '../components/golf/NewChallengeSheet';
import { GifPicker } from '../components/GifPicker';
import { StickerPicker } from '../components/StickerPicker';
import { GroupAvatar } from '../components/GroupAvatar';
import { PingChip } from '../components/PingChip';
import { Receipt } from '../components/Receipt';
import { LockGlyph } from '../components/LockGlyph';
import { TypingDots } from '../components/TypingDots';
import { ApiError, api } from '../lib/api';
import { isStickerUrl } from '../lib/stickers';
import { useStore } from '../lib/store';
import type { UiMessage } from '../lib/types';

// Lazy: emoji-mart's data + UI is ~110 KB gzip. Only fetch when the user
// actually opens the picker.
const EmojiPicker = lazy(() => import('../components/EmojiPicker'));

function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}
function dayLabel(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (dayKey(ts) === dayKey(today.getTime())) return 'Today';
  if (dayKey(ts) === dayKey(yesterday.getTime())) return 'Yesterday';
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

const MAX_TEXTAREA_HEIGHT = 140; // ~6 lines

const REACTION_PALETTE = ['👍', '❤️', '😂', '😯', '😢', '🎉'];

export function Chat() {
  const params = useParams();
  const chatId = decodeURIComponent(params.id ?? '');
  const nav = useNavigate();
  const me = useStore((s) => s.me);
  const chat = useStore((s) => s.chats.find((c) => c.id === chatId));
  const chatState = useStore((s) => s.byChat[chatId]);
  const contacts = useStore((s) => s.contacts);
  const presence = useStore((s) => s.presence);
  const ensureChatState = useStore((s) => s.ensureChatState);
  const subscribeChat = useStore((s) => s.subscribeChat);
  const unsubscribeChat = useStore((s) => s.unsubscribeChat);
  const sendText = useStore((s) => s.sendText);
  const sendPing = useStore((s) => s.sendPing);
  const sendMedia = useStore((s) => s.sendMedia);
  const sendGif = useStore((s) => s.sendGif);
  const sendSticker = useStore((s) => s.sendSticker);
  const sendTyping = useStore((s) => s.sendTyping);
  const markRead = useStore((s) => s.markRead);
  const recall = useStore((s) => s.recall);
  const edit = useStore((s) => s.edit);
  const react = useStore((s) => s.react);

  const loadChatHistory = useStore((s) => s.loadChatHistory);
  const loadChats = useStore((s) => s.loadChats);
  const chats = useStore((s) => s.chats);

  const [input, setInput] = useState('');
  const [editing, setEditing] = useState<UiMessage | null>(null);
  const [replyingTo, setReplyingTo] = useState<UiMessage | null>(null);
  const [actionsFor, setActionsFor] = useState<UiMessage | null>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sentTypingRef = useRef(false);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [gifOpen, setGifOpen] = useState(false);
  const [stickerOpen, setStickerOpen] = useState(false);
  // Golf challenge from the chat (1:1 only): opens the shared NewChallengeSheet
  // targeting the peer — no opponent picker since we're already talking to them.
  const [golfOpen, setGolfOpen] = useState(false);

  function insertEmoji(emoji: string) {
    const ta = taRef.current;
    // No textarea yet, or picker is open and we want to keep the keyboard
    // dismissed: just append at the end.
    if (!ta || emojiOpen) {
      setInput((prev) => prev + emoji);
      return;
    }
    const start = ta.selectionStart ?? input.length;
    const end = ta.selectionEnd ?? input.length;
    const next = input.slice(0, start) + emoji + input.slice(end);
    setInput(next);
    requestAnimationFrame(() => {
      const pos = start + emoji.length;
      ta.focus();
      ta.setSelectionRange(pos, pos);
    });
  }

  useEffect(() => {
    ensureChatState(chatId);
    loadChatHistory(chatId).catch(() => undefined);
    subscribeChat(chatId);
    return () => unsubscribeChat(chatId);
  }, [chatId, ensureChatState, loadChatHistory, subscribeChat, unsubscribeChat]);

  useEffect(() => {
    if (chats.length === 0) loadChats().catch(() => undefined);
  }, [chats.length, loadChats]);

  const submitRef = useRef(() => undefined as void);

  // Enter (no shift) submits; Shift+Enter inserts a newline.
  useEffect(() => {
    const textarea = taRef.current;
    if (!textarea) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submitRef.current();
      }
    };
    textarea.addEventListener('keydown', onKey);
    return () => textarea.removeEventListener('keydown', onKey);
  });

  // Auto-grow the textarea up to MAX_TEXTAREA_HEIGHT. Konsta defaults to a
  // fixed h-8, which truncates multi-line input.
  useEffect(() => {
    const textarea = taRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    const next = Math.min(textarea.scrollHeight, MAX_TEXTAREA_HEIGHT);
    textarea.style.height = `${next}px`;
    textarea.style.overflowY = textarea.scrollHeight > MAX_TEXTAREA_HEIGHT ? 'auto' : 'hidden';
  }, [input]);

  const messages = chatState?.messages ?? [];

  useEffect(() => {
    if (!me) return;
    const unread = messages
      .filter((m) => m.from !== me.id && !m.read && !m.deletedAt && m.id && !m.tempId)
      .map((m) => m.id);
    if (unread.length > 0) markRead(chatId, unread);
  }, [messages, chatId, me, markRead]);

  // Auto-scroll to the most recent message when:
  //   - the chat first mounts / route changes
  //   - a new message arrives or one is sent
  //   - someone starts/stops typing (so the dots stay visible)
  // The bottom sentinel + scrollIntoView lets the browser pick the right
  // ancestor (Konsta Page is the actual scroll container, so writing to
  // scrollTop on an arbitrary inner div didn't work). Two RAFs so layout
  // and image loads have a chance to settle before we measure.
  useEffect(() => {
    let cancelled = false;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (cancelled) return;
        bottomRef.current?.scrollIntoView({ block: 'end' });
      });
    });
    return () => {
      cancelled = true;
    };
  }, [chatId, messages.length, JSON.stringify(chatState?.typing ?? {})]);

  // Keep the most recent message on screen when the soft keyboard opens
  // or closes. Without this, the visualViewport shrinks under the chat
  // body and the bottom messages slide above the fold (or behind the
  // keyboard). Also handle textarea focus directly — iOS Safari often
  // fires focus before any visualViewport event.
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const ta = taRef.current;
    let raf = 0;
    const scrollSoon = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        bottomRef.current?.scrollIntoView({ block: 'end' });
      });
    };
    const onFocus = () => {
      // Wait for the keyboard to animate in before measuring.
      setTimeout(scrollSoon, 250);
    };
    vv?.addEventListener('resize', scrollSoon);
    vv?.addEventListener('scroll', scrollSoon);
    ta?.addEventListener('focus', onFocus);
    return () => {
      cancelAnimationFrame(raf);
      vv?.removeEventListener('resize', scrollSoon);
      vv?.removeEventListener('scroll', scrollSoon);
      ta?.removeEventListener('focus', onFocus);
    };
  }, []);

  const isGroup = chat?.type === 'group';
  const peerOnline = chat?.peer ? presence[chat.peer.id]?.online ?? false : false;

  const typingNames = useMemo(() => {
    if (!chatState || !me) return [];
    return Object.entries(chatState.typing)
      .filter(([uid, on]) => on && uid !== me.id)
      .map(([uid]) => (uid === chat?.peer?.id ? chat.peer.displayName : 'Someone'));
  }, [chatState, me, chat]);

  function submit() {
    const text = input.trim();
    if (!text) return;
    if (editing) {
      edit(editing.id, text);
      setEditing(null);
    } else {
      sendText(chatId, text, replyingTo?.id);
      setReplyingTo(null);
    }
    setInput('');
    if (sentTypingRef.current) {
      sendTyping(chatId, false);
      sentTypingRef.current = false;
    }
  }
  submitRef.current = submit;

  async function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploadError(null);
    setUploading(true);
    try {
      const result = await api.uploadMedia(file);
      const caption = input.trim();
      sendMedia(chatId, result.key, result.url, caption || undefined, replyingTo?.id);
      setInput('');
      setReplyingTo(null);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'too_large') setUploadError('Files up to 10 MB.');
        else if (err.code === 'bad_type') setUploadError('Use JPEG, PNG, WebP, GIF, MP4, WebM, or MOV.');
        else setUploadError(err.code);
      } else setUploadError('Upload failed');
    } finally {
      setUploading(false);
    }
  }

  function isVideoKey(key: string | null | undefined): boolean {
    if (!key) return false;
    return /\.(mp4|webm|mov)$/i.test(key);
  }

  function onInputChange(v: string) {
    setInput(v);
    if (!sentTypingRef.current && v.length > 0) {
      sendTyping(chatId, true);
      sentTypingRef.current = true;
    }
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => {
      if (sentTypingRef.current) {
        sendTyping(chatId, false);
        sentTypingRef.current = false;
      }
    }, 2500);
  }

  // Single-column stacked bubbles: every message in chronological order,
  // each bubble colored by sender. No left/right alignment.
  const stacked: React.ReactNode[] = [];
  // One-time thread notice at the very top: message bodies are encrypted at
  // rest (not end-to-end). Styled like the date separator but as a subtle
  // pill.
  stacked.push(
    <div key="encrypted-banner" className="flex justify-center py-2">
      <span
        className="text-[11px] inline-flex items-center gap-1.5"
        style={{
          color: 'var(--text-dim)',
          background: 'color-mix(in srgb, var(--text-dim) 12%, transparent)',
          padding: '6px 12px',
          borderRadius: 999,
        }}
      >
        <LockGlyph size={11} />
        Messages in this chat are encrypted
      </span>
    </div>,
  );
  let lastDay = '';
  for (const m of messages) {
    const k = dayKey(m.ts);
    if (k !== lastDay) {
      stacked.push(
        <div
          key={`day-${k}`}
          className="text-center text-xs font-medium py-2"
          style={{ color: 'var(--text-dim)' }}
        >
          {dayLabel(m.ts)}
        </div>,
      );
      lastDay = k;
    }
    const mine = m.from === me?.id;
    const recalled = !!m.deletedAt;
    const isPing = m.type === 'ping';
    // Stickers ride the type='image' rail; isStickerUrl() looks at the
    // mediaUrl path (/stickers/*.svg on the PWA origin). We do this
    // here rather than introducing a 'sticker' message type so the wire
    // protocol and DB CHECK constraint stay simple.
    const isSticker = isStickerUrl(m.mediaUrl);
    // GIFs from Giphy carry only mediaUrl (no R2 key) — fall back to
    // mediaUrl alone so the bubble renders the external GIF. Stickers
    // have their own render branch below and skip the media bubble
    // entirely.
    const hasMedia = !isSticker && ((!!m.mediaKey && !!m.mediaUrl) || !!m.mediaUrl);
    // Resolve sender identity in priority order: (1) my own profile
    // for outgoing messages; (2) the server-denormalized senderName/
    // senderAvatarUrl on the message (set by GET /chats/:id/messages
    // for historical fetches); (3) the 1to1 peer if it matches;
    // (4) a contacts-table lookup, which catches live WS messages in
    // groups where the sender doesn't ride on the chat.peer field;
    // (5) a generic "Member" fallback so we never render the raw user
    // id slice as the headline name.
    let senderName: string;
    let senderAvatarSrc: string | null;
    if (mine) {
      senderName = me?.displayName ?? 'Me';
      senderAvatarSrc = me?.avatarUrl ?? null;
    } else if (m.senderName) {
      senderName = m.senderName;
      senderAvatarSrc = m.senderAvatarUrl ?? null;
    } else if (chat?.peer?.id === m.from) {
      senderName = chat.peer.displayName;
      senderAvatarSrc = chat.peer.avatarUrl ?? null;
    } else {
      const fromContacts = contacts.find((c) => c.id === m.from);
      if (fromContacts) {
        senderName = fromContacts.alias ?? fromContacts.displayName;
        senderAvatarSrc = fromContacts.avatarUrl ?? null;
      } else {
        senderName = `Member ${m.from.slice(0, 4)}`;
        senderAvatarSrc = null;
      }
    }

    const bg = recalled
      ? 'transparent'
      : isPing || isSticker
        ? 'transparent'
        : mine
          ? 'var(--accent)'
          : 'var(--bubble-them)';
    const fg = mine && !recalled && !isPing && !isSticker ? 'var(--accent-ink)' : 'var(--text)';
    const metaColor =
      mine && !recalled && !isPing && !isSticker
        ? 'color-mix(in srgb, var(--accent-ink) 85%, transparent)'
        : 'var(--text-dim)';

    stacked.push(
      <div
        key={m.id}
        className="fade-in"
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          gap: 8,
          alignSelf: 'stretch',
        }}
      >
        <Avatar src={senderAvatarSrc} name={senderName} size={28} />
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: 4,
            minWidth: 0,
            flex: '1 1 auto',
          }}
        >
        <div
          onClick={() => {
            if (!recalled && !isPing) setActionsFor(m);
          }}
          // bubble-own / bubble-them classes are no-ops in modern
          // and classic; in beta mode html.beta selectors in
          // global.css override `background:` with a gradient + add
          // an inset highlight (see PR adding beta mode). Skipped
          // for transparent-bg states (ping, sticker, recalled).
          className={
            !recalled && !isPing && !isSticker
              ? mine
                ? 'bubble-own'
                : 'bubble-them'
              : undefined
          }
          style={{
            maxWidth: 'calc(100% - 44px)',
            background: bg,
            color: fg,
            borderRadius: 16,
            padding: isPing ? 6 : isSticker ? 0 : hasMedia ? 4 : '10px 14px',
            border: recalled ? '1px dashed var(--text-dim)' : 'none',
            opacity: m.pending ? 0.7 : 1,
            cursor: !recalled && !isPing ? 'pointer' : 'default',
            overflow: 'hidden',
          }}
        >
          {isGroup && !mine && !recalled ? (
            <div
              className="text-[12px] font-semibold mb-1 px-2 pt-1"
              style={{ color: 'var(--accent-text)' }}
            >
              {senderName}
            </div>
          ) : null}

          {m.replyTo && !recalled ? (
            <div
              style={{
                marginBottom: 6,
                paddingLeft: 8,
                borderLeft: `3px solid ${mine ? 'color-mix(in srgb, var(--accent-ink) 60%, transparent)' : 'var(--accent)'}`,
                opacity: 0.85,
              }}
            >
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  color: mine ? 'color-mix(in srgb, var(--accent-ink) 90%, transparent)' : 'var(--accent-text)',
                }}
              >
                {m.replyTo.from === me?.id ? 'You' : m.replyTo.fromName}
              </div>
              <div
                style={{
                  fontSize: 12,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  color: mine ? 'color-mix(in srgb, var(--accent-ink) 85%, transparent)' : 'var(--text-dim)',
                }}
              >
                {m.replyTo.preview}
              </div>
            </div>
          ) : null}

          {recalled ? (
            <em style={{ color: 'var(--text-dim)' }}>Message recalled</em>
          ) : isPing ? (
            <div className="flex justify-center py-1">
              <PingChip />
            </div>
          ) : isSticker ? (
            <img
              src={m.mediaUrl ?? undefined}
              alt=""
              draggable={false}
              style={{
                display: 'block',
                width: 140,
                height: 140,
                objectFit: 'contain',
              }}
            />
          ) : hasMedia ? (
            <div>
              {isVideoKey(m.mediaKey) ? (
                <video
                  src={m.mediaUrl ?? undefined}
                  controls
                  playsInline
                  style={{
                    display: 'block',
                    width: '100%',
                    maxHeight: 360,
                    borderRadius: 12,
                    background: '#000',
                  }}
                />
              ) : (
                <a href={m.mediaUrl ?? undefined} target="_blank" rel="noreferrer">
                  <img
                    src={m.mediaUrl ?? undefined}
                    alt=""
                    onError={(e) => {
                      // Fall back to a "media unavailable" placeholder so the
                      // bubble doesn't look broken.
                      const img = e.currentTarget;
                      img.style.display = 'none';
                      const sib = img.nextElementSibling as HTMLElement | null;
                      if (sib) sib.style.display = 'block';
                    }}
                    style={{
                      display: 'block',
                      maxWidth: '100%',
                      maxHeight: 360,
                      borderRadius: 12,
                      objectFit: 'cover',
                    }}
                  />
                  <span
                    style={{
                      display: 'none',
                      padding: '24px 14px',
                      textAlign: 'center',
                      color: 'var(--text-dim)',
                      fontStyle: 'italic',
                    }}
                  >
                    Image unavailable
                  </span>
                </a>
              )}
              {m.body ? (
                <div
                  style={{
                    padding: '6px 10px 2px',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    lineHeight: 1.35,
                  }}
                >
                  {m.body}
                </div>
              ) : null}
            </div>
          ) : m.type === 'image' ? (
            // Message was an image-type but lost its mediaKey/Url — render a
            // visible placeholder instead of an empty bubble.
            <div
              style={{
                padding: '20px 16px',
                textAlign: 'center',
                color: 'var(--text-dim)',
                fontStyle: 'italic',
              }}
            >
              Image unavailable
            </div>
          ) : m.body?.startsWith('relay://challenge/') ? (
            // A golf friend-challenge rides the plain text rail as
            // `relay://challenge/<id>`; render it as a live card instead of
            // the raw URL so the round can be played straight from the bubble.
            <ChallengeCard id={m.body.slice('relay://challenge/'.length)} />
          ) : (
            <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.35 }}>
              {m.body}
            </div>
          )}

          <div
            className="text-[11px] mt-1 flex items-center gap-1.5"
            style={{
              color: metaColor,
              justifyContent: 'flex-end',
              paddingRight: hasMedia ? 10 : 0,
              paddingBottom: hasMedia ? 4 : 0,
              paddingLeft: hasMedia ? 10 : 0,
            }}
          >
            {m.encrypted && !recalled && !isPing ? (
              <span className="inline-flex items-center">
                <LockGlyph size={11} />
              </span>
            ) : null}
            <span>{formatTime(m.ts)}</span>
            {m.editedAt && !recalled ? <span>· edited</span> : null}
            {mine && !recalled ? (
              <Receipt
                delivered={m.delivered}
                read={m.read}
                deliveredCount={m.deliveredCount}
                readCount={m.readCount}
                totalRecipients={m.totalRecipients}
                onAccent={!isPing && !isSticker}
              />
            ) : null}
          </div>
        </div>
        {m.reactions && m.reactions.length > 0 ? (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 4,
              // Pull the chips up so they overlap the bubble's bottom edge
              // (canonical iMessage / Material chip style — the reaction
              // visually "tags" the bubble instead of starting a new row).
              marginTop: -10,
              // Constrain to the bubble's own width so a long reaction
              // strip can't escape the bubble's right edge.
              maxWidth: 'calc(100% - 44px)',
              paddingLeft: 4,
              position: 'relative',
              zIndex: 1,
            }}
          >
            {m.reactions.map((r) => (
              <button
                key={r.emoji}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  react(m.id, r.emoji);
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  background: r.mine
                    ? 'var(--accent)'
                    : 'var(--bubble-them, #E5E5EA)',
                  color: r.mine ? 'var(--accent-ink)' : 'var(--text)',
                  borderRadius: 999,
                  padding: '2px 8px',
                  fontSize: 12,
                  fontWeight: 600,
                  lineHeight: 1.2,
                  // Soft drop shadow + halo lifts the chip off the
                  // bubble it overlaps in both light and dark modes.
                  boxShadow:
                    '0 0 0 2px var(--page-bg, transparent), 0 1px 3px rgba(0,0,0,0.18)',
                }}
              >
                <span>{r.emoji}</span>
                {r.count > 1 ? <span>{r.count}</span> : null}
              </button>
            ))}
          </div>
        ) : null}
        </div>
      </div>,
    );
  }

  return (
    <Page>
      <Navbar
        // Force fixed positioning so the navbar stays pinned during scroll
        // even when iOS Safari's URL bar collapses (which changes the Page
        // scroll-container height and breaks sticky-top in some cases).
        // bgClassName is used for the inner toolbar background so the
        // translucent style still works.
        className="!fixed !top-0 !left-0 !right-0 !z-30"
        title={
          <Link
            to={
              isGroup
                ? `/groups/${encodeURIComponent(chatId)}`
                : chat?.peer
                  ? `/contacts/${encodeURIComponent(chat.peer.id)}`
                  : '#'
            }
            className="flex items-center gap-2"
            style={{ textDecoration: 'none' }}
          >
            {isGroup ? (
              <GroupAvatar subject={chat?.subject ?? 'Group'} src={chat?.avatarUrl} size={28} />
            ) : (
              <Avatar
                src={chat?.peer?.avatarUrl ?? null}
                name={chat?.peer?.displayName ?? chat?.subject ?? 'Chat'}
                size={28}
                online={peerOnline}
              />
            )}
            <span className="flex flex-col leading-tight">
              <span className="text-base font-semibold" style={{ color: 'var(--text, #000)' }}>
                {isGroup ? chat?.subject : chat?.peer?.displayName ?? 'Chat'}
              </span>
              <span
                className="text-[11px] flex items-center gap-1 min-w-0"
                style={{ color: 'var(--text-dim)' }}
              >
                <LockGlyph size={10} />
                <span className="shrink-0">Encrypted</span>
                <span className="shrink-0">·</span>
                <span className="truncate">
                  {isGroup
                    ? `${chat?.memberCount ?? '–'} members`
                    : chat?.peer?.statusMessage?.trim() ||
                      (peerOnline ? 'online' : chat?.peer?.pin ?? '')}
                </span>
              </span>
            </span>
          </Link>
        }
        left={<NavbarBackLink text="Chats" onClick={() => nav('/chats')} />}
      />

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          // Top pad clears the fixed Navbar (44 px iOS toolbar + notch /
          // status-bar safe area). Bottom pad clears the fixed Messagebar
          // (~64 px) and the home-bar safe area.
          padding:
            'calc(56px + env(safe-area-inset-top, 0px)) 16px ' +
            'calc(96px + env(safe-area-inset-bottom, 0px))',
        }}
      >
        {stacked}
        {typingNames.length > 0 ? <TypingDots name={typingNames[0]} /> : null}
        {uploadError ? (
          <div className="text-xs text-center" style={{ color: 'var(--danger)' }}>
            {uploadError}
          </div>
        ) : null}
        {/* Sentinel scroll target — kept directly below the last message
            so scrollIntoView always lands on the most recent thing. The
            scroll-margin-bottom reserves room for the fixed Messagebar
            so scrollIntoView({ block: 'end' }) doesn't park the bottom
            under the bar. */}
        <div
          ref={bottomRef}
          aria-hidden="true"
          style={{
            scrollMarginBottom: 'calc(96px + env(safe-area-inset-bottom, 0px))',
          }}
        />
      </div>

      {emojiOpen ? (
        <Suspense fallback={null}>
          <EmojiPicker
            open={emojiOpen}
            onSelect={(e) => {
              insertEmoji(e);
              setEmojiOpen(false);
            }}
          />
        </Suspense>
      ) : null}

      {replyingTo ? (
        <div
          style={{
            position: 'fixed',
            left: 0,
            right: 0,
            bottom: 'calc(64px + env(safe-area-inset-bottom, 0px))',
            zIndex: 20,
            background: 'var(--bubble-them, #E5E5EA)',
            borderTop: '1px solid var(--separator, rgba(0,0,0,0.08))',
            padding: '8px 14px',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <div
            style={{
              width: 3,
              alignSelf: 'stretch',
              background: 'var(--accent)',
              borderRadius: 2,
            }}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: 'var(--accent-text)',
              }}
            >
              Replying to{' '}
              {replyingTo.from === me?.id ? 'yourself' : chat?.peer?.displayName ?? 'them'}
            </div>
            <div
              style={{
                fontSize: 13,
                color: 'var(--text-dim)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {replyingTo.type === 'ping'
                ? 'PING!!'
                : replyingTo.body
                  ? replyingTo.body
                  : replyingTo.mediaKey
                    ? '📷 Photo'
                    : ''}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setReplyingTo(null)}
            aria-label="Cancel reply"
            style={{
              padding: 6,
              color: 'var(--text-dim)',
              fontSize: 18,
              lineHeight: 1,
            }}
          >
            ×
          </button>
        </div>
      ) : null}

      {/* Composer. Layout mirrors mainstream messengers (iMessage /
          WhatsApp / Telegram): one rounded capsule for the text with
          media-insert actions inline on its right, a single attach
          button outside-left, and a single circular primary button
          outside-right. The primary swaps by state — ⚡ PING when the
          field is empty, Send (paper plane) once you type — so we keep
          all five actions without crowding the bar. Fixed to the
          bottom; the message list reserves bottom padding to clear it. */}
      <div className="composer">
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          aria-label="Attach photo or video"
          disabled={uploading}
          className="composer-btn"
        >
          {uploading ? (
            <span style={{ fontSize: 14 }}>…</span>
          ) : (
            <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
              <path
                d="M21 12.5l-9 9a5 5 0 0 1-7-7l9-9a3 3 0 0 1 4 4l-9 9a1 1 0 0 1-2-2l8-8"
                stroke="currentColor"
                strokeWidth="1.8"
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
        </button>

        {/* Golf challenge — 1:1 chats only (no opponent picker: the peer IS
            the opponent). Hidden in groups, where there's no single peer. */}
        {!isGroup && chat?.peer ? (
          <button
            type="button"
            onClick={() => setGolfOpen(true)}
            aria-label="Challenge to golf"
            className="composer-btn"
          >
            <span style={{ fontSize: 20, lineHeight: 1 }} aria-hidden="true">
              ⛳
            </span>
          </button>
        ) : null}

        <div className="composer-capsule">
          <textarea
            ref={taRef}
            rows={1}
            className="composer-input"
            placeholder={editing ? 'Edit message' : 'Message'}
            value={input}
            onChange={(e) => onInputChange(e.target.value)}
          />
          <button
            type="button"
            onClick={() => {
              taRef.current?.blur();
              setGifOpen(true);
            }}
            aria-label="Send a GIF"
            className="composer-inl composer-inl-gif"
          >
            GIF
          </button>
          <button
            type="button"
            onClick={() => {
              taRef.current?.blur();
              setStickerOpen(true);
            }}
            aria-label="Send a sticker"
            className="composer-inl"
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <path
                d="M20 4H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h10l6-6V5a1 1 0 0 0-1-1Zm-6 16v-5a1 1 0 0 1 1-1h5"
                stroke="currentColor"
                strokeWidth="1.8"
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>

        {input.trim() ? (
          <button
            type="button"
            onClick={submit}
            aria-label="Send"
            className="composer-send"
          >
            {/* Paper plane, point at top-right — iOS Messages convention. */}
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
              <path
                d="M3 11.5 21 3l-5.5 18-3.5-8-8-1.5Z"
                fill="currentColor"
                stroke="currentColor"
                strokeWidth="1.2"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => sendPing(chatId)}
            aria-label="Send PING"
            className="composer-send composer-send-ping"
          >
            <span style={{ fontSize: 18, lineHeight: 1 }}>⚡</span>
          </button>
        )}
      </div>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm,video/quicktime"
        onChange={onPickFile}
        hidden
      />

      {editing ? (
        <div
          className="px-4 py-2 text-center text-xs"
          style={{ color: 'var(--text-dim)' }}
        >
          Editing — Send saves.{' '}
          <button
            onClick={() => {
              setEditing(null);
              setInput('');
            }}
            style={{ color: 'var(--accent-text)' }}
          >
            cancel
          </button>
        </div>
      ) : null}

      <GifPicker
        open={gifOpen}
        onClose={() => setGifOpen(false)}
        onPick={(gif) => sendGif(chatId, gif.gifUrl, replyingTo?.id, gif.analytics.onsent)}
      />

      <StickerPicker
        open={stickerOpen}
        onClose={() => setStickerOpen(false)}
        onPick={(url) => sendSticker(chatId, url, replyingTo?.id)}
      />

      {golfOpen && !isGroup && chat?.peer ? (
        <NewChallengeSheet
          opponentId={chat.peer.id}
          opponentName={chat.peer.displayName}
          chatId={chatId}
          onClose={() => setGolfOpen(false)}
        />
      ) : null}

      <Actions opened={!!actionsFor} onBackdropClick={() => setActionsFor(null)}>
        <ActionsGroup>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-around',
              alignItems: 'center',
              padding: '10px 8px',
              gap: 4,
            }}
          >
            {REACTION_PALETTE.map((emoji) => (
              <button
                type="button"
                key={emoji}
                onClick={() => {
                  if (actionsFor) react(actionsFor.id, emoji);
                  setActionsFor(null);
                }}
                style={{
                  fontSize: 28,
                  lineHeight: 1,
                  padding: 6,
                  borderRadius: 999,
                }}
                aria-label={`React with ${emoji}`}
              >
                {emoji}
              </button>
            ))}
          </div>
        </ActionsGroup>
        <ActionsGroup>
          <ActionsButton
            onClick={() => {
              if (actionsFor) setReplyingTo(actionsFor);
              setActionsFor(null);
              setTimeout(() => {
                taRef.current?.focus();
              }, 50);
            }}
          >
            Reply
          </ActionsButton>
          <ActionsButton
            className={!actionsFor?.body ? 'opacity-40 pointer-events-none' : undefined}
            onClick={() => {
              if (actionsFor?.body)
                navigator.clipboard.writeText(actionsFor.body).catch(() => undefined);
              setActionsFor(null);
            }}
          >
            Copy text
          </ActionsButton>
          <ActionsButton
            className={
              actionsFor?.from !== me?.id ||
              actionsFor?.type !== 'text' ||
              !!actionsFor?.deletedAt
                ? 'opacity-40 pointer-events-none'
                : undefined
            }
            onClick={() => {
              if (
                actionsFor?.type === 'text' &&
                !actionsFor.deletedAt &&
                actionsFor.from === me?.id
              ) {
                setEditing(actionsFor);
                setInput(actionsFor.body ?? '');
              }
              setActionsFor(null);
            }}
          >
            Edit
          </ActionsButton>
          <ActionsButton
            className={`!text-red-500${
              actionsFor?.from !== me?.id || actionsFor?.deletedAt
                ? ' opacity-40 pointer-events-none'
                : ''
            }`}
            onClick={() => {
              if (
                actionsFor &&
                !actionsFor.deletedAt &&
                actionsFor.from === me?.id
              )
                recall(actionsFor.id);
              setActionsFor(null);
            }}
          >
            Recall
          </ActionsButton>
        </ActionsGroup>
        <ActionsGroup>
          <ActionsButton onClick={() => setActionsFor(null)} bold>
            Cancel
          </ActionsButton>
        </ActionsGroup>
      </Actions>
    </Page>
  );
}
