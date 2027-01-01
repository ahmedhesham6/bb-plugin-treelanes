import { useSyncExternalStore } from "react";

/** An answer that the user has not sent. title names its request after the request is gone. */
export type Draft = { title: string; option?: number; text: string; saved: boolean };
/** What the Needs you card of one Captain shows. It outlives a tab change and a reload. */
export type Desk = { open: number | null; collapsed: boolean; drafts: Record<number, Draft> };

const EMPTY: Desk = { open: null, collapsed: false, drafts: {} };
const storageKey = (threadId: string) => `treelanes.needs-you.${threadId}`;
const desks = new Map<string, Desk>();
const listeners = new Set<() => void>();

function read(threadId: string): Desk {
  let desk = desks.get(threadId);
  if (!desk) {
    try { desk = { ...EMPTY, ...JSON.parse(window.localStorage.getItem(storageKey(threadId)) ?? "{}") as Partial<Desk> }; }
    catch { desk = EMPTY; }
    desks.set(threadId, desk);
  }
  return desk;
}
export function changeDesk(threadId: string, change: (desk: Desk) => Partial<Desk>) {
  const desk = { ...read(threadId), ...change(read(threadId)) };
  desks.set(threadId, desk);
  // Without storage the card still works until a reload.
  try { window.localStorage.setItem(storageKey(threadId), JSON.stringify(desk)); } catch { /* full or blocked */ }
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useDesk = (threadId: string) => useSyncExternalStore(subscribe, () => read(threadId));

/** Shows a request in the Needs you card of its Captain, also when the card is folded. */
export const openRequest = (captainThreadId: string, requestId: number) => changeDesk(captainThreadId, () => ({ open: requestId, collapsed: false }));
