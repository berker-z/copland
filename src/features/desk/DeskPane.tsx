/* ============================================================================
   The /desk pane: a chat with Desk, which reads your boards and steers your
   agents (COPL-254, a proof of concept under COPL-246).
   ----------------------------------------------------------------------------
   A plain chat. What you said is a `›` line in `text-bright` on `raised`,
   Desk's answers are `text-ink`, and each tool call it made is one
   `text-xs text-muted` line under them ("↳ moved NEW-1 doing"), red when
   it was refused, with why. While it works, the answer streams in with a
   block cursor and the tools running show as pulsing lines. Task keys in
   either are links to the task on its board.

   New cards come as a proposal (COPL-255): a bordered block with the board,
   the parent and each card, and an approve button while Desk's call waits
   on it. Approve creates them all. Anything typed meanwhile is the reply to
   it ("drop the second", "no"): Desk gets it in your words and proposes
   again or lets it go. Afterwards the block says how it ended, with the
   new keys.

   News (COPL-256), what reached Desk's inbox besides its owner's requests
   (an agent's reply, a comment on a card it is part of, someone else's
   mention, COPL-281), is a `text-xs` line with a left rule,
   placed among the rest by time. The model doesn't write it.

   The box at the bottom grows to four lines; enter sends, shift+enter
   breaks the line. While Desk is busy the button is "stop". What you send
   then waits its turn: Pi answers it after the current run, unless a
   proposal is waiting, when it is the reply to that. "New chat"
   starts a fresh context (Pi's reset), which keeps each message cheap.
   The header says how full the context is, from the last model call's
   prompt tokens ("12k / 128k", COPL-258), yellow past half: the cue to
   press it. Nothing is trimmed on its own.

   It is sized for a phone first: the pane has its own height (70% of the
   screen, at most 36rem) so the box stays in reach, and the list keeps to
   the bottom as lines arrive unless you scrolled up to read.
   ========================================================================== */

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { SquarePen } from "lucide-react";
import { actionWhat, contextFigure, contextFull, DESK_CONTEXT_WINDOW, DESK_MESSAGE_MAX, type DeskLine } from "@/domain/desk";
import { WidgetFrame } from "@/ui/WidgetFrame";
import { useDesk } from "./useDesk";

const KEY = /\b([A-Z][A-Z0-9]{1,5})-(\d{1,9})\b/g;

/** Text with its task keys as links to the task on its board. */
function linked(text: string): ReactNode {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(KEY)) {
    out.push(text.slice(last, m.index));
    out.push(
      <Link key={m.index} to={`/b/${m[1]}?task=${m[0]}`} className="text-accent hover:underline">
        {m[0]}
      </Link>,
    );
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out.map((part, i) => <Fragment key={i}>{part}</Fragment>);
}

type ProposalLine = Extract<DeskLine, { kind: "proposal" }>;

/**
 * New cards Desk proposes: where, and each title with its brief. While the
 * call waits, Approve creates them all, and what you type goes to Desk as
 * your reply to it; afterwards the button gives way to how it ended, with
 * the keys of what was made.
 */
function ProposalCard({ line, decide }: { line: ProposalLine; decide: (approve: boolean) => boolean }) {
  const [sent, setSent] = useState(false);
  const { proposal, state } = line;
  const count = proposal.cards.length;
  return (
    <div className="border border-faint">
      <p className="px-2.5 py-1.5 border-b border-divider text-xs text-muted">
        {count} new card{count === 1 ? "" : "s"} on <span className="text-ink">{proposal.board}</span>
        {proposal.parent && <> under {linked(proposal.parent)}</>}
      </p>
      <ol className="px-2.5 py-2 space-y-1.5">
        {proposal.cards.map((card, i) => (
          <li key={i} className="break-words">
            <p className="text-bright">{card.title}</p>
            {card.brief && <p className="text-xs text-muted whitespace-pre-wrap line-clamp-4">{card.brief}</p>}
          </li>
        ))}
      </ol>
      <div className="px-2.5 py-2 border-t border-divider">
        {state === "pending" ? (
          <div className="space-y-1.5">
            <button
              onClick={() => decide(true) && setSent(true)}
              disabled={sent}
              className="w-full px-3 py-1.5 pointer-coarse:py-2.5 border border-green text-green hover:bg-green/10 transition-colors disabled:opacity-50"
            >
              {sent ? "…" : `approve${count > 1 ? ` all ${count}` : ""}`}
            </button>
            <p className="text-xs text-faint">or reply below to change it, or say no</p>
          </div>
        ) : (
          <p className={`text-xs whitespace-pre-wrap break-words ${state === "approved" ? "text-green" : state === "failed" ? "text-red" : "text-muted"}`}>
            {state === "rejected" ? "rejected" : state === "replied" ? "you replied; nothing made" : linked(line.result ?? state)}
          </p>
        )}
      </div>
    </div>
  );
}

function Line({ line, decide }: { line: DeskLine; decide: (callId: string, approve: boolean) => boolean }) {
  switch (line.kind) {
    case "proposal":
      return <ProposalCard line={line} decide={(approve) => decide(line.callId, approve)} />;
    case "news":
      return <p className="text-xs text-ink border-l-2 border-muted pl-2 break-words">{linked(line.text)}</p>;
    case "you":
      return (
        <p className="bg-raised text-bright px-2.5 py-1.5 whitespace-pre-wrap break-words">
          <span className="text-muted select-none">› </span>
          {linked(line.text)}
        </p>
      );
    case "desk":
      return <p className="text-ink whitespace-pre-wrap break-words">{linked(line.text)}</p>;
    case "action":
      return (
        <p className={`text-xs break-words ${line.error ? "text-red" : "text-muted"}`}>
          <span className="select-none">↳ </span>
          {linked(line.what)}
          {line.error && <span className="text-muted">: {line.error}</span>}
        </p>
      );
    case "note":
      return (
        <p className="flex items-center gap-2 text-xs text-faint select-none" aria-label={line.text}>
          <span className="flex-1 border-t border-faint/50" />
          {line.text}
          <span className="flex-1 border-t border-faint/50" />
        </p>
      );
  }
}

