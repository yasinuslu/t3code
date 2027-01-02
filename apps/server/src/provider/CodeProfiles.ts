/**
 * The code profile a folder belongs to: the deepest `root` holding its physical
 * path, else its main checkout's. No match leaves the Claude dir to the instance.
 */
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerSettings from "../serverSettings.ts";
import { resolveMainCheckoutRoot } from "./Drivers/ClaudeConfigDirCommand.ts";
import { COMMON_PROFILE } from "@t3tools/contracts/environment";
import { isForkFeatureOn } from "@t3tools/contracts/forkFeatures";
import type { CodeProfile } from "@t3tools/contracts/settings";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export interface ResolvedCodeProfile {
  readonly name: string;
  /** Absolute; `undefined` when the profile sets no Claude config. */
  readonly claudeConfigDir: string | undefined;
}

export interface ListedCodeProfile {
  readonly name: string;
  readonly root: string;
  /** Absolute; `undefined` when the profile sets no Claude config. */
  readonly claudeConfigDir: string | undefined;
}

export interface CodeProfileClaudeConfigDir {
  readonly profile: string;
  readonly dir: string;
}

export class CodeProfiles extends Context.Service<
  CodeProfiles,
  {
    /**
     * The profile `folder` belongs to. `environment` is the CLI's inherited
     * environment: a CLAUDE_CONFIG_DIR there that is one of the profile's
     * dirs is kept, any other is replaced by the profile's default dir.
     */
    readonly resolve: (
      folder: string,
      environment?: NodeJS.ProcessEnv,
    ) => Effect.Effect<ResolvedCodeProfile | undefined>;
    /**
     * The profile `folder` belongs to, by path only: the deepest
     * `settings.projectProfiles` folder holding it (which may name `common`),
     * else the deepest profile root, else its main checkout's. Undefined
     * outside every profile.
     */
    readonly profileOf: (folder: string) => Effect.Effect<string | undefined>;
    /** Every profile in settings order, with its default Claude config dir. */
    readonly list: Effect.Effect<ReadonlyArray<ListedCodeProfile>>;
    /** Every Claude config dir the profiles name, defaults first, without duplicates. */
    readonly claudeConfigDirs: Effect.Effect<ReadonlyArray<CodeProfileClaudeConfigDir>>;
  }
>()("t3/provider/CodeProfiles") {}

