/* ============================================================================
   The Desk chat's socket (COPL-254): GET /api/desk/live, the person's own
   Desk object (worker/desk.ts).
   ----------------------------------------------------------------------------
   The object sends Pi's view of the conversation once, then the ops of
   each change, which this applies with applyImmutable; deskLines
   (domain/desk.ts) turns the view into chat lines. A dropped socket comes
   back with backoff and gets the whole view again, so nothing is missed.
   News (COPL-256) comes whole each time it grows, and withNews places it
   among the lines by time.
   It is open only while the pane is on screen: a hidden tab lets it go, as
   the live socket does, and shown again it reconnects.
   ========================================================================== */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { applyImmutable } from "@earendil-works/chord/delta";
import { deskLines, withNews, type DeskClientMessage, type DeskNewsLine, type DeskServerMessage, type PiView } from "@/domain/desk";

export type DeskStatus = "connecting" | "open" | "closed";

const PING_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;

export function useDesk() {
  const [view, setView] = useState<PiView | null>(null);
  const [news, setNews] = useState<DeskNewsLine[]>([]);
  const [status, setStatus] = useState<DeskStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const socket = useRef<WebSocket | null>(null);

  useEffect(() => {
    let stopped = false;
    let backoff = 1000;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;

    const open = () => {
      if (stopped || document.hidden) return;
      setStatus("connecting");
      const scheme = location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${scheme}//${location.host}/api/desk/live`);
      socket.current = ws;
      let opened = false;
      ws.onopen = () => {
        opened = true;
        backoff = 1000;
        setStatus("open");
        setError(null);
        ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), PING_MS);
      };
      ws.onmessage = (event) => {
        if (event.data === "pong") return;
        const message = JSON.parse(String(event.data)) as DeskServerMessage;
        if (message.type === "view") setView(message.value as PiView);
        else if (message.type === "ops") setView((held) => applyImmutable(held ?? undefined, message.ops as Parameters<typeof applyImmutable>[1]));
        else if (message.type === "news") setNews(message.lines);
        else if (message.type === "error") setError(message.message);
      };
      ws.onclose = () => {
        clearInterval(ping);
        if (socket.current === ws) socket.current = null;
        setStatus("closed");
        if (stopped || document.hidden) return;
        /* Refused before it opened (a paused Desk is a 403 on the upgrade): the browser gives no reason. */
        if (!opened) setError("Can't reach Desk. Retrying; if it's paused, turn it on in settings › agents.");
        retry = setTimeout(open, backoff);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      };
    };

    const onVisibility = () => {
      if (document.hidden) {
        clearTimeout(retry);
        socket.current?.close(1000);
      } else if (!socket.current) {
        open();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    open();
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearInterval(ping);
      document.removeEventListener("visibilitychange", onVisibility);
      socket.current?.close(1000);
    };
  }, []);

  const send = useCallback((message: DeskClientMessage) => {
    const ws = socket.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setError("Not connected to Desk; trying again");
      return false;
    }
    setError(null);
    ws.send(JSON.stringify(message));
    return true;
  }, []);

  const { lines, live } = useMemo(() => {
    const drawn = deskLines(view);
    return { ...drawn, lines: withNews(drawn.lines, news) };
  }, [view, news]);
  return { lines, live, status, error, loaded: view !== null, send };
}
