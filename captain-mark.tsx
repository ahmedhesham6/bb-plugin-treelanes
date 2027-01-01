import { cn } from "./lib/utils";

const COLORS = ["bg-violet-600", "bg-orange-700", "bg-teal-700", "bg-pink-600", "bg-lime-700", "bg-sky-700", "bg-amber-700", "bg-rose-600"];

/** The first letter of a Captain on its color, drawn by CSS so that copied text does not have it. */
export function CaptainMark({ name, color, className }: { name: string; color: number; className?: string }) {
  return <span aria-hidden="true" data-letter={name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?"}
    className={cn("inline-flex size-6 shrink-0 select-none items-center justify-center rounded-md text-xs font-semibold uppercase leading-none text-white before:content-[attr(data-letter)]", COLORS[color % COLORS.length], className)} />;
}
