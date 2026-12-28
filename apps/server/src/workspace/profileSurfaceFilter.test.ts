import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeProfileSurfaceFilter } from "./profileSurfaceFilter.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComputerEvent, ComputerStateSnapshot } from "@t3tools/contracts/computer";
import type { ExternalBrowserEvent } from "@t3tools/contracts/externalBrowser";

const mine = ThreadId.make("thread-mine");
const other = ThreadId.make("thread-other");
const now = "2026-12-23T00:00:00.000Z";
const filter = makeProfileSurfaceFilter((id) => Effect.succeed(id !== other));

const approval = (approvalId: string, threadId?: ThreadId) => ({
  approvalId,
  ...(threadId ? { threadId } : {}),
  target: "app",
  appName: "App",
  tier: "act" as const,
  actionSummary: "click",
  createdAt: now,
});
const journal = (id: string, threadId: ThreadId) => ({
  id,
  threadId,
  surface: "computer" as const,
  target: "app",
  tool: "computer_act",
  summary: "secret",
  tier: "act" as const,
  ok: true,
  timestamp: now,
});
const control = {
  controller: "agent" as const,
  generation: 1,
  pausedByHandoff: true,
  handoffReason: "secret",
  activeThreadId: other,
  updatedAt: now,
};

describe("makeProfileSurfaceFilter", () => {
  it.effect("keeps another profile's computer activity off a locked client", () =>
    Effect.gen(function* () {
      const snapshot: ComputerStateSnapshot = {
        enabled: true,
        host: { platform: "linux", running: true },
        control,
        windows: [],
        apps: [],
        pendingApprovals: [approval("a", mine), approval("b", other), approval("c")],
        grants: [],
        recentJournal: [journal("a", mine), journal("b", other)],
        updatedAt: now,
      };
      const events: ReadonlyArray<ComputerEvent> = [
        { type: "snapshot", snapshot },
        { type: "controlChanged", control },
        { type: "approvalsChanged", pendingApprovals: snapshot.pendingApprovals },
        { type: "journalEntry", entry: journal("b", other) },
      ];
      const seen = (yield* Effect.forEach(events, filter.computerEvent)).flat();

      expect(seen.map((event) => event.type)).toEqual([
        "snapshot",
        "controlChanged",
        "approvalsChanged",
      ]);
      expect(JSON.stringify(seen)).not.toMatch(/thread-other|"b"/);
      expect(seen[2]).toMatchObject({
        pendingApprovals: [{ approvalId: "a" }, { approvalId: "c" }],
      });
      expect(seen[1]).not.toHaveProperty("control.handoffReason");

      const pending = Effect.succeed(snapshot.pendingApprovals);
      expect(yield* filter.isApprovalVisible(pending, "a")).toBe(true);
      expect(yield* filter.isApprovalVisible(pending, "b")).toBe(false);
    }),
  );

  it.effect("keeps another profile's browser tabs and bindings off a locked client", () =>
    Effect.gen(function* () {
      const event = {
        type: "snapshot",
        snapshot: {
          hosts: [
            {
              clientId: "browser",
              sessionId: "session",
              label: "Browser",
              browserName: "Chrome",
              os: "linux",
              loopbackShared: true,
              connectedAt: now,
              tabs: [mine, other, null].map((threadId, index) => ({
                tabId: `tab-${index}`,
                threadId,
                handedOver: false,
                url: null,
                title: null,
                active: false,
                visible: false,
              })),
              pendingApprovals: [],
            },
          ],
          threadBindings: [
            { threadId: mine, clientId: "browser" },
            { threadId: other, clientId: "browser" },
          ],
        },
      } as ExternalBrowserEvent;
      const { snapshot } = yield* filter.externalBrowserEvent(event);

      expect(snapshot.hosts[0]?.tabs.map((tab) => tab.threadId)).toEqual([mine, null]);
      expect(snapshot.threadBindings.map((binding) => binding.threadId)).toEqual([mine]);
    }),
  );
});
