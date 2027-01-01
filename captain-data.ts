import { useCallback, useEffect, useRef, useState } from "react";
import { experimental_useRpcQuery as useRpcQuery, useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { CAPTAIN_CHANGED, captainRpc, type CaptainTalk } from "./captain-contract";
import { errorText } from "./team-talk";

/** Reads that a signal already started. Each component hears the same signal, and one read serves all of them. */
const asked = new Set<string>();
function readOnce(key: string, read: () => Promise<void>) {
  if (asked.has(key)) return;
  asked.add(key);
  queueMicrotask(() => asked.delete(key));
  void read();
}

/** Calls onChange when a Captain may have changed: null for a change that names no Captain. */
export function useCaptainSignals(onChange: (threadId: string | null) => void) {
  useRealtime(CAPTAIN_CHANGED, payload => onChange((payload as { threadId?: string } | null)?.threadId ?? null));
  useRealtime("board-changed", () => onChange(null));
}

// bb's query cache shares one read for each input, keeps the last good data when a read fails, and reads again after a reconnect.

/** The Captain of a thread: undefined until the first read ends, null when the thread is no Captain. */
export function useCaptain(threadId: string | null) {
  const { data, error, refetch } = useRpcQuery({ contract: captainRpc, method: "getCaptain", input: { threadId: threadId ?? "" }, enabled: threadId !== null });
  useCaptainSignals(changed => {
    // A thread becomes a Captain with a signal that names it, so other threads do not read at each board change.
    if (threadId !== null && (changed === threadId || changed === null && data !== null)) readOnce(threadId, refetch);
  });
  return { captain: data, error, refresh: refetch };
}

/** Each Captain with its Crew in short, for the sidebar: undefined until the first read ends. */
export function useCaptains() {
  const { data, error, refetch } = useRpcQuery({ contract: captainRpc, method: "getCaptains", input: {} });
  useCaptainSignals(changed => {
    if (changed !== null || data?.captains.length !== 0) readOnce("", refetch);
  });
  return { captains: data?.captains, error, refresh: refetch };
}

/** The newest page, and the pages before it back to the oldest entry on the screen: an answer can change an old question, and much can arrive while the reader is away. */
async function readTalk(read: (cursor?: number) => Promise<CaptainTalk>, old: CaptainTalk | null): Promise<CaptainTalk> {
  let talk = await read();
  const from = old?.entries[0]?.at ?? Infinity;
  while (talk.cursor !== null && talk.entries.length && talk.entries[0]!.at > from) {
    const page = await read(talk.cursor);
    talk = { entries: [...page.entries, ...talk.entries], cursor: page.cursor };
  }
  // An entry that did not change stays the same object, so its row does not draw again.
  const known = new Map(old?.entries.map(entry => [entry.id, entry]));
  return { ...talk, entries: talk.entries.map(entry => { const before = known.get(entry.id); return before && JSON.stringify(before) === JSON.stringify(entry) ? before : entry; }) };
}

/** The talk of a Captain, newest page first, with older pages on request. */
export function useCaptainTalk(captainId: number, threadId: string) {
  const rpc = useRpc<typeof captainRpc>();
  const connection = useRealtimeConnectionState();
  const [talk, setTalk] = useState<CaptainTalk | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reader = useRef({ refresh: async () => {}, older: async () => {} });
  useEffect(() => {
    let stopped = false, waiting = false, current: CaptainTalk | null = null;
    let chain: Promise<void> = Promise.resolve();
    const read = (cursor?: number) => rpc.call("getCaptainTalk", { captainId, ...(cursor === undefined ? {} : { cursor }) });
    const show = (next: CaptainTalk) => { if (!stopped) { current = next; setTalk(next); setError(null); } };
    // One read at a time, so that a slow one cannot replace a newer one. A read that has not begun serves each signal until then.
    const refresh = () => {
      if (waiting) return chain;
      waiting = true;
      return chain = chain.then(async () => {
        waiting = false;
        if (stopped) return;
        try { show(await readTalk(read, current)); } catch (failure) { if (!stopped) setError(errorText(failure)); }
      });
    };
    const older = () => {
      const loaded = chain.then(async () => {
        if (!current || current.cursor === null) return;
        const page = await read(current.cursor);
        show({ entries: [...page.entries, ...current.entries], cursor: page.cursor });
      });
      chain = loaded.catch(() => {});
      return loaded;
    };
    reader.current = { refresh, older };
    void refresh();
    return () => { stopped = true; };
  }, [captainId, rpc]);
  useCaptainSignals(changed => { if (changed === null || changed === threadId) void reader.current.refresh(); });
  const connected = useRef(false);
  useEffect(() => {
    if (connection !== "connected") return;
    if (connected.current) void reader.current.refresh();
    connected.current = true;
  }, [connection]);
  return { talk, error, refresh: useCallback(() => reader.current.refresh(), []), older: useCallback(() => reader.current.older(), []) };
}