const MAX_CACHED_CHECKOUTS = 256;

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const physical = (folder: string) => {
    const absolute = path.resolve(expandHomePath(folder, home));
    return fileSystem.realPath(absolute).pipe(Effect.orElseSucceed(() => absolute));
  };

  // Which repository a folder is in does not change, so the git lookup is
  // cached per folder for the life of the server.
  const mainCheckouts = yield* Cache.make({
    capacity: MAX_CACHED_CHECKOUTS,
    timeToLive: Duration.infinity,
    lookup: (folder: string) =>
      resolveMainCheckoutRoot(folder).pipe(
        Effect.flatMap((root) => (root === undefined ? Effect.void : physical(root))),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(Path.Path, path),
      ),
  });

  const profiles = serverSettings.getSettings.pipe(
    Effect.map((settings) =>
      isForkFeatureOn(settings, "codeProfiles") ? Object.entries(settings.codeProfiles) : [],
    ),
    Effect.orElseSucceed((): ReadonlyArray<readonly [string, CodeProfile]> => []),
  );

  const overrides = serverSettings.getSettings.pipe(
    Effect.map((settings) =>
      isForkFeatureOn(settings, "codeProfiles") ? Object.entries(settings.projectProfiles) : [],
    ),
    Effect.orElseSucceed((): ReadonlyArray<readonly [string, string]> => []),
  );

  const isWithin = (folder: string, root: string) => {
    const relative = path.relative(root, folder);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };

  const match = Effect.fn("CodeProfiles.match")(function* (
    entries: ReadonlyArray<readonly [string, CodeProfile]>,
    folder: string,
  ) {
    let best:
      | { readonly name: string; readonly profile: CodeProfile; readonly root: string }
      | undefined;
    for (const [name, profile] of entries) {
      const root = yield* physical(profile.root);
      if (isWithin(folder, root) && (best === undefined || root.length > best.root.length)) {
        best = { name, profile, root };
      }
    }
    return best;
  });

  const claudeDirs = (profile: CodeProfile) =>
    profile.claude === undefined
      ? []
      : [profile.claude.configDir, ...profile.claude.extraConfigDirs].map((dir) =>
          path.resolve(expandHomePath(dir, home)),
        );

  const resolve = Effect.fn("CodeProfiles.resolve")(function* (
    folder: string,
    environment?: NodeJS.ProcessEnv,
  ) {
    const entries = yield* profiles;
    if (entries.length === 0) return undefined;
    const here = yield* physical(folder);
    let found = yield* match(entries, here);
    if (found === undefined) {
      const mainCheckout = yield* Cache.get(mainCheckouts, here);
      if (mainCheckout !== undefined && mainCheckout !== here) {
        found = yield* match(entries, mainCheckout);
      }
    }
    if (found === undefined) return undefined;
    const [defaultDir, ...extraDirs] = claudeDirs(found.profile);
    const inherited = environment?.CLAUDE_CONFIG_DIR?.trim();
    let claudeConfigDir = defaultDir;
    if (inherited && defaultDir !== undefined) {
      const current = yield* physical(inherited);
      for (const dir of [defaultDir, ...extraDirs]) {
        if ((yield* physical(dir)) === current) claudeConfigDir = dir;
      }
    }
    return { name: found.name, claudeConfigDir } satisfies ResolvedCodeProfile;
  });

  const profileOf = Effect.fn("CodeProfiles.profileOf")(function* (folder: string) {
    const here = yield* physical(folder);
    const mainCheckout = yield* Cache.get(mainCheckouts, here);
    const candidates =
      mainCheckout !== undefined && mainCheckout !== here ? [here, mainCheckout] : [here];
    for (const candidate of candidates) {
      let best: { readonly root: string; readonly profile: string } | undefined;
      for (const [overrideFolder, profile] of yield* overrides) {
        const root = yield* physical(overrideFolder);
        if (isWithin(candidate, root) && (best === undefined || root.length > best.root.length)) {
          best = { root, profile };
        }
      }
      if (best !== undefined) return best.profile;
      const found = yield* match(yield* profiles, candidate);
      if (found !== undefined) return found.name;
    }
    return undefined;
  });

  const claudeConfigDirs = profiles.pipe(
    Effect.map((entries) => {
      const seen = new Set<string>();
      const ordered = [
        ...entries.map(([name, profile]) => ({ name, dirs: claudeDirs(profile).slice(0, 1) })),
        ...entries.map(([name, profile]) => ({ name, dirs: claudeDirs(profile).slice(1) })),
      ];
      return ordered.flatMap(({ name, dirs }) =>
        dirs.flatMap((dir) => {
          if (seen.has(dir)) return [];
          seen.add(dir);
          return [{ profile: name, dir }];
        }),
      );
    }),
  );

  const list = profiles.pipe(
    Effect.map((entries) =>
      entries.map(([name, profile]): ListedCodeProfile => ({
        name,
        root: path.resolve(expandHomePath(profile.root, home)),
        claudeConfigDir: claudeDirs(profile)[0],
      })),
    ),
  );

  return CodeProfiles.of({ resolve, profileOf, list, claudeConfigDirs });
});

export const layer = Layer.effect(CodeProfiles, make);

/** The one profile a folder's work belongs to; none for common and unassigned folders. */
export const ownProfileOf = (codeProfiles: CodeProfiles["Service"] | undefined, folder: string) =>
  codeProfiles === undefined
    ? Effect.undefined
    : codeProfiles
        .profileOf(folder)
        .pipe(Effect.map((profile) => (profile === COMMON_PROFILE ? undefined : profile)));

/**
 * Why a captain may not run a thread. It reads the thread's results with its own account, so it
 * runs its own profile's threads and the common ones; a common captain runs no profile's.
 */
export const captainProfileRefusal = (
  captainProfile: string | undefined,
  threadProfile: string | undefined,
): string | undefined =>
  threadProfile === undefined || threadProfile === captainProfile
    ? undefined
    : `This thread belongs to the ${threadProfile} profile and the captain to ${captainProfile ?? "none"}. A captain runs only its own profile's threads.`;

/**
 * Resolves `folder` to a configured code profile entry (including `root`): a
 * `projectProfiles` override when it names a configured profile, else the
 * deepest matching profile root (or its main checkout's).
 */
export const resolveCodeProfileEntry = Effect.fn("CodeProfiles.resolveCodeProfileEntry")(function* (
  codeProfiles: CodeProfiles["Service"],
  folder: string,
): Effect.fn.Return<ListedCodeProfile | undefined> {
  const listed = yield* codeProfiles.list;
  if (listed.length === 0) return undefined;
  const byName = new Map(listed.map((entry) => [entry.name, entry]));
  const named = yield* codeProfiles.profileOf(folder);
  const matched = named === undefined ? undefined : byName.get(named);
  if (matched !== undefined) return matched;
  const resolved = yield* codeProfiles.resolve(folder);
  return resolved === undefined ? undefined : byName.get(resolved.name);
});

/** No profiles: every folder runs from the instance's own Claude dir. */
export const layerEmpty = Layer.succeed(
  CodeProfiles,
  CodeProfiles.of({
    resolve: Effect.fn("CodeProfiles.resolve")(() => Effect.undefined),
    profileOf: Effect.fn("CodeProfiles.profileOf")(() => Effect.undefined),
    list: Effect.succeed([]),
    claudeConfigDirs: Effect.succeed([]),
  }),
);
