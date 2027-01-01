import * as React from "react";

import { cn } from "../../lib/utils";
import { Icon } from "./icon";

/** A native select that looks like the host's: a phone still opens its own picker. `className` sizes the box. */
export function Select({ className, selectClassName, ...props }: React.ComponentProps<"select"> & { selectClassName?: string }) {
  return (
    <span className={cn("relative block h-8 min-w-0 max-md:pointer-coarse:h-10", className)}>
      <select
        className={cn(
          "size-full min-w-0 cursor-pointer appearance-none truncate rounded-md border border-input bg-background pl-2.5 pr-7 text-sm text-foreground transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 max-md:pointer-coarse:text-base",
          selectClassName,
        )}
        {...props}
      />
      <Icon name="ChevronDown" className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
    </span>
  );
}
