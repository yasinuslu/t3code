import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, type ServerProvider } from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  checkClaudeCodeProfiles,
  probeClaudeWorkspaceSnapshot,
} from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

it.effect("probes each code profile's account with that profile's config dir", () =>
  Effect.gen(function* () {
    const seen: Array<string | undefined> = [];
    const cwds: Array<string> = [];
    const accounts: Record<
      string,
      { email?: string; subscriptionType?: string; tokenSource: string }
    > = {
      "/home/dev/.claude-work": {
        email: "dev@example.com",
        subscriptionType: "max",
        tokenSource: "claude.ai",
      },
      "/home/dev/.claude-home": { tokenSource: "none" },
    };
    const profiles = yield* checkClaudeCodeProfiles(
      [
        { name: "work", root: "/home/dev/code/work", claudeConfigDir: "/home/dev/.claude-work" },
        { name: "home", root: "/home/dev/code/home", claudeConfigDir: "/home/dev/.claude-home" },
        { name: "plain", root: "/home/dev/code/plain", claudeConfigDir: undefined },
        {
          name: "broken",
          root: "/home/dev/code/broken",
          claudeConfigDir: "/home/dev/.claude-broken",
        },
      ],
      (environment, cwd) =>
        Effect.sync(() => {
          seen.push(environment.CLAUDE_CONFIG_DIR);
          cwds.push(cwd);
          const account = accounts[environment.CLAUDE_CONFIG_DIR ?? ""];
          return account
            ? {
                email: account.email,
                subscriptionType: account.subscriptionType,
                tokenSource: account.tokenSource,
                apiKeySource: undefined,
                apiProvider: "firstParty",
                slashCommands: [],
              }
            : undefined;
        }),
      { HOME: "/home/dev", CLAUDE_CONFIG_DIR: "/home/dev/.claude" },
    );

    assert.deepEqual(seen.toSorted(), [
      "/home/dev/.claude-broken",
      "/home/dev/.claude-home",
      "/home/dev/.claude-work",
    ]);
    assert.deepEqual(cwds.toSorted(), [
      "/home/dev/code/broken",
      "/home/dev/code/home",
      "/home/dev/code/work",
    ]);
    assert.deepEqual(
      profiles.map((profile) => [profile.name, profile.status, profile.auth.status]),
      [
        ["work", "ready", "authenticated"],
        ["home", "error", "unauthenticated"],
        ["plain", "warning", "unknown"],
        ["broken", "warning", "unknown"],
      ],
    );
    assert.equal(profiles[0]?.auth.email, "dev@example.com");
    assert.equal(profiles[0]?.auth.label, "Claude Max Subscription");
    assert.equal(profiles[0]?.configDir, "/home/dev/.claude-work");
    assert.equal(profiles[2]?.configDir, undefined);
  }),
);

it.effect("keeps the machine's slash commands while a workspace probe fails", () =>
  Effect.gen(function* () {
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () => Promise.reject(new Error("probe timed out")),
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      {
        skills: [],
        slashCommands: [{ name: "compact" }, { name: "code-review" }],
      } as unknown as ServerProvider,
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "code-review"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps slash commands whose argument hint Claude Code sends as an array", () =>
  Effect.gen(function* () {
    // Claude Code 2.1.80 sends a plugin's unquoted `argument-hint: [setup|restore|status]` this way.
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () =>
            Promise.resolve({
              commands: [
                { name: "review", description: "Review code", argumentHint: "" },
                {
                  name: "mem:backup-setup",
                  description: "Backup",
                  argumentHint: ["setup|restore|status"],
                },
              ],
            }),
          close: () => undefined,
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      { skills: [], slashCommands: [] } as unknown as ServerProvider,
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "review", "mem:backup-setup"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
