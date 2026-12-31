import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { PLUGIN_ID } from "../plugin-id";

/** The most thread ids one listTitles call accepts. */
export const TITLE_BATCH = 500;

/** Only replace names we can identify as machine-generated. */
export function isAutomaticTitle(thread: {
  title: string | null;
  originPluginId: string | null;
}) {
  return (
    thread.originPluginId === PLUGIN_ID &&
    /^Workflow [^\n]+ \[env_[a-z0-9]+(?::[^\]\n]+)?\]$/.test(thread.title ?? "")
  );
}
export interface GeneratedTitle {
  threadId: string;
  original: string;
  generated: string;
}
/** The name of a Team Member. Its row is below its lead, so the name says enough. */
function memberName(thread: PluginSidebarThread) {
  return thread.originPluginId === PLUGIN_ID
    ? /^Team ([^\n]+) \[env_[a-z0-9]+:\d+:\d+\]$/.exec(thread.title ?? "")?.[1]
    : undefined;
}

export function withGeneratedTitle(
  thread: PluginSidebarThread,
  title?: GeneratedTitle,
): PluginSidebarThread {
  // A human rename always wins, including one made while inference runs.
  const name =
    title && thread.title === title.original ? title.generated : memberName(thread);
  return name ? { ...thread, title: name } : thread;
}
