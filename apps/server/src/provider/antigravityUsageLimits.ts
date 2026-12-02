import type {
  ServerProviderModel,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const EPOCH_CUTOFF_MS = Date.UTC(2000, 0, 1);

// `agy -p /usage --output-format json` reports one group per model family, each with a weekly and
// a 5-hour bucket that its models share.
const UsageBucket = Schema.Struct({
  id: Schema.NonEmptyString,
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.Number,
  reset_time: Schema.optional(Schema.String),
});
const UsageGroup = Schema.Struct({
  name: Schema.String,
  buckets: Schema.Array(UsageBucket),
});
const UsageOutput = Schema.Struct({
  command: Schema.Struct({ data: Schema.Struct({ groups: Schema.Array(UsageGroup) }) }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));

/** A bucket that was never used reports the epoch as its reset time. */
function resetsAtOf(value: string | undefined): string | undefined {
  const time = value === undefined ? Number.NaN : Date.parse(value);
  if (!Number.isFinite(time) || time <= EPOCH_CUTOFF_MS) return undefined;
  return Option.match(DateTime.make(time), {
    onNone: () => undefined,
    onSome: DateTime.formatIso,
  });
}

function familyOf(groupName: string): { readonly label: string; readonly modelPattern: RegExp } {
  const label = groupName.replace(/\s+models?$/i, "").trim() || groupName;
  return { label, modelPattern: /gemini/i.test(groupName) ? /gemini/i : /claude|gpt/i };
}

/** Models of the group's family, so one group running dry does not block the other's models. */
function modelsOfFamily(
  models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "name">>,
  pattern: RegExp,
): ReadonlyArray<string> | undefined {
  const slugs = models
    .filter((model) => pattern.test(model.slug) || pattern.test(model.name))
    .map((model) => model.slug);
  return slugs.length > 0 ? slugs : undefined;
}

/** Undefined when the output carries no usage windows, such as a sign-in prompt. */
export function antigravityUsageToLimits(input: {
  readonly output: string;
  readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "name">>;
  readonly checkedAt: string;
}): ServerProviderUsageLimits | undefined {
  // Anything the CLI prints around the JSON object, such as update notices, is not part of it.
  const start = input.output.indexOf("{");
  const decoded = decodeUsageOutput(start < 0 ? input.output : input.output.slice(start));
  if (Option.isNone(decoded)) return undefined;
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of decoded.value.command.data.groups) {
    const { label, modelPattern } = familyOf(group.name);
    const modelIds = modelsOfFamily(input.models, modelPattern);
    for (const bucket of group.buckets) {
      if (!Number.isFinite(bucket.remaining_fraction)) continue;
      const weekly = bucket.window === "weekly";
      const resetsAt = resetsAtOf(bucket.reset_time);
      windows.push({
        id: bucket.id,
        kind: weekly ? "weekly" : "session",
        label: `${weekly ? "Weekly" : "Session"} · ${label}`,
        usedPercent: clampPercent(100 * (1 - bucket.remaining_fraction)),
        windowDurationMins: weekly ? WEEK_MINS : SESSION_MINS,
        ...(modelIds ? { modelIds } : {}),
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }
  return windows.length > 0 ? makeUsageLimits({ checkedAt: input.checkedAt, windows }) : undefined;
}
