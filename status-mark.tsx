import { Icon } from "./components/ui/icon";
import { cn } from "./lib/utils";
import { PLUGIN_ID } from "./plugin-id";

/** What a thread, member or card does now. The sidebar, the board and the Team tab draw each one the same way. */
export type WorkState = "input" | "failed" | "working" | "starting" | "done" | "idle";

export const WORK_STATE: Record<Exclude<WorkState, "idle">, { icon: string; className: string }> = {
  input: { icon: "MessageQuestion", className: "text-indigo-600 dark:text-indigo-300" },
  failed: { icon: "AlertCircle", className: "text-red-700 dark:text-red-400" },
  working: { icon: `${PLUGIN_ID}/status-working`, className: "text-blue-700 dark:text-blue-400" },
  starting: { icon: `${PLUGIN_ID}/circle-dashed`, className: "text-blue-700 dark:text-blue-400" },
  done: { icon: "CircleCheck", className: "text-success-foreground" },
};
export const stateClass = (state: WorkState) => state === "idle" ? "text-muted-foreground" : WORK_STATE[state].className;

export function StateIcon({ state, label, className }: { state: WorkState; label?: string; className?: string }) {
  const aria = label ? { role: "img", "aria-label": label } : { "aria-hidden": true as const };
  return (
    <span {...aria} data-state-mark={state} className={cn("inline-flex size-4 shrink-0 items-center justify-center", stateClass(state), className)}>
      {state === "idle" ? <span className="size-1.5 rounded-full bg-current opacity-60" /> : <Icon name={WORK_STATE[state].icon} className="size-full" aria-hidden="true" />}
    </span>
  );
}

/** How many requests need the user. */
export const CountBadge = ({ count }: { count: number }) => (
  <span aria-hidden="true" className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-indigo-600 px-1.5 text-xs font-semibold tabular-nums text-white">{count}</span>
);
