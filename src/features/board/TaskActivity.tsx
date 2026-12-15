/* ============================================================================
   The lower half of a task: comments, and what happened to it.
   ----------------------------------------------------------------------------
   Comments are plain text with line breaks kept, and their images under
   it (CommentImages.tsx): paste or drop one on the box to add it.
   Handoffs and Copland's drift notices are folded to one line
   (FoldedComment, COPL-275). Ctrl/Cmd+Enter posts. While a run holds the task, a line above the box
   says when a comment will reach it (COPL-139).
   History reads the event log; field changes are spelled out in words
   rather than dumped as JSON, since the log is for people.
   ========================================================================== */

import { useState } from "react";
import { Avatar } from "@/ui/Avatar";
import { STEPS_KEPT, stepLine, usageLine } from "@/domain/runs";
import type { BoardDetail, Comment, Task, TaskEvent, TaskRun } from "@/domain/types";
import { useCommentEdits, useComments, useTaskEvents } from "@/lib/boardEdits";
import { useMe, useTaskRun } from "@/lib/queries";
import { when } from "@/ui/tone";
import { CommentImages, PendingImages, PickImages, useCommentImages, useDropTarget } from "./CommentImages";
import { CommentText, MentionTextarea } from "./Mentions";

const FIELD_NAMES: Record<string, string> = {
  title: "title",
  brief: "notes",
  priority: "priority",
  startDate: "start date",
  dueDate: "due date",
  stageId: "stage",
  rank: "position",
  completedAt: "completion",
  assigneeIds: "assignees",
  labelIds: "labels",
  parentId: "parent",
  level: "level",
  dependsOn: "dependencies",
};

function describe(event: TaskEvent, detail: BoardDetail): string {
  switch (event.kind) {
    case "task.created":
      return "created it";
    case "task.deleted":
      return "deleted it";
    case "comment.added":
      return "commented";
    case "task.claimed": {
      /* A run took it (claim_task): maybe assigning it and moving it to an active stage. */
      const stageId = event.after?.stageId;
      const stage = typeof stageId === "string" ? detail.stages.find((s) => s.id === stageId) : undefined;
      return stage ? `claimed it, moving it to ${stage.name}` : "claimed it";
    }
    case "task.updated": {
      const after = event.after ?? {};
      if (typeof after.stageId === "string") {
        const stage = detail.stages.find((s) => s.id === after.stageId);
        const to = `moved it to ${stage?.name ?? "another stage"}`;
        /* A parent the board moved because a child changed (parents follow their children). */
        return typeof after.followed === "string" ? `${to}, following ${after.followed}` : to;
      }
      const fields = Object.keys(after)
        .filter((k) => k !== "rank" && k !== "completedAt")
        .map((k) => FIELD_NAMES[k] ?? k);
      if (fields.length === 0) return "reordered it";
      if (fields.length === 1 && fields[0] === "priority") return `set priority to ${String(after.priority)}`;
      return `changed ${fields.join(", ")}`;
    }
    default:
      return event.kind;
  }
}

