import { LeafIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { ComposerControl } from "./chat/ComposerControl";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "./ui/toast";

/** Starts the draft's thread clean. `blockedReason` says why this draft's provider cannot. */
export function ComposerCleanToggle(props: {
  clean: boolean;
  blockedReason: string | null;
  onCleanChange: (clean: boolean) => void;
}) {
  const gt = useGT();
  const { clean, blockedReason } = props;
  const toggle = () => {
    if (!clean && blockedReason !== null) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`This thread can't start clean`,
          description: blockedReason,
        }),
      );
      return;
    }
    props.onCleanChange(!clean);
  };
  return (
    <SharedTooltipTrigger
      render={
        <ComposerControl
          size="xs"
          className={cn(
            "min-w-0 shrink-0",
            clean &&
              (blockedReason === null
                ? "aria-pressed:bg-success/12 aria-pressed:text-success-foreground dark:aria-pressed:text-success-foreground aria-pressed:hover:bg-success/20"
                : "aria-pressed:bg-warning/12 aria-pressed:text-warning-foreground dark:aria-pressed:text-warning-foreground aria-pressed:hover:bg-warning/20"),
            !clean && blockedReason !== null && "opacity-64",
          )}
          aria-label={gt`Clean thread`}
          aria-pressed={clean}
          data-composer-context-control
          onClick={toggle}
        />
      }
      label={
        <span className="block max-w-64">
          {blockedReason ??
            (clean ? (
              <T>
                Starts without your instructions, memory, hooks, skills and plugins. T3 Code's own
                tools stay. It stays clean for its whole life.
              </T>
            ) : (
              <T>Start clean: without your instructions, memory, hooks, skills and plugins</T>
            ))}
        </span>
      }
    >
      <LeafIcon aria-hidden="true" className="size-3" />
      {clean ? (
        // Never collapses: whether a thread is clean must be readable at any width.
        <span>{blockedReason === null ? <T>Clean</T> : <T>Can't be clean</T>}</span>
      ) : (
        <ComposerContextLabel>
          <T>Clean</T>
        </ComposerContextLabel>
      )}
    </SharedTooltipTrigger>
  );
}
