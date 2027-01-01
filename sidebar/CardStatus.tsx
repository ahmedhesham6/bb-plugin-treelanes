import { Icon } from "../components/ui/icon";
import { cn } from "../lib/utils";
import { WORK_STATE } from "../status-mark";
import type { groupAttentionItems } from "./groups";
import { relativeTimeLabel } from "./relative-time";

type AttentionItem = ReturnType<typeof groupAttentionItems>[number];

const CARD_STATUS: Record<
  AttentionItem["kind"],
  { label: string; icon: string; className: string }
> = {
  input: { label: "Input", ...WORK_STATE.input },
  failed: { label: "Failed", ...WORK_STATE.failed },
  running: { label: "Working", ...WORK_STATE.working },
  unread: { label: "Done", ...WORK_STATE.done },
};

/**
 * T3 Code's status words and colors. The first summary item wins, so the
 * order of `groupAttentionItems` is the priority: Input, Failed, Working, Done.
 */
export function CardStatusOrTime({
  summary,
  updatedAt,
  now,
  iconOnly,
}: {
  summary: readonly AttentionItem[];
  updatedAt: number;
  now: number;
  /** A one-line row keeps its room for the title. */
  iconOnly?: boolean;
}) {
  const top = summary[0];
  if (!top) return <span>{relativeTimeLabel(updatedAt, now)}</span>;
  const status = CARD_STATUS[top.kind];
  return (
    <span
      aria-hidden="true"
      data-status={top.kind}
      className={cn("inline-flex items-center gap-1 font-medium", status.className)}
    >
      <Icon name={status.icon} aria-hidden="true" className="size-4 shrink-0" />
      {iconOnly
        ? null
        : top.count > 1
        ? `${top.count} ${status.label.toLowerCase()}`
        : status.label}
    </span>
  );
}
