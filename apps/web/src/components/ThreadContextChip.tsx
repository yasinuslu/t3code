import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import type { ProjectId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import { Link, useNavigate } from "@tanstack/react-router";
import { MessagesSquareIcon } from "lucide-react";
import { useGT, msg } from "gt-react";

import { useClientSettings } from "~/hooks/useSettings";
import { useProjectIconFallbacks } from "~/state/projects";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { ProjectFavicon } from "./ProjectFavicon";
import { ThreadChipHoverCard } from "./ThreadChipHoverCard";
import { ThreadHoverCardPopup } from "./ThreadHoverCard";
import { Tooltip, TooltipTrigger } from "./ui/tooltip";
import { toastManager } from "./ui/toast";
import { formatThreadDeepLink } from "@t3tools/shared/threadLinks";
import type { MouseEvent as ReactMouseEvent } from "react";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useEnvironment, usePrimaryEnvironmentId } from "~/state/environments";

type ThreadLinkStatus = "needs-input" | "working" | "ready" | "settled";

const THREAD_LINK_STATUS = {
  "needs-input": { label: "Needs input", dotClass: "bg-amber-500 dark:bg-amber-300/90" },
  working: { label: "Working", dotClass: "bg-sky-500 dark:bg-sky-300/80" },
  ready: { label: "Ready", dotClass: "bg-emerald-500 dark:bg-emerald-300/90" },
  settled: { label: "Settled", dotClass: "bg-muted-foreground/50" },
} as const satisfies Record<ThreadLinkStatus, { label: string; dotClass: string }>;

function resolveThreadLinkStatus(
  shell: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "runtime" | "settledOverride"
  >,
): ThreadLinkStatus {
  if (shell.hasPendingApprovals || shell.hasPendingUserInput) return "needs-input";
  if (threadRuntimeIsActive(shell.runtime)) return "working";
  return shell.settledOverride === "settled" ? "settled" : "ready";
}

async function copyThreadLink(href: string) {
  try {
    await writeTextToClipboard(href, {
      target: "link",
      unavailableMessage: msg("Clipboard API is unavailable while copying link."),
      failureMessage: msg("Failed to copy link to the clipboard."),
    });
    toastManager.add({ type: "success", title: "Thread link copied" });
  } catch {
    toastManager.add({ type: "error", title: "Could not copy the link" });
  }
}

/**
 * Inline chip for a thread, in the composer, in sent messages and for `t3code://threads/...`
 * links in chat. Prefers the live title so a renamed thread never shows a stale label, shows
 * the thread's status and, for a thread on another environment, which one. Opens the thread on
 * click; Cmd/Ctrl-click and the context menu copy its link.
 */
export function ThreadContextChip(props: {
  record: Pick<ThreadContextRecord, "environmentId" | "threadId" | "title">;
  projectId?: ProjectId | null;
  copyMarkdown?: string;
  /** The environment the chip is shown in (default: the primary one). A thread anywhere else names its environment. */
  currentEnvironmentId?: EnvironmentId | null | undefined;
  unreadable?: boolean;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props.record;
  const navigate = useNavigate();
  const threadRef = { environmentId, threadId };
  const shell = useQuietThreadShell(threadRef);
  const environment = useEnvironment(environmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const currentEnvironmentId = props.currentEnvironmentId ?? primaryEnvironmentId;
  const lookup = useEnvironmentQuery(
    shell === null && props.projectId === undefined
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  const metadata = lookup.data?.[threadId];
  const projectId = shell?.projectId ?? props.projectId ?? metadata?.projectId;
  const project = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(project, groupingSettings);
  const title = shell?.title?.trim() || metadata?.title.trim() || props.record.title;

  const view = useOwnerWindow();
  const status = shell ? THREAD_LINK_STATUS[resolveThreadLinkStatus(shell)] : null;
  const environmentLabel =
    currentEnvironmentId !== null && currentEnvironmentId !== environmentId
      ? (environment?.label ?? null)
      : null;
  const href = formatThreadDeepLink({ environmentId, threadId });
  const openThread = () =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        resolveThreadOpenRoute({ environmentId, threadId }, shell, view !== window),
      ),
    });

  const onClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      event.stopPropagation();
      void copyThreadLink(href);
      return;
    }
    if (shell?.lineage.sideChat !== true || event.button !== 0) return;
    if (event.shiftKey || event.altKey) return;
    // A side chat opens as a tab beside its parent, not as its own page.
    event.preventDefault();
    openThread();
  };
  const onContextMenu = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    const api = readLocalApi();
    if (!api) return;
    event.preventDefault();
    event.stopPropagation();
    void api.contextMenu
      .show(
        [
          { id: "open", label: "Open thread" },
          { id: "copy-link", label: "Copy link", icon: "copy" },
        ],
        { x: event.clientX, y: event.clientY },
      )
      .then((action) => {
        if (action === "open") openThread();
        else if (action === "copy-link") void copyThreadLink(href);
      })
      .catch(() => undefined);
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="thread"
            {...(props.unreadable
              ? { state: "invalid" as const }
              : shell || metadata
                ? {}
                : { state: "unresolved" as const })}
            render={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId }}
                draggable={false}
                onClick={onClick}
                onContextMenu={onContextMenu}
              />
            }
            aria-label={
              status
                ? gt`Thread, ${{ title }}, ${{ status: status.label }}`
                : gt`Thread, ${{ title }}`
            }
            data-markdown-copy={props.copyMarkdown}
            className={cn("no-underline", !shell && !metadata && "text-muted-foreground")}
          >
            {project ? (
              <ProjectFavicon
                project={project}
                fallbackProjects={iconFallbacks}
                className="size-[1em] self-center"
              />
            ) : (
              <MessagesSquareIcon />
            )}
            <ContextChipLabel dir={textDirection(title)}>{title}</ContextChipLabel>
            {environmentLabel ? (
              <span className="shrink-0 font-normal text-muted-foreground">{environmentLabel}</span>
            ) : null}
            {status ? (
              <span
                aria-hidden="true"
                data-thread-status={status.label}
                className={cn("size-[0.45em] shrink-0 rounded-full", status.dotClass)}
              />
            ) : null}
          </ContextChip>
        }
      />
      <ThreadHoverCardPopup side="top">
        <ThreadChipHoverCard
          threadRef={threadRef}
          title={title}
          project={project}
          iconFallbacks={iconFallbacks}
          unreadable={props.unreadable === true}
        />
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}
