/* ============================================================================
   A task's place on its repo's merge lock (COPL-230, routes/mergeLock.ts):
   who holds it and who waits, shown only on a task (or a story's task) that
   holds or waits for it.
   ========================================================================== */

import type { ReactNode } from "react";
import type { MergeLock } from "@/domain/mergeLock";
import { when } from "@/ui/tone";

export function MergeLines({ locks, own, row }: { locks: MergeLock[]; own: string[]; row: (children: ReactNode) => ReactNode }) {
  const mine = locks.filter((l) => [l.holder, ...l.queue].some((p) => p && own.includes(p.key)));
  if (mine.length === 0) return null;
  return row(
    <ul className="flex flex-col gap-1">
      {mine.map((l) => (
        <li key={l.repo}>
          <span className="text-ink">{l.repo}</span>
          {": "}
          {l.holder ? (
            <>
              <span className="text-accent">{l.holder.key}</span> ({l.holder.handle}) is merging, since {when(l.holder.since)}
            </>
          ) : (
            <span className="text-muted">free</span>
          )}
          {l.queue.length > 0 && (
            <span className="text-muted">
              {"; waiting: "}
              {l.queue.map((p, i) => (
                <span key={p.key} className={own.includes(p.key) ? "text-accent" : undefined}>
                  {i > 0 && ", "}
                  {p.key}
                  {p.turnSince ? " (its turn)" : ""}
                </span>
              ))}
            </span>
          )}
        </li>
      ))}
    </ul>,
  );
}