export function TaskActivity({ detail, task }: { detail: BoardDetail; task: Task }) {
  const taskId = task.id;
  const [tab, setTab] = useState<"comments" | "history">("comments");
  const me = useMe();
  const comments = useComments(taskId);
  const events = useTaskEvents(taskId, tab === "history");
  const edits = useCommentEdits(detail.board.id, taskId);
  const [draft, setDraft] = useState("");
  const images = useCommentImages();
  const drop = useDropTarget(images.onFiles);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const isOwner = detail.board.role === "owner";

  const post = () => {
    const text = draft.trim();
    if (!text || images.uploading) return;
    edits.add.mutate(
      { text, attachments: images.keys },
      {
        onSuccess: () => {
          setDraft("");
          images.clear();
        },
      },
    );
  };

  const tabButton = (id: typeof tab, label: string) => (
    <button
      onClick={() => setTab(id)}
      className={`text-label !tracking-widest transition-colors ${tab === id ? "!text-accent" : "hover:!text-ink"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="mt-4 pt-3 border-t border-divider">
      <div className="flex gap-4 mb-3">
        {tabButton("comments", `comments${comments.data?.length ? ` ${comments.data.length}` : ""}`)}
        {tabButton("history", "history")}
      </div>

      {tab === "comments" && (
        <>
          {comments.data?.map((c) => c.kind !== "comment" ? (
            <FoldedComment key={c.id} comment={c} canDelete={isOwner || (c.kind === "handoff" && c.authorId === me.data?.user.id)} onDelete={() => edits.remove.mutate(c.id)} />
          ) : (
            <div key={c.id} className="group/comment mb-3">
              <div className="flex items-baseline gap-2 text-xs">
                <Avatar user={{ handle: c.authorHandle, avatar: c.authorAvatar }} size={16} className="self-center" />
                <span className="text-bright">{c.authorHandle}</span>
                <span className="text-faint">
                  {when(c.createdAt)}
                  {c.editedAt && " · edited"}
                </span>
                <span className="flex-1" />
                {c.authorId === me.data?.user.id && editing?.id !== c.id && (
                  <button onClick={() => setEditing({ id: c.id, text: c.text })} className="tap text-faint hover:text-accent pointer-fine:opacity-0 pointer-fine:group-hover/comment:opacity-100">
                    edit
                  </button>
                )}
                {(c.authorId === me.data?.user.id || isOwner) && (
                  <button onClick={() => edits.remove.mutate(c.id)} className="tap text-faint hover:text-red pointer-fine:opacity-0 pointer-fine:group-hover/comment:opacity-100">
                    delete
                  </button>
                )}
              </div>
              {editing?.id === c.id ? (
                <form
                  className="mt-1"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (editing.text.trim()) edits.edit.mutate(editing, { onSuccess: () => setEditing(null) });
                  }}
                >
                  <MentionTextarea
                    autoFocus
                    members={detail.members}
                    value={editing.text}
                    onValue={(text) => setEditing({ id: c.id, text })}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setEditing(null);
                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
                    }}
                    className="w-full bg-raised border border-faint px-2 py-1.5 text-ink focus:outline-none focus:border-accent [field-sizing:content]"
                  />
                </form>
              ) : (
                <CommentText comment={c} />
              )}
              <CommentImages images={c.attachments} />
            </div>
          ))}
          <ClaimNote detail={detail} task={task} />
          <div {...drop.handlers} className={drop.over ? "outline outline-1 outline-dashed outline-offset-2 outline-accent" : ""}>
            <MentionTextarea
              members={detail.members}
              value={draft}
              onPaste={images.onPaste}
              onValue={setDraft}
              onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && (e.preventDefault(), post())}
              placeholder="write a comment, @ to mention, paste or drop images (ctrl+enter to post)"
              className="w-full min-h-16 bg-raised border border-faint px-2 py-1.5 text-ink placeholder:text-faint focus:outline-none focus:border-accent [field-sizing:content]"
            />
            <PendingImages pending={images.pending} onRemove={images.remove} />
          </div>
          {images.error && <p className="text-red text-xs mt-1">{images.error}</p>}
          <div className="flex items-center justify-end gap-2 mt-1.5">
            <PickImages onFiles={images.onFiles} disabled={edits.add.isPending} />
            <span className="flex-1" />
            {images.uploading && <span className="text-xs text-muted">uploading…</span>}
            <button
              onClick={post}
              disabled={!draft.trim() || images.uploading || edits.add.isPending}
              className="px-3 py-1 pointer-coarse:py-2.5 border border-faint text-ink hover:border-accent hover:text-accent transition-colors disabled:opacity-50"
            >
              post
            </button>
          </div>
          {(edits.add.error ?? edits.edit.error ?? edits.remove.error) && (
            <p className="text-red text-xs">{(edits.add.error ?? edits.edit.error ?? edits.remove.error)?.message}</p>
          )}
        </>
      )}

      {tab === "history" && (
        <ul className="text-sm">
          {events.isPending && <li className="text-muted animate-pulse">loading…</li>}
          {events.data?.map((e) => (
            <li key={e.id} className="flex gap-2 py-0.5">
              <span className="text-faint w-14 shrink-0">{when(e.createdAt)}</span>
              <span className="text-muted">
                <span className="text-ink">{e.actorHandle ?? "someone"}</span>
                {e.via && <span className="text-faint"> via {e.via}</span>}
                {e.run && <span className="text-faint"> · run {e.run}</span>} {describe(e, detail)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * A comment for agents rather than people (COPL-275): a run's handoff, or
 * Copland's drift notice. One line until clicked, since nobody reading the
 * thread needs it, and neither reached anyone's inbox but the agents'.
 */
function FoldedComment({ comment: c, canDelete, onDelete }: { comment: Comment; canDelete: boolean; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  const label =
    c.kind === "drift" ? "drift notice from copland" : `handoff from ${c.run ? `run ${c.run}` : c.authorHandle}`;
  return (
    <div className="group/comment mb-3">
      <div className="flex items-baseline gap-2 text-xs">
        <button onClick={() => setOpen(!open)} className="tap text-muted hover:text-accent text-left" aria-expanded={open}>
          {open ? "▾" : "▸"} {label}
        </button>
        <span className="text-faint">{when(c.createdAt)}</span>
        <span className="flex-1" />
        {canDelete && (
          <button onClick={onDelete} className="tap text-faint hover:text-red pointer-fine:opacity-0 pointer-fine:group-hover/comment:opacity-100">
            delete
          </button>
        )}
      </div>
      {open && (
        <div className="mt-1 pl-3 border-l border-divider">
          <CommentText comment={c} />
          <CommentImages images={c.attachments} />
        </div>
      )}
    </div>
  );
}

/**
 * Above the comment box while a run holds the task (COPL-139): whether a
 * comment reaches it now or later. A run that asks for news at every step
 * (the Claude Code hook) sees it at its next one; any other sees it when it
 * next reads the task, which the guide has it do before it integrates.
 */
function ClaimNote({ detail, task }: { detail: BoardDetail; task: Task }) {
  const claim = task.claim;
  const closed = task.completedAt !== null;
  const claimer = claim && !closed && Date.parse(claim.until) > Date.now() ? detail.members.find((m) => m.user.id === claim.userId)?.user : undefined;
  const me = useMe().data?.user;
  /* Its steps are its owner's to watch (GET /api/tasks/:id/run): asked only when the run is mine or my agent's. */
  const mine = !!claimer && !!me && (claimer.id === me.id || claimer.ownerId === me.id);
  const run = useTaskRun(task.id, claim && mine ? claim.runId : null).data?.run ?? null;
  if (!claim || !claimer) return null;
  return (
    <div className="text-xs text-muted mb-1.5">
      <p>
        <span className="text-accent">{claimer.handle}</span> is working on this.{" "}
        {claim.hears ? "It sees new comments at its next step." : "It sees new comments when it next reads the task."}
      </p>
      {run && <RunSteps run={run} />}
    </div>
  );
}

/** "8s", "6m", "1h05": how long since, for a run and its steps. */
function ago(iso: string): string {
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
}

/**
 * The run's steps, newest first (COPL-278): what it is doing now and just
 * did, one line each, with what it has cost so far, and a word when it
 * looks stuck. A run whose launcher can't report steps says so (COPL-312).
 */
function RunSteps({ run }: { run: NonNullable<TaskRun["run"]> }) {
  const steps = [...run.steps].reverse();
  return (
    <div className="mt-1 pl-3 border-l border-divider">
      <p className="text-faint">
        run {run.short}
        {run.host ? ` on ${run.host}` : ""} · {ago(run.startedAt)} · {steps.length}
        {steps.length === STEPS_KEPT ? "+" : ""} step{steps.length === 1 ? "" : "s"}
        {run.liveUsage ? ` · ${usageLine(run.liveUsage)}` : ""}
        {run.stuck && <span className="text-red"> · possibly stuck</span>}
      </p>
      {steps.length === 0 && <p className="text-faint">{run.stepsReported ? "no steps reported yet" : "steps not reported"}</p>}
      <ol>
        {steps.map((s, i) => (
          <li key={`${s.at}-${i}`} className={`flex gap-2 ${i === 0 ? "text-ink" : ""}`}>
            <span className="min-w-0 truncate">{stepLine(s)}</span>
            <span className="text-faint shrink-0" title={new Date(s.at).toLocaleString("en-GB")}>
              {ago(s.at)} ago
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
