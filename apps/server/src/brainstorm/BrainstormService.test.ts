// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ManagerRole from "./ManagerRole.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagerScope from "../mcp/ManagerScope.ts";
import {
  BrainstormService,
  fallbackManagerProject,
  layerWithManagerScope,
} from "./BrainstormService.ts";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

const at = (iso: string) => DateTime.makeUnsafe(iso);

const project = (id: string, root: string): OrchestrationProjectShell => ({
  id: ProjectId.make(id),
  title: NodePath.basename(root),
  workspaceRoot: root,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
});

const thread = (
  id: string,
  projectId: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  createdBy: "user",
  creationSource: "web",
  id: ThreadId.make(id),
  projectId: ProjectId.make(projectId),
  title: `Thread ${id}`,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
  forkedFrom: null,
  activeProviderThreadId: null,
  latestRunId: null,
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  pendingBackgroundTasks: [],
  providerInstanceHistory: [],
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: at("2026-09-01T00:00:00.000Z"),
  updatedAt: at("2026-09-20T00:00:00.000Z"),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  deletedAt: null,
  ...overrides,
});

let home: string;
let previousHome: string | undefined;
beforeEach(() => {
  // Code profiles are read from `~/code`; each test gets its own home.
  previousHome = process.env.HOME;
  home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "brainstorm-home-"));
  process.env.HOME = home;
});
afterEach(() => {
  process.env.HOME = previousHome;
  NodeFS.rmSync(home, { recursive: true, force: true });
});

let uuidCounter = 0;
const testCrypto = SecureRandom.make((size) =>
  new Uint8Array(size).map((_, index) => (index + uuidCounter++) % 256),
);

/** A service on in-memory projects and threads that records every launch and command. */
const makeHarness = Effect.fn("makeBrainstormServiceHarness")(function* (input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** Assistant answers by run ordinal, oldest first; one thread is enough here. */
  readonly answersByRun?: ReadonlyArray<ReadonlyArray<{ text: string; streaming?: boolean }>>;
  readonly statusReport?: { readonly text: string; readonly updatedAt: string };
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
}) {
  const projects = yield* Ref.make(input.projects);
  const threads = yield* Ref.make(input.threads);
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
  const launched = yield* Ref.make<ReadonlyArray<ModelSelection>>([]);
  const baseDir = NodeFS.mkdtempSync(NodePath.join(home, "t3-"));

  const deps = Layer.mergeAll(
    ServerConfig.layerTest(home, baseDir),
    ServerSettings.layerTest(input.settings),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
    }),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    Layer.mock(ProjectService.ProjectService)({
      listShells: () => Ref.get(projects),
      create: (created) =>
        Ref.update(projects, (current) => [
          ...current,
          project(created.projectId ?? "created", created.workspaceRoot),
        ]).pipe(Effect.as({} as never)),
      getShell: (projectId) =>
        Ref.get(projects).pipe(
          Effect.map((current) =>
            Option.fromNullishOr(current.find((candidate) => candidate.id === projectId)),
          ),
        ),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (launch) =>
        Ref.update(launched, (current) => [...current, launch.modelSelection]).pipe(
          Effect.andThen(
            Ref.update(threads, (current) => [
              ...current,
              thread(launch.threadId ?? "launched", launch.projectId, {
                title: launch.title ?? "",
              }),
            ]),
          ),
          Effect.as({} as never),
        ),
    }),
    Layer.mock(OrchestratorV2)({
      getShellSnapshot: () =>
        Ref.get(threads).pipe(
          Effect.map((current) => ({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: current,
            archivedThreads: [],
          })),
        ),
      getThreadShell: (threadId) =>
        Ref.get(threads).pipe(
          Effect.map((current) => current.find((candidate) => candidate.id === threadId) ?? null),
        ),
      getThreadRecords: ((
        threadId: ThreadId,
        fields: ReadonlyArray<string>,
        filter?: {
          readonly messageRunIds?: ReadonlyArray<string>;
        },
      ) => {
        const runs = (input.answersByRun ?? []).map((_, index) => ({
          id: RunId.make(`run-${index + 1}`),
          ordinal: index + 1,
          // Run n starts at hour n of the day.
          requestedAt: at(`2026-10-06T0${index + 1}:00:00.000Z`),
          startedAt: null,
        }));
        if (fields.includes("runs")) {
          const thread = input.statusReport ? { statusReport: input.statusReport } : {};
          return Effect.succeed({ thread, runs } as never);
        }
        const run = runs.find((candidate) => filter?.messageRunIds?.includes(candidate.id));
        const answers = run ? (input.answersByRun?.[run.ordinal - 1] ?? []) : [];
        return Effect.succeed({
          thread: {},
          messages: answers.map((answer, index) => ({
            threadId,
            runId: run?.id ?? null,
            role: "assistant",
            text: answer.text,
            streaming: answer.streaming ?? false,
            createdAt: at(`2026-10-06T10:0${index}:00.000Z`),
          })),
        } as never);
      }) as never,
      dispatch: (command) =>
        Ref.update(commands, (current) => [...current, command]).pipe(Effect.as({} as never)),
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

  const services = yield* Layer.build(layerWithManagerScope.pipe(Layer.provide(deps)));
  const brainstorm = Context.get(services, BrainstormService);
  const managerScope = Effect.succeed(Context.get(services, ManagerScope.ManagerScope));
  const pins = Ref.get(commands).pipe(
    Effect.map((current) =>
      current.flatMap((command) => (command.type === "thread.pin" ? [command.threadId] : [])),
    ),
  );
  return { brainstorm, threads, pins, baseDir, managerScope, launched };
});

