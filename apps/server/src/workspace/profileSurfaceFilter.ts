/**
 * Leaves other profiles' threads out of the computer and external browser state that a
 * profile-locked client receives (see ProfileVisibility). The desktop itself is shared.
 */
import * as Effect from "effect/Effect";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ComputerControlState,
  ComputerEvent,
  ComputerStateSnapshot,
} from "@t3tools/contracts/computer";
import type { ExternalBrowserEvent } from "@t3tools/contracts/externalBrowser";

export const makeProfileSurfaceFilter = (
  isThreadVisible: (threadId: ThreadId) => Effect.Effect<boolean>,
) => {
  // Entries without a local thread belong to the machine or to a linked one, so they stay.
  const keepVisible = Effect.fn("profileSurfaceFilter.keepVisible")(function* <A>(
    items: ReadonlyArray<A>,
    threadIdOf: (item: A) => ThreadId | null | undefined,
  ) {
    const ids = new Set(items.flatMap((item) => threadIdOf(item) ?? []));
    const hidden = new Set<ThreadId>();
    for (const id of ids) {
      if (!(yield* isThreadVisible(id))) hidden.add(id);
    }
    if (hidden.size === 0) return items;
    return items.filter((item) => {
      const id = threadIdOf(item);
      return id === null || id === undefined || !hidden.has(id);
    });
  });
  const byThread = <A extends { readonly threadId?: ThreadId | null | undefined }>(
    items: ReadonlyArray<A>,
  ) => keepVisible(items, (item) => item.threadId);

  const control = Effect.fn("profileSurfaceFilter.control")(function* (
    state: ComputerControlState,
  ) {
    if (state.activeThreadId === undefined || (yield* isThreadVisible(state.activeThreadId))) {
      return state;
    }
    const { activeThreadId: _thread, handoffReason: _reason, ...rest } = state;
    return rest;
  });

  const computerSnapshot = Effect.fn("profileSurfaceFilter.computerSnapshot")(function* (
    snapshot: ComputerStateSnapshot,
  ) {
    return {
      ...snapshot,
      control: yield* control(snapshot.control),
      pendingApprovals: yield* byThread(snapshot.pendingApprovals),
      grants: yield* byThread(snapshot.grants),
      recentJournal: yield* byThread(snapshot.recentJournal),
    };
  });

  /** The event as this client may see it; none when all of it belongs to another profile. */
  const computerEvent = Effect.fn("profileSurfaceFilter.computerEvent")(function* (
    event: ComputerEvent,
  ): Effect.fn.Return<ReadonlyArray<ComputerEvent>> {
    switch (event.type) {
      case "snapshot":
        return [{ ...event, snapshot: yield* computerSnapshot(event.snapshot) }];
      case "controlChanged":
        return [{ ...event, control: yield* control(event.control) }];
      case "approvalsChanged":
        return [{ ...event, pendingApprovals: yield* byThread(event.pendingApprovals) }];
      case "grantsChanged":
        return [{ ...event, grants: yield* byThread(event.grants) }];
      case "journalEntry":
        return (yield* byThread([event.entry])).length === 0 ? [] : [event];
      case "hostChanged":
        return [event];
    }
  });

  const externalBrowserEvent = Effect.fn("profileSurfaceFilter.externalBrowserEvent")(function* (
    event: ExternalBrowserEvent,
  ) {
    const hosts = yield* Effect.forEach(event.snapshot.hosts, (host) =>
      Effect.gen(function* () {
        return {
          ...host,
          tabs: yield* byThread(host.tabs),
          pendingApprovals: yield* byThread(host.pendingApprovals),
        };
      }),
    );
    const threadBindings = yield* byThread(event.snapshot.threadBindings);
    return { ...event, snapshot: { ...event.snapshot, hosts, threadBindings } };
  });

  /** Unknown approvals count as visible, so the owning service reports them as gone. */
  const isApprovalVisible = Effect.fn("profileSurfaceFilter.isApprovalVisible")(function* <E>(
    pending: Effect.Effect<
      ReadonlyArray<{ readonly approvalId: string; readonly threadId?: ThreadId }>,
      E
    >,
    approvalId: string,
  ) {
    const threadId = (yield* pending).find((item) => item.approvalId === approvalId)?.threadId;
    return threadId === undefined || (yield* isThreadVisible(threadId));
  });

  return { isApprovalVisible, computerSnapshot, computerEvent, externalBrowserEvent };
};
