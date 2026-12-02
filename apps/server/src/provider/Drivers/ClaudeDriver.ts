import {
  ClaudeSettings,
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import type { SlashCommand as ClaudeSlashCommand } from "@anthropic-ai/claude-agent-sdk";
import * as Cache from "effect/Cache";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";

import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  createClaudeAdapterV2,
  resolveClaudeModeAvailability,
  type ClaudeAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";
import { claudeUsageReader } from "./claudeUsage.ts";
import {
  claudeRateLimitEventsToLimits,
  makeClaudeScopedLimitNames,
  recordClaudeUsageResponse,
} from "../claudeUsageLimits.ts";
import * as ClaudeResetCredits from "../claudeResetCredits.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import {
  checkClaudeCodeProfiles,
  checkClaudeProviderStatus,
  claudeSlashCommands,
  isClaudeOauthTokenCapabilities,
  makeClaudeWorkspaceCatalog,
  makePendingClaudeProvider,
  pingClaudeRateLimits,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  type ClaudeCapabilitiesProbe,
} from "../ClaudeProvider.ts";
import { readProviderStatusCache, resolveProviderStatusCachePath } from "../providerStatusCache.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import {
  resolveClaudeModelCatalog,
  scopeClaudeUpgradeMessageToChannel,
} from "../ClaudeModelCatalog.ts";
import {
  makeClaudeCodeModelRoutes,
  resolveClaudeModelSettingsKey,
} from "../ClaudeCodeModelRoutes.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { enrichProviderSnapshotWithVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  describeClaudeConfigDir,
  isClaudeConfigDirInherited,
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";
import { discoverClaudeSkills } from "./ClaudeSkills.ts";
import {
  makeClaudeConfigDirResolver,
  type ResolvedClaudeConfigDir,
} from "./ClaudeConfigDirCommand.ts";
import { CodeProfiles } from "../CodeProfiles.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeClaudeMaintenanceResolution } from "./ClaudeMaintenance.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const CAPABILITIES_PROBE_TTL = Duration.minutes(5);

const withoutUsage = (capabilities: ClaudeCapabilitiesProbe): ClaudeCapabilitiesProbe => {
  const result = { ...capabilities };
  delete result.usage;
  return result;
};

// Opening Limits refreshes usage, so the ping for a token sign-in with no live data is throttled.
const RATE_LIMIT_PING_MIN_MS = 15 * 60_000;

function activeUsageLimits(
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
): ServerProviderUsageLimits | undefined {
  if (!limits || limits.unavailable) return undefined;
  const windows = limits.windows.filter((window) => {
    if (window.resetsAt === undefined) return true;
    const resetsAt = Date.parse(window.resetsAt);
    return !Number.isFinite(resetsAt) || resetsAt > nowMs;
  });
  return windows.length > 0 ? { ...limits, windows } : undefined;
}

export type ClaudeDriverEnv =
  | ClaudeAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig
  // Required so a layer order that hides it fails typecheck instead of
  // silently running every session from the default ~/.claude.
  | CodeProfiles;