describe("BrainstormService managers", () => {
  /** Two code profiles with brains, each with an app project; `home` sorts first, so it is the default. */
  const twoProfiles = () => {
    const homeBrain = NodePath.join(home, "code", "home", "home-brain");
    const workBrain = NodePath.join(home, "code", "work", "work-brain");
    const homeApp = NodePath.join(home, "code", "home", "app");
    const workApp = NodePath.join(home, "code", "work", "app");
    for (const directory of [homeBrain, workBrain, homeApp, workApp]) {
      NodeFS.mkdirSync(directory, { recursive: true });
    }
    return {
      homeBrain,
      workBrain,
      projects: [
        project("p-home-brain", homeBrain),
        project("p-work-brain", workBrain),
        project("p-home-app", homeApp),
        project("p-work-app", workApp),
      ],
    };
  };

  it.effect("each profile gets its own manager in its brain, pinned once and kept", () =>
    Effect.gen(function* () {
      const { homeBrain, workBrain, projects } = twoProfiles();
      const harness = yield* makeHarness({ projects, threads: [] });

      // All without a profile opens the default profile's manager.
      const homeManager = yield* harness.brainstorm.open({ spaceId: "all" });
      expect(homeManager.projectId).toBe("p-home-brain");
      expect(homeManager.brainPath).toBe(homeBrain);
      const workManager = yield* harness.brainstorm.open({ spaceId: "all", profile: "work" });
      expect(workManager.projectId).toBe("p-work-brain");
      expect(workManager.brainPath).toBe(workBrain);
      expect(workManager.threadId).not.toBe(homeManager.threadId);
      const titles = (yield* Ref.get(harness.threads)).map((candidate) => candidate.title);
      expect(titles).toEqual(["Manager · home", "Manager · work"]);
      expect(yield* harness.pins).toEqual([homeManager.threadId, workManager.threadId]);

      const again = yield* harness.brainstorm.open({ spaceId: "all", profile: "work" });
      expect(again.threadId).toBe(workManager.threadId);
      expect(yield* harness.pins).toEqual([homeManager.threadId, workManager.threadId]);

      const state = Option.getOrThrow(yield* Stream.runHead(harness.brainstorm.stateChanges));
      expect(state.managerThreadIdsByProfile).toEqual({
        home: homeManager.threadId,
        work: workManager.threadId,
      });
      expect(state.hiddenThreadIds).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("a deleted or archived manager is not reported, and opening starts a new one", () =>
    Effect.gen(function* () {
      const { projects } = twoProfiles();
      const harness = yield* makeHarness({ projects, threads: [] });
      const gone = yield* harness.brainstorm.open({ spaceId: "all", profile: "home" });
      const archived = yield* harness.brainstorm.open({ spaceId: "all", profile: "work" });
      yield* Ref.update(harness.threads, (current) =>
        current
          .filter((candidate) => candidate.id !== gone.threadId)
          .map((candidate) =>
            candidate.id === archived.threadId
              ? { ...candidate, archivedAt: at("2026-10-09T09:05:15.354Z") }
              : candidate,
          ),
      );

      const state = Option.getOrThrow(yield* Stream.runHead(harness.brainstorm.stateChanges));
      expect(state.managerThreadIdsByProfile).toEqual({});
      const fresh = yield* harness.brainstorm.open({ spaceId: "all", profile: "home" });
      expect(fresh.threadId).not.toBe(gone.threadId);
      const reopened = yield* harness.brainstorm.open({ spaceId: "all", profile: "work" });
      expect(reopened.threadId).not.toBe(archived.threadId);
    }).pipe(Effect.scoped),
  );

  it.effect("a manager starts on an account of its own profile, not the default one", () =>
    Effect.gen(function* () {
      const { projects } = twoProfiles();
      const account = (instanceId: string, profile: string): ServerProvider => ({
        instanceId: ProviderInstanceId.make(instanceId),
        driver: ProviderDriverKind.make("claudeAgent"),
        configDir: {
          path: NodePath.join(home, "code", profile, "claude"),
          displayPath: "~",
          profile,
        },
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-10-13T11:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      });
      const harness = yield* makeHarness({
        projects,
        threads: [],
        providers: [account("claude_home", "home"), account("claude_work", "work")],
        settings: {
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("claude_home"),
            model: "claude-opus-5-5",
          },
        },
      });

      yield* harness.brainstorm.open({ spaceId: "all", profile: "home" });
      yield* harness.brainstorm.open({ spaceId: "all", profile: "work" });
      expect(yield* Ref.get(harness.launched)).toEqual([
        { instanceId: "claude_home", model: "claude-opus-5-5" },
        { instanceId: "claude_work", model: "claude-opus-5-5" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("the manager from before per-profile managers stays its brain profile's manager", () =>
    Effect.gen(function* () {
      const brain = NodePath.join(home, "code", "home", "home-brain");
      const harness = yield* makeHarness({
        projects: [project("p-brain", brain)],
        threads: [thread("t-work", "p-brain")],
      });
      // No brain yet: the single manager starts in the project used most recently.
      const legacy = yield* harness.brainstorm.open({ spaceId: "all" });
      expect(legacy.projectId).toBe("p-brain");

      NodeFS.mkdirSync(brain, { recursive: true });
      const adopted = yield* harness.brainstorm.open({ spaceId: "all", profile: "home" });
      expect(adopted.threadId).toBe(legacy.threadId);
      expect(yield* harness.pins).toEqual([legacy.threadId]);
      const state = Option.getOrThrow(yield* Stream.runHead(harness.brainstorm.stateChanges));
      expect(state.managerThreadIdsByProfile).toEqual({ home: legacy.threadId });
      expect(state.threadIdsBySpaceId.all).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("hides brainstorm chats that are not managers", () =>
    Effect.gen(function* () {
      const { projects } = twoProfiles();
      const harness = yield* makeHarness({ projects, threads: [] });
      yield* harness.brainstorm.syncSpaces({
        spaces: [
          { id: "all", name: "All", kind: "all", profile: null },
          { id: "space-ideas", name: "Ideas", kind: "custom", profile: null },
          { id: "other", name: "Other", kind: "other", profile: null },
        ],
        customSpaceIdsByProjectId: {},
      });
      const manager = yield* harness.brainstorm.open({ spaceId: "all" });
      const ideas = yield* harness.brainstorm.open({ spaceId: "space-ideas" });

      const state = Option.getOrThrow(yield* Stream.runHead(harness.brainstorm.stateChanges));
      expect(state.managerThreadIdsByProfile).toEqual({ home: manager.threadId });
      expect(state.hiddenThreadIds).toEqual([ideas.threadId]);
    }).pipe(Effect.scoped),
  );

  it.effect("a manager reads its profile's MANAGER.md, else the default profile's", () =>
    Effect.gen(function* () {
      const { homeBrain, workBrain, projects } = twoProfiles();
      NodeFS.writeFileSync(NodePath.join(homeBrain, "MANAGER.md"), "Shared rules.\n");
      const harness = yield* makeHarness({ projects, threads: [] });
      const role = yield* ManagerRole.ManagerRole;
      const homeManager = yield* harness.brainstorm.open({ spaceId: "all", profile: "home" });
      const workManager = yield* harness.brainstorm.open({ spaceId: "all", profile: "work" });

      const fallback = yield* role.instructionsFor(workManager.threadId);
      expect(fallback?.slice(0, ManagerRole.MANAGER_INSTRUCTIONS.length)).toEqual(
        ManagerRole.MANAGER_INSTRUCTIONS,
      );
      expect(fallback).toContain(ManagerRole.profileScopeInstruction("work"));
      expect(fallback?.at(-1)).toContain("Shared rules.");

      NodeFS.writeFileSync(NodePath.join(workBrain, "MANAGER.md"), "Work rules.\n");
      const own = yield* role.instructionsFor(workManager.threadId);
      expect(own?.at(-1)).toContain("Work rules.");
      expect(own?.join("\n")).not.toContain("Shared rules.");
      expect((yield* role.instructionsFor(homeManager.threadId))?.at(-1)).toContain(
        "Shared rules.",
      );
      expect(yield* role.instructionsFor(ThreadId.make("not-a-manager"))).toBeNull();

      const prompt = ManagerRole.withManagerRole("hi", own ?? []);
      expect(prompt).toMatch(/^<t3_code_manager_role>[\s\S]*<user_request>\nhi\n<\/user_request>$/);
      expect(ManagerRole.withManagerRole("/compact", own ?? [])).toBe("/compact");

      const providerThreadId = ProviderThreadId.make("pt-1");
      const run1 = {
        id: RunId.make("r-1"),
        ordinal: 1,
        rootNodeId: NodeId.make("n-1"),
        userMessageId: MessageId.make("m-compact"),
      };
      const run2 = {
        id: RunId.make("r-2"),
        ordinal: 2,
        rootNodeId: NodeId.make("n-2"),
        userMessageId: MessageId.make("m-hi"),
      };
      const attempt1 = { id: RunAttemptId.make("a-1"), runId: run1.id };
      const attempt2 = { id: RunAttemptId.make("a-2"), runId: run2.id };
      const turn1 = {
        id: ProviderTurnId.make("turn-1"),
        providerThreadId,
        runAttemptId: attempt1.id,
        nodeId: run1.rootNodeId,
      };
      const turn2 = {
        id: ProviderTurnId.make("turn-2"),
        providerThreadId,
        runAttemptId: attempt2.id,
        nodeId: run2.rootNodeId,
      };
      const compactionMessageIds = new Set(["m-compact"]);

      // On turn 1 (first turn, /compact): not yet delivered
      expect(
        ManagerRole.hasDeliveredRole({
          providerTurns: [],
          providerThreadId,
          attempts: [attempt1],
          runs: [run1],
          compactionMessageIds,
          currentRunOrdinal: 1,
        }),
      ).toBe(false);

      // On turn 2 (after /compact): not yet delivered because turn 1 was compaction
      expect(
        ManagerRole.hasDeliveredRole({
          providerTurns: [turn1],
          providerThreadId,
          attempts: [attempt1, attempt2],
          runs: [run1, run2],
          compactionMessageIds,
          currentRunOrdinal: 2,
        }),
      ).toBe(false);

      // On turn 3 (after "hi"): delivered!
      expect(
        ManagerRole.hasDeliveredRole({
          providerTurns: [turn1, turn2],
          providerThreadId,
          attempts: [attempt1, attempt2],
          runs: [run1, run2],
          compactionMessageIds,
          currentRunOrdinal: 3,
        }),
      ).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("a manager's thread tools reach only its profile's projects", () =>
    Effect.gen(function* () {
      const { projects } = twoProfiles();
      const harness = yield* makeHarness({ projects, threads: [] });
      const workManager = yield* harness.brainstorm.open({ spaceId: "all", profile: "work" });
      const scope = yield* harness.managerScope;

      const reach = yield* scope.reachableProjectIds(workManager.threadId);
      expect([...(reach ?? [])].toSorted()).toEqual(["p-work-app", "p-work-brain"]);
      expect(yield* scope.reachableProjectIds(ThreadId.make("not-a-manager"))).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("starts without a brain in the most recently used project and stays there", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        projects: [project("p-old", "/work/old"), project("p-new", "/work/new")],
        threads: [
          thread("t-old", "p-old", { updatedAt: at("2026-09-01T00:00:00.000Z") }),
          thread("t-new", "p-new", { updatedAt: at("2026-10-01T00:00:00.000Z") }),
        ],
      });

      const first = yield* harness.brainstorm.open({ spaceId: "all" });
      expect(first.projectId).toBe("p-new");
      expect(first.brainPath).toBe("/work/new");
      const created = (yield* Ref.get(harness.threads)).find(
        (candidate) => candidate.id === first.threadId,
      );
      expect(created?.title).toBe("Manager");

      // Activity elsewhere does not move the manager.
      yield* Ref.update(harness.threads, (current) => [
        ...current,
        thread("t-later", "p-old", { updatedAt: at("2026-10-05T00:00:00.000Z") }),
      ]);
      const second = yield* harness.brainstorm.open({ spaceId: "all" });
      expect(second.threadId).toBe(first.threadId);
      // That manager reaches every project.
      const reach = yield* (yield* harness.managerScope).reachableProjectIds(first.threadId);
      expect([...(reach ?? [])].toSorted()).toEqual(["p-new", "p-old"]);
    }).pipe(Effect.scoped),
  );
});

describe("fallbackManagerProject", () => {
  it("picks the project with the newest thread, else the first project", () => {
    const projects = [project("a", "/a"), project("b", "/b")];
    expect(
      fallbackManagerProject(projects, [
        { projectId: ProjectId.make("a"), updatedAt: at("2026-01-01T00:00:00.000Z") },
        { projectId: ProjectId.make("b"), updatedAt: at("2026-02-01T00:00:00.000Z") },
      ])?.id,
    ).toBe("b");
    expect(fallbackManagerProject(projects, [])?.id).toBe("a");
    expect(fallbackManagerProject([], [])).toBeUndefined();
  });
});