export function DeskPane() {
  const { lines, live, status, error, loaded, send } = useDesk();
  const [text, setText] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const pinned = useRef(true);

  /* Keep to the bottom as lines arrive or reflow (a font loading, the pane
     resizing), unless the reader scrolled up. */
  useLayoutEffect(() => {
    const el = list.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lines, live.streaming, live.running.length, live.failure]);
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    for (const child of [el, ...Array.from(el.children)]) observer.observe(child);
    return () => observer.disconnect();
  }, [lines.length]);

  /* The box grows with what is typed, up to four lines. */
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 4 * 24 + 14)}px`;
  }, [text]);

  const submit = () => {
    const said = text.trim();
    if (!said) return;
    if (send({ type: "say", text: said })) {
      setText("");
      pinned.current = true;
    }
  };

  /* A proposal waiting for your answer keeps the run open, but nothing is working. */
  const waiting = live.busy && lines.some((l) => l.kind === "proposal" && l.state === "pending");
  const meta =
    status !== "open" ? (status === "connecting" ? "connecting…" : "offline") : waiting ? "waiting for you" : live.busy ? "working…" : undefined;
  /* How full the context is, from the last model call: yellow past half, when a new chat is worth it. */
  const context = live.context;
  const full = context !== null && contextFull(context);
  const figure =
    context === null ? undefined : (
      <span
        className={full ? "text-yellow" : undefined}
        title={`${context.toLocaleString()} of ${DESK_CONTEXT_WINDOW.toLocaleString()} tokens of context used by the last model call${full ? "; a new chat starts fresh" : ""}`}
      >
        {contextFigure(context)}
      </span>
    );

  return (
    <WidgetFrame
      title="/desk"
      subtitle={figure}
      meta={meta}
      bodyClassName="!p-0 !overflow-hidden"
      controls={
        <button
          onClick={() => send({ type: "clear" })}
          className="tap p-1 hover:text-accent transition-colors"
          title="New chat"
          aria-label="New chat"
          disabled={live.busy || status !== "open"}
        >
          <SquarePen size={14} />
        </button>
      }
    >
      {/* Its own height, not the frame's: the frame's body is flex-1, which a height on it can't hold. */}
      <div className="flex flex-col" style={{ height: "min(36rem, 70svh)" }}>
        <div
          ref={list}
          onScroll={(e) => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
          className="flex-1 overflow-y-auto px-4 py-3 space-y-2.5"
          aria-live="polite"
        >
          {!loaded && status !== "closed" && <p className="text-muted text-sm animate-pulse">loading…</p>}
          {loaded && lines.length === 0 && !live.busy && (
            <div className="text-sm text-muted leading-relaxed space-y-2">
              <p>Ask Desk about your boards, or tell it what to move, comment or pass on to an agent.</p>
              <p className="text-faint">"what's blocked?" · "move COPL-12 to done" · "ask dev to look at COPL-40 next"</p>
            </div>
          )}
          {lines.map((line) => (
            <Line key={line.id} line={line} decide={(callId, approve) => send({ type: "decide", callId, approve })} />
          ))}
          {live.running.map((tool, i) => (
            <p key={`${tool}-${i}`} className="text-xs text-muted animate-pulse">
              <span className="select-none">↳ </span>
              {actionWhat(tool)}…
            </p>
          ))}
          {live.busy && !waiting && (
            <p className="text-ink whitespace-pre-wrap break-words">
              {linked(live.streaming)}
              <span className="inline-block w-[0.6em] h-[1.1em] align-text-bottom bg-muted animate-pulse" aria-hidden />
            </p>
          )}
          {live.failure && <p className="text-xs text-yellow">{live.failure}</p>}
        </div>
        <form
          className="border-t border-divider px-4 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="flex gap-2 items-end">
            <textarea
              ref={box}
              rows={1}
              className="flex-1 min-w-0 resize-none bg-raised border border-faint px-2 py-1.5 text-ink placeholder:text-faint focus:outline-none focus:border-accent leading-6"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
              maxLength={DESK_MESSAGE_MAX}
              placeholder={waiting ? "reply to the proposal" : "ask desk"}
              aria-label="Message Desk"
            />
            {live.busy && !text.trim() ? (
              <button
                type="button"
                onClick={() => send({ type: "stop" })}
                className="px-3 py-1.5 pointer-coarse:py-2.5 border border-faint text-ink hover:border-red hover:text-red transition-colors"
              >
                stop
              </button>
            ) : (
              <button
                type="submit"
                className="px-3 py-1.5 pointer-coarse:py-2.5 border border-faint text-ink hover:border-accent hover:text-accent transition-colors disabled:opacity-50"
                disabled={!text.trim() || status !== "open"}
              >
                send
              </button>
            )}
          </div>
          {error && <p className="text-red text-xs mt-1.5">{error}</p>}
        </form>
      </div>
    </WidgetFrame>
  );
}