export const ClaudeDriver: ProviderDriver<ClaudeSettings, ClaudeDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Claude",
    supportsMultipleInstances: true,
  },
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => decodeClaudeSettings({}),
  usage: claudeUsageReader,
  create: Effect.fn("ClaudeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    usageAccess = Effect.succeed(false),
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    // The server cwd is $HOME in packaged desktop builds, and `claude`
    // wrappers that scope themselves to their cwd refuse to run there.
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
    const catalogService = yield* ModelCatalog.ModelCatalog;
    const modelCatalog = catalogService
      .current(DRIVER_KIND)
      .pipe(Effect.map(resolveClaudeModelCatalog));
    const processEnv = yield* mergeClaudeProcessEnvironment(
      { ...config, enabled },
      environment,
      process.env,
    );
    const fallbackContinuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, homeDirectory),
    } satisfies ClaudeSettings;
    const resolveMaintenance = yield* makeClaudeMaintenanceResolution({
      binaryPath: effectiveConfig.binaryPath,
      env: processEnv,
      npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const continuationGroupKey = yield* makeClaudeContinuationGroupKey(effectiveConfig, processEnv);
    const configDir = yield* resolveClaudeHomePath(effectiveConfig, processEnv);
    const accountConfigPath = yield* ClaudeResetCredits.claudeAccountConfigPath(
      effectiveConfig.homePath.trim() || processEnv.CLAUDE_CONFIG_DIR?.trim()
        ? configDir
        : undefined,
    );
    const codeProfiles = yield* CodeProfiles;
    const configDirResolver = yield* makeClaudeConfigDirResolver(effectiveConfig, processEnv, {
      codeProfiles,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(Path.Path, path),
    );
    // The profile an explicit homePath belongs to, so clients can keep the
    // instance out of other profiles' projects (see profileGuard).
    const instanceProfile = isClaudeConfigDirInherited(effectiveConfig)
      ? undefined
      : yield* codeProfiles.profileOf(configDir);
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey,
      configDir: describeClaudeConfigDir(configDir, instanceProfile),
      configDirInherited: isClaudeConfigDirInherited(effectiveConfig),
    });

    const scopedLimitNames = yield* makeClaudeScopedLimitNames;
    const workspaceCatalog = yield* makeClaudeWorkspaceCatalog;
    // `/reload-skills` or `/reload-plugins` in a session republishes that workspace's `/` menu.
    const onCommandsChanged = Effect.fn("ClaudeDriver.onCommandsChanged")(
      function* (input: {
        readonly cwd: string;
        readonly commands: ReadonlyArray<ClaudeSlashCommand>;
        readonly environment: NodeJS.ProcessEnv;
        readonly projectConfigDir: ResolvedClaudeConfigDir | undefined;
      }) {
        const [existing, skills, checkedAt] = yield* Effect.all([
          workspaceCatalog.get(input.cwd),
          discoverClaudeSkills(effectiveConfig, input.cwd, input.environment),
          Effect.map(DateTime.now, DateTime.formatIso),
        ]);
        const workspaceConfigDir = input.projectConfigDir
          ? describeClaudeConfigDir(input.projectConfigDir.path, input.projectConfigDir.profile)
          : existing?.configDir;
        yield* workspaceCatalog.upsert({
          cwd: input.cwd,
          checkedAt,
          slashCommands: claudeSlashCommands(input.commands),
          skills,
          ...(workspaceConfigDir ? { configDir: workspaceConfigDir } : {}),
        });
      },
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    // The SDK's user source is the host's home, not a custom one; same rule as the adapter.
    const customHome =
      effectiveConfig.homePath.trim().length > 0 ||
      processEnv.CLAUDE_CONFIG_DIR !== (yield* HostProcess.Environment).CLAUDE_CONFIG_DIR;
    // Only a successful probe records routes, so a failed one never sends turns back to slugs
    // the backend rejects.
    const modelRoutes = yield* makeClaudeCodeModelRoutes(
      (cwd) =>
        resolveClaudeModelSettingsKey(
          customHome ? ["project", "local"] : ["user", "project", "local"],
          cwd,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      stateDir,
    );
    // Retain reports until the registry subscribes; end its listener on teardown.
    const workspaceRescans = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(workspaceRescans));
    const cachedStatus = yield* resolveProviderStatusCachePath({
      cacheDir: host.paths.providerStatusCacheDir,
      instanceId,
    }).pipe(
      Effect.flatMap(readProviderStatusCache),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const createdAtMs = yield* Clock.currentTimeMillis;
    const seededLiveUsage =
      cachedStatus?.instanceId === instanceId &&
      cachedStatus.driver === DRIVER_KIND &&
      cachedStatus.auth.status === "authenticated" &&
      cachedStatus.auth.type === "oauthToken"
        ? activeUsageLimits(cachedStatus.usageLimits, createdAtMs)
        : undefined;
    // Remembered limits belong to one account; a different signed-in email drops them.
    const lastLiveUsage = yield* Ref.make<
      { readonly limits: ServerProviderUsageLimits; readonly email: string | undefined } | undefined
    >(
      seededLiveUsage
        ? { limits: seededLiveUsage, email: cachedStatus?.auth.email?.toLowerCase() }
        : undefined,
    );
    const rememberUsage = (limits: ServerProviderUsageLimits, email: string | undefined) =>
      Ref.set(lastLiveUsage, { limits, email: email?.toLowerCase() });
    const recallUsage = Effect.fn("ClaudeDriver.recallUsage")(function* (
      email: string | undefined,
    ) {
      const remembered = yield* Ref.get(lastLiveUsage);
      if (!remembered) return undefined;
      if (email && remembered.email && email.toLowerCase() !== remembered.email) {
        yield* Ref.set(lastLiveUsage, undefined);
        return undefined;
      }
      return activeUsageLimits(remembered.limits, yield* Clock.currentTimeMillis);
    });
    const lastRateLimitPingAt = yield* Ref.make<number | undefined>(undefined);
    const orchestrationAdapter = yield* createClaudeAdapterV2(
      {
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config,
      },
      {
        scopedLimitNames,
        onUsageLimits: Effect.fn("ClaudeDriver.onUsageLimits")(function* (update) {
          const current = yield* snapshot.getSnapshot;
          if (current.auth.type !== "oauthToken") {
            yield* snapshot.applyUsageLimits(update);
          } else {
            // Rebuilt from unexpired windows, so a window past its reset drops out.
            const previous = yield* recallUsage(current.auth.email);
            const merged = new Map(previous?.windows.map((window) => [window.id, window] as const));
            for (const window of update.windows) {
              const existing = merged.get(window.id);
              merged.set(window.id, {
                ...window,
                ...(window.resetsAt === undefined && existing?.resetsAt !== undefined
                  ? { resetsAt: existing.resetsAt }
                  : {}),
                ...(window.windowDurationMins === undefined &&
                existing?.windowDurationMins !== undefined
                  ? { windowDurationMins: existing.windowDurationMins }
                  : {}),
              });
            }
            yield* snapshot.applyUsageLimits({
              ...update,
              windows: [...merged.values()],
              complete: true,
            });
          }
          const next = yield* snapshot.getSnapshot;
          if (
            next.usageLimits &&
            !next.usageLimits.unavailable &&
            next.usageLimits.windows.length > 0
          ) {
            yield* rememberUsage(next.usageLimits, next.auth.email);
          }
        }),
        onCommandsChanged,
        ...(configDirResolver ? { configDirResolver } : {}),
        transcriptSearchConfigDirs: codeProfiles.claudeConfigDirs.pipe(
          Effect.map((dirs) => [configDir, ...dirs.map((entry) => entry.dir)]),
        ),
        onSessionInit: (cwd) => Queue.offer(workspaceRescans, cwd).pipe(Effect.asVoid),
        modelCatalog,
        routeModelCatalog: modelRoutes.route,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Claude orchestration adapter.",
            cause,
          }),
      ),
    );
    const textGeneration = yield* makeClaudeTextGeneration(
      effectiveConfig,
      processEnv,
      modelCatalog,
      configDirResolver,
      modelRoutes.route,
    );

    // Account metadata comes from Claude's sign-in file, which T3 reads only with usage access.
    const readOauthAccount = usageAccess.pipe(
      Effect.flatMap((allowed) =>
        allowed ? ClaudeResetCredits.readClaudeOauthAccount(accountConfigPath) : Effect.undefined,
      ),
    );
    // Per-instance capabilities cache: keyed on binary + resolved HOME so
    // account-specific probes never share auth metadata across instances.
    // A transient miss may reuse the last account once, but its usage windows keep their age.
    const lastGoodCapabilities = yield* Ref.make<ClaudeCapabilitiesProbe | undefined>(undefined);
    const capabilitiesProbeCache = yield* Cache.makeWith(
      () =>
        probeClaudeCapabilities(effectiveConfig, processEnv, stateDir).pipe(
          Effect.flatMap((capabilities) =>
            readOauthAccount.pipe(
              Effect.map((oauthAccount) => {
                const workspaceId = oauthAccount?.organizationUuid?.trim() || undefined;
                const accountEmail =
                  capabilities.email === undefined && isClaudeOauthTokenCapabilities(capabilities)
                    ? oauthAccount?.emailAddress?.trim() || undefined
                    : undefined;
                return {
                  _tag: "fresh" as const,
                  capabilities: {
                    ...capabilities,
                    ...(accountEmail !== undefined ? { email: accountEmail } : {}),
                    ...(workspaceId !== undefined ? { workspaceId } : {}),
                  },
                };
              }),
            ),
          ),
          Effect.tap(({ capabilities }) =>
            Ref.set(lastGoodCapabilities, capabilities).pipe(
              Effect.andThen(modelRoutes.record(capabilities.models ?? [])),
            ),
          ),
          Effect.ensuring(modelRoutes.settle),
          Effect.catch((error) =>
            Ref.getAndSet(lastGoodCapabilities, undefined).pipe(
              Effect.flatMap((capabilities) =>
                capabilities === undefined
                  ? Effect.fail(error)
                  : readOauthAccount.pipe(
                      Effect.flatMap((oauthAccount) =>
                        (oauthAccount?.organizationUuid?.trim() || undefined) ===
                        capabilities.workspaceId
                          ? Effect.succeed({
                              _tag: "fallback" as const,
                              capabilities: withoutUsage(capabilities),
                            })
                          : Effect.fail(error),
                      ),
                    ),
              ),
            ),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      {
        capacity: 1,
        timeToLive: (exit) =>
          // Only fresh usage earns the TTL; failures, fallbacks and usage-less probes retry.
          Exit.isSuccess(exit) &&
          exit.value._tag === "fresh" &&
          exit.value.capabilities.usage !== undefined
            ? CAPABILITIES_PROBE_TTL
            : Duration.zero,
      },
    );
    const capabilitiesCacheKey = yield* makeClaudeCapabilitiesCacheKey(
      effectiveConfig,
      stateDir,
      processEnv,
    );
    // A probe holds the organization ID only if access was allowed, so a changed answer probes again.
    const resolveCapabilities = usageAccess.pipe(
      Effect.flatMap((allowed) =>
        Cache.get(capabilitiesProbeCache, `${capabilitiesCacheKey}\0${allowed}`),
      ),
      Effect.map((result) => result.capabilities),
    );

    // An instance without its own config dir picks one per thread from the
    // code profiles, so its snapshot also reports each profile's account.
    const folderProfiles = effectiveConfig.homePath.trim().length === 0 ? codeProfiles : undefined;
    const attachCodeProfiles = <Snapshot extends { readonly installed: boolean }>(
      snapshot: Snapshot,
    ) =>
      folderProfiles === undefined || !effectiveConfig.enabled
        ? Effect.succeed(snapshot)
        : folderProfiles.list.pipe(
            Effect.flatMap((profiles) =>
              checkClaudeCodeProfiles(
                profiles,
                (profileEnvironment, root) =>
                  snapshot.installed
                    ? fileSystem.exists(root).pipe(
                        Effect.orElseSucceed(() => false),
                        Effect.flatMap((rootExists) =>
                          probeClaudeCapabilities(
                            effectiveConfig,
                            profileEnvironment,
                            rootExists ? root : stateDir,
                            false,
                          ),
                        ),
                        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                        Effect.provideService(FileSystem.FileSystem, fileSystem),
                        Effect.provideService(Path.Path, path),
                      )
                    : Effect.undefined,
                processEnv,
              ),
            ),
            Effect.map((profiles) => ({ ...snapshot, codeProfiles: profiles })),
          );

    const checkProvider = catalogService.refreshInBackground.pipe(
      Effect.andThen(
        modelCatalog.pipe(
          Effect.flatMap((catalog) =>
            checkClaudeProviderStatus(
              effectiveConfig,
              () => resolveCapabilities,
              processEnv,
              stateDir,
              catalog,
              scopedLimitNames,
              // Reset credits need Claude's sign-in token, which T3 reads only with usage access.
              (version) =>
                usageAccess.pipe(
                  Effect.flatMap((allowed) =>
                    allowed
                      ? ClaudeResetCredits.readClaudeResetCredits(configDir, version)
                      : Effect.undefined,
                  ),
                  Effect.provideService(HttpClient.HttpClient, httpClient),
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                ),
            ),
          ),
          Effect.tap((provider) =>
            provider.auth.status === "unauthenticated"
              ? Cache.invalidateAll(capabilitiesProbeCache)
              : Effect.void,
          ),
          Effect.map(stampIdentity),
          Effect.flatMap((provider) =>
            Effect.gen(function* () {
              if (provider.auth.status === "unauthenticated" || provider.auth.type === "apiKey") {
                yield* Ref.set(lastLiveUsage, undefined);
                return provider;
              }
              if (
                provider.usageLimits &&
                !provider.usageLimits.unavailable &&
                provider.usageLimits.windows.length > 0
              ) {
                yield* rememberUsage(provider.usageLimits, provider.auth.email);
                return provider;
              }
              if (provider.usageLimits === undefined && provider.auth.type === "oauthToken") {
                const remembered = yield* recallUsage(provider.auth.email);
                return remembered ? { ...provider, usageLimits: remembered } : provider;
              }
              return provider;
            }),
          ),
          Effect.flatMap(attachCodeProfiles),
        ),
      ),
      // Disabled, failed version checks and interruption never reach the probe.
      Effect.ensuring(modelRoutes.settle),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    let readCurrentSnapshot: Effect.Effect<ServerProvider | undefined> = Effect.undefined;
    const checkUsageLimits = Effect.gen(function* () {
      if (!effectiveConfig.enabled) return undefined;
      const current = yield* readCurrentSnapshot;
      const version = current?.version ?? undefined;
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const probed = yield* probeClaudeCapabilities(
        effectiveConfig,
        processEnv,
        stateDir,
        "usageOnly",
      ).pipe(Effect.result);
      if (probed._tag === "Failure") {
        return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
      }
      const capabilities = probed.success;
      const oauthToken = isClaudeOauthTokenCapabilities(capabilities);
      const usesSavedOAuth =
        Boolean(capabilities.subscriptionType) &&
        !capabilities.apiKeySource &&
        !processEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim();
      const oauthAccount =
        !capabilities.apiKeySource && (usesSavedOAuth || oauthToken)
          ? yield* readOauthAccount
          : undefined;
      const workspaceId = oauthAccount?.organizationUuid?.trim() || undefined;
      const email =
        capabilities.email ??
        (oauthToken ? oauthAccount?.emailAddress?.trim() || undefined : undefined);
      const auth =
        email || workspaceId
          ? {
              ...(email ? { email } : {}),
              ...(workspaceId ? { workspaceId } : {}),
            }
          : undefined;
      const switchedAccount =
        (email !== undefined &&
          current?.auth.email !== undefined &&
          email.toLowerCase() !== current.auth.email.toLowerCase()) ||
        (workspaceId !== undefined &&
          current?.auth.workspaceId !== undefined &&
          workspaceId !== current.auth.workspaceId);
      if (switchedAccount) {
        yield* Ref.set(lastGoodCapabilities, undefined);
        yield* Ref.set(lastLiveUsage, undefined);
        yield* Cache.invalidateAll(capabilitiesProbeCache);
      }
      if (!capabilities.usage) {
        return {
          usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
          ...(auth ? { auth } : {}),
        };
      }
      if (oauthToken && !capabilities.usage.rate_limits_available) {
        const nowMs = yield* Clock.currentTimeMillis;
        const remembered = yield* recallUsage(email);
        const lastPing = yield* Ref.get(lastRateLimitPingAt);
        if (remembered || (lastPing !== undefined && nowMs - lastPing < RATE_LIMIT_PING_MIN_MS)) {
          return { usageLimits: remembered, ...(auth ? { auth } : {}) };
        }
        yield* Ref.set(lastRateLimitPingAt, nowMs);
        const events = yield* pingClaudeRateLimits(effectiveConfig, processEnv, stateDir).pipe(
          Effect.orElseSucceed(() => []),
        );
        const pinged = claudeRateLimitEventsToLimits(
          events,
          yield* Ref.get(scopedLimitNames),
          checkedAt,
        );
        if (pinged) yield* rememberUsage(pinged, email);
        return { usageLimits: pinged, ...(auth ? { auth } : {}) };
      }
      const usageLimits = yield* recordClaudeUsageResponse(scopedLimitNames, {
        response: capabilities.usage,
        checkedAt: capabilities.usageCheckedAt ?? checkedAt,
      });
      // Reset credits need Claude's sign-in token, which T3 reads only with usage access.
      const resetCredits =
        usesSavedOAuth && !usageLimits.unavailable && version && (yield* usageAccess)
          ? yield* ClaudeResetCredits.readClaudeResetCredits(configDir, version)
          : undefined;
      return {
        usageLimits: resetCredits ? { ...usageLimits, resetCredits } : usageLimits,
        ...(auth ? { auth } : {}),
      };
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig, {
      includeCodeProfiles: folderProfiles !== undefined,
    });
    const managedSnapshot = yield* makeManagedServerProvider<
      ProviderSnapshotSettings<ClaudeSettings>
    >({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        modelCatalog.pipe(
          Effect.flatMap((catalog) => makePendingClaudeProvider(settings.provider, catalog)),
          Effect.map(stampIdentity),
        ),
      checkProvider,
      checkUsageLimits,
      invalidateUsageCache: Cache.invalidateAll(capabilitiesProbeCache),
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.flatMap((enrichedSnapshot) =>
            modelCatalog.pipe(
              Effect.map((catalog) =>
                scopeClaudeUpgradeMessageToChannel(catalog, enrichedSnapshot),
              ),
            ),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Claude snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    readCurrentSnapshot = managedSnapshot.getSnapshot;

    const snapshot = workspaceCatalog.wrap(managedSnapshot);
    const snapshotForCwd = (cwd: string, context?: { readonly projectRoot?: string | undefined }) =>
      !effectiveConfig.enabled
        ? snapshot.getSnapshot
        : Effect.gen(function* () {
            const projectConfigDir = configDirResolver
              ? yield* configDirResolver.resolveForWorkspace(cwd, context?.projectRoot)
              : undefined;
            const [machineSnapshot, live] = yield* Effect.all([
              snapshot.getSnapshot,
              workspaceCatalog.get(cwd),
            ]);
            // Probe with the workspace's own config dir, so commands and skills
            // come from the profile the session will run with.
            const probed = yield* probeClaudeWorkspaceSnapshot(
              effectiveConfig,
              machineSnapshot,
              cwd,
              projectConfigDir
                ? { ...processEnv, CLAUDE_CONFIG_DIR: projectConfigDir.path }
                : processEnv,
            );
            const { skills } = probed;
            // A probe that could not finish keeps the list a live session reported.
            const slashCommands =
              probed.slashCommandsPending && live ? live.slashCommands : probed.slashCommands;
            const slashCommandsPending = probed.slashCommandsPending && !live;
            const workspaceConfigDir = projectConfigDir
              ? describeClaudeConfigDir(projectConfigDir.path, projectConfigDir.profile)
              : undefined;
            if (!slashCommandsPending) {
              yield* workspaceCatalog.upsert({
                cwd,
                checkedAt: machineSnapshot.checkedAt,
                slashCommands,
                skills,
                ...(workspaceConfigDir ? { configDir: workspaceConfigDir } : {}),
              });
            }
            if (!workspaceConfigDir) {
              return { ...machineSnapshot, slashCommands, slashCommandsPending, skills };
            }
            const { configDirInherited: _inherited, ...explicitSnapshot } = machineSnapshot;
            return {
              ...explicitSnapshot,
              slashCommands,
              slashCommandsPending,
              skills,
              configDir: workspaceConfigDir,
            };
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );

    // Same rules as Codex: serialised on the config directory that holds the
    // login, one request id kept until Claude answers (a cooldown or rate
    // limit is an answer), then a re-probe.
    const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = Effect.fn(
      "ClaudeDriver.consumeResetCredit",
    )(
      function* (creditId) {
        const current = yield* snapshot.getSnapshot;
        const credits = current.usageLimits?.resetCredits;
        const grantId =
          creditId === undefined
            ? credits?.nextCreditId
            : credits?.options?.some((option) => option.creditId === creditId)
              ? creditId
              : undefined;
        if (!grantId || !current.version) return "noCredit" as const;
        const version = current.version;
        return yield* resetCreditCoordinator.redeem(
          configDir,
          (requestId) =>
            ClaudeResetCredits.consumeClaudeResetCredit({
              configDir,
              accountConfigPath,
              version,
              grantId,
              requestId,
            }),
          ClaudeResetCredits.isSettledClaudeResetCreditFailure,
        );
      },
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail:
              cause._tag === "ClaudeResetCreditError"
                ? cause.message
                : "Claude could not redeem the reset.",
            cause,
          }),
      ),
      Effect.tap((outcome) =>
        ResetCreditCoordinator.refreshAfterRedemption({
          outcome,
          getSnapshot: snapshot.getSnapshot,
          refresh: Cache.invalidateAll(capabilitiesProbeCache).pipe(
            Effect.andThen(snapshot.refresh),
          ),
        }).pipe(
          Effect.filterOrFail(
            (confirmed) => confirmed,
            () =>
              new ProviderDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail:
                  "The reset was applied, but Claude could not confirm the new limits. Refresh to check.",
              }),
          ),
        ),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity: {
        ...fallbackContinuationIdentity,
        continuationKey: continuationGroupKey,
      },
      displayName,
      accentColor,
      enabled,
      snapshot,
      invalidateCaches: Effect.andThen(
        Cache.invalidateAll(capabilitiesProbeCache),
        configDirResolver?.invalidate ?? Effect.void,
      ),
      workspaceRescans: Stream.fromQueue(workspaceRescans),
      // Unreadable settings report no limit; the thread's own notice covers a refused mode.
      // A code profile's workspace reads its own config dir, like the session it will run.
      runtimeModeLimitsForCwd: Effect.fn("ClaudeDriver.runtimeModeLimitsForCwd")(
        function* (cwd: string) {
          const projectConfigDir = configDirResolver
            ? yield* configDirResolver.resolveForWorkspace(cwd)
            : undefined;
          const availability = yield* resolveClaudeModeAvailability({
            settings: effectiveConfig,
            homePath: projectConfigDir?.path ?? configDir,
            customHome: projectConfigDir !== undefined || customHome,
            cwd,
            fileSystem,
            path,
          });
          return availability.autoDisabledBy === undefined
            ? []
            : [{ mode: "auto" as const, reason: availability.autoDisabledBy }];
        },
        Effect.orElseSucceed(() => []),
        Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
      ),
      snapshotForCwd,
      orchestrationAdapter,
      textGeneration,
      consumeResetCredit,
    } satisfies ProviderInstance;
  }),
};
