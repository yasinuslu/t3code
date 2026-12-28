import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

/** Starts or stops a thread's preview environment (the project's t3.json `preview` commands). */
export function createPreviewEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    set: createEnvironmentRpcCommand(runtime, {
      label: "preview-environment:set",
      tag: WS_METHODS.threadPreviewEnvironment,
    }),
  };
}
