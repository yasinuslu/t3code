import { describe, expect, it } from "vite-plus/test";

import { antigravityUsageToLimits } from "./antigravityUsageLimits.ts";

const checkedAt = "2026-12-02T06:30:00.000Z";
const models = [
  { slug: "gemini-3.1-pro-low", name: "Gemini 3.1 Pro (Low)" },
  { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
];

const output = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.5,
              reset_time: "2026-12-08T08:31:50Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.75,
              reset_time: "2026-12-02T10:50:10Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

describe("antigravityUsageToLimits", () => {
  it("turns each bucket into a window scoped to its model family", () => {
    expect(antigravityUsageToLimits({ output, models, checkedAt })).toEqual({
      checkedAt,
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Session · Gemini",
          usedPercent: 25,
          windowDurationMins: 300,
          modelIds: ["gemini-3.1-pro-low"],
          resetsAt: "2026-12-02T10:50:10.000Z",
        },
        {
          id: "3p-weekly",
          kind: "weekly",
          label: "Weekly · Claude and GPT",
          usedPercent: 0,
          windowDurationMins: 10_080,
          modelIds: ["claude-sonnet-5-5"],
        },
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Weekly · Gemini",
          usedPercent: 50,
          windowDurationMins: 10_080,
          modelIds: ["gemini-3.1-pro-low"],
          resetsAt: "2026-12-08T08:31:50.000Z",
        },
      ],
    });
  });

  it("leaves a window unscoped when no listed model belongs to its family", () => {
    const limits = antigravityUsageToLimits({ output, models: [], checkedAt });
    expect(limits?.windows.every((window) => window.modelIds === undefined)).toBe(true);
  });

  it("ignores text the agent prints before the JSON", () => {
    expect(
      antigravityUsageToLimits({ output: `update available\n${output}`, models, checkedAt })
        ?.windows,
    ).toHaveLength(3);
  });

  it("reads a sign-in prompt as no limits", () => {
    expect(
      antigravityUsageToLimits({ output: "Authentication required.", models, checkedAt }),
    ).toBeUndefined();
    expect(antigravityUsageToLimits({ output: "", models, checkedAt })).toBeUndefined();
  });
});
