import { useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, CopyIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import {
  isProviderInstancePickerVisible,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  addBalancedAccount,
  moveBalancedAccount,
  profileWith,
  removeBalancedAccount,
  setBalancedAccountModel,
  setBalancedAccountWeight,
  setBalancingEnabled,
  setBalancingIncludeManager,
  splitDirs,
} from "./CodeProfileSettings.logic";
import { loadPreferenceForWeight, loadPreferences } from "./LoadBalancingSettings";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { getProviderVersionLabel } from "@t3tools/client-runtime/provider-status";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderCodeProfile } from "@t3tools/contracts/server";
import type { CodeProfile, CodeProfileBalancedAccount } from "@t3tools/contracts/settings";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** A profile's account line, from the routing instance's last probe. */
export function codeProfileHeadline(status: ServerProviderCodeProfile | undefined): string {
  if (!status) return "Checking account";
  if (status.auth.status === "authenticated") {
    const label = status.auth.label ?? status.auth.type;
    return label ? `Authenticated · ${label}` : "Authenticated";
  }
  if (status.auth.status === "unauthenticated") return "Not authenticated";
  return "Needs attention";
}

const STATUS_DOT_CLASS_NAMES = {
  ready: "bg-success",
  warning: "bg-warning",
  error: "bg-destructive",
  disabled: "bg-muted-foreground/50",
} as const;

function StatusDot({ status }: { readonly status: ServerProviderCodeProfile | undefined }) {
  return (
    <span
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        STATUS_DOT_CLASS_NAMES[status?.status ?? "disabled"],
      )}
      aria-hidden
    />
  );
}

/** Beside the providers, indented under the instance that uses it. Matches `ProviderInstanceRow`. */
export function CodeProfileListRow({
  name,
  profile,
  status,
  version,
  selected,
  onSelect,
}: {
  readonly name: string;
  readonly profile: CodeProfile;
  readonly status: ServerProviderCodeProfile | undefined;
  readonly version: string | null;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const versionLabel = getProviderVersionLabel(version);
  return (
    <button
      type="button"
      data-code-profile={name}
      aria-label={`Select code profile ${name}`}
      aria-current={selected ? "true" : undefined}
      title={profile.root}
      onClick={onSelect}
      className={cn(
        "flex w-56 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[48rem]/providers:w-full @min-[48rem]/providers:pl-6",
        selected
          ? "bg-foreground/[0.08] forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "hover:bg-foreground/[0.04]",
      )}
    >
      <span className="flex w-8 shrink-0 justify-center">
        <ProviderInstanceIcon
          driverKind={CLAUDE_DRIVER}
          displayName={name}
          className="size-5"
          iconClassName="size-4 text-foreground/80"
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="min-w-0 truncate text-sm font-medium text-foreground">{name}</span>
          <Badge variant="outline" size="sm" className="shrink-0">
            profile
          </Badge>
          {versionLabel ? (
            <span className="max-w-24 shrink-0 truncate text-xs text-muted-foreground tabular-nums">
              {versionLabel}
            </span>
          ) : null}
        </span>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot status={status} />
          <span className="min-w-0 truncate">{codeProfileHeadline(status)}</span>
        </span>
      </span>
    </button>
  );
}

export function AddCodeProfileListRow({
  selected,
  disabled,
  onSelect,
}: {
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onSelect: () => void;
}) {
  return (
    <div className="shrink-0 self-center @min-[48rem]/providers:self-start @min-[48rem]/providers:pl-6">
      <Button
        size="xs"
        variant="ghost-muted"
        aria-current={selected ? "true" : undefined}
        disabled={disabled}
        onClick={onSelect}
      >
        <PlusIcon />
        Add code profile
      </Button>
    </div>
  );
}

function LoginCommand({ configDir }: { readonly configDir: string }) {
  const command = `CLAUDE_CONFIG_DIR=${configDir} claude auth login`;
  const { copyToClipboard } = useCopyToClipboard<undefined>({
    onCopy: () => toastManager.add({ type: "success", title: "Login command copied" }),
  });
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-md border border-border/70 bg-muted/40 py-0.5 pr-0.5 pl-2">
      <code className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground">{command}</code>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              className="shrink-0"
              onClick={() => copyToClipboard(command, undefined)}
              aria-label="Copy login command"
            >
              <CopyIcon className="size-3" />
            </Button>
          }
        />
        <TooltipPopup side="top">Copy command</TooltipPopup>
      </Tooltip>
    </div>
  );
}

/** Select value for "no model chosen": the instance's default model is used. */
const DEFAULT_MODEL_VALUE = "";

function AccountModelSelect({
  account,
  entry,
  onChange,
}: {
  readonly account: CodeProfileBalancedAccount;
  readonly entry: ProviderInstanceEntry | undefined;
  readonly onChange: (model: string | undefined) => void;
}) {
  const models = (entry?.models ?? []).filter((model) => !model.isLegacy);
  const labelFor = (slug: string) => models.find((model) => model.slug === slug)?.name ?? slug;
  return (
    <Select
      value={account.model ?? DEFAULT_MODEL_VALUE}
      onValueChange={(value) => onChange(value === null || value === "" ? undefined : value)}
    >
      <SelectTrigger
        size="xs"
        className="w-36"
        aria-label={`Model for ${entry?.displayName ?? account.instanceId}`}
      >
        <SelectValue>
          {(value: string | null) =>
            value === null || value === DEFAULT_MODEL_VALUE ? "Default model" : labelFor(value)
          }
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        <SelectItem value={DEFAULT_MODEL_VALUE}>Default model</SelectItem>
        {account.model !== undefined && !models.some((model) => model.slug === account.model) ? (
          <SelectItem value={account.model}>{account.model}</SelectItem>
        ) : null}
        {models.map((model) => (
          <SelectItem key={model.slug} value={model.slug}>
            {model.name}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function AccountPreferenceSelect({
  account,
  label,
  onChange,
}: {
  readonly account: CodeProfileBalancedAccount;
  readonly label: string;
  readonly onChange: (weight: number) => void;
}) {
  const m = useMessages();
  const items = loadPreferences.map((entry) => ({ ...entry, label: m(entry.label) }));
  return (
    <Select
      items={items}
      value={loadPreferenceForWeight(account.weight)}
      onValueChange={(value) => {
        if (value !== null) onChange(value);
      }}
    >
      <SelectTrigger size="xs" className="w-28" aria-label={`${label} preference`}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {items.map(({ value, label: optionLabel }) => (
          <SelectItem key={value} value={value}>
            {optionLabel}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function BalancedAccountIcon({ entry }: { readonly entry: ProviderInstanceEntry | undefined }) {
  if (!entry) return <span className="size-5 shrink-0" aria-hidden />;
  return (
    <ProviderInstanceIcon
      driverKind={entry.driverKind}
      displayName={entry.displayName}
      accentColor={entry.accentColor}
      acpRegistryAgentId={entry.acpRegistryAgentId}
      acpRegistryIconUrl={entry.acpRegistryIconUrl}
      className="size-5"
      iconClassName="size-4"
    />
  );
}

/** The accounts of one profile: order, preference, fallback model, and adding more. */
function BalancedAccountsRow({
  profile,
  instances,
  onChange,
}: {
  readonly profile: CodeProfile;
  readonly instances: ReadonlyArray<ProviderInstanceEntry>;
  readonly onChange: (profile: CodeProfile) => void;
}) {
  const accounts = profile.accountBalancing?.accounts ?? [];
  const byId = new Map(instances.map((entry) => [entry.instanceId, entry] as const));
  const addable = instances.filter(
    (entry) =>
      isProviderInstancePickerVisible(entry) &&
      !accounts.some((account) => account.instanceId === entry.instanceId),
  );
  return (
    <SettingsRow
      title="Accounts"
      description="Accounts of a thread's own provider share new threads by preference; Manual only is never picked for you. Other providers follow in this order once those are limited."
      control={
        <div className="w-44 max-w-full">
          <Select
            value={null}
            onValueChange={(value) => {
              if (value !== null)
                onChange(addBalancedAccount(profile, value as ProviderInstanceId));
            }}
          >
            <SelectTrigger size="sm" aria-label="Add account" disabled={addable.length === 0}>
              <SelectValue>{() => "Add account"}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {addable.map((entry) => (
                <SelectItem key={entry.instanceId} value={entry.instanceId}>
                  <span className="flex min-w-0 items-center gap-2">
                    <BalancedAccountIcon entry={entry} />
                    <span className="truncate">{entry.displayName}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      }
    >
      {accounts.length === 0 ? (
        <p className="pb-2 text-xs text-muted-foreground">No accounts yet.</p>
      ) : (
        <ol className="pb-1">
          {accounts.map((account, index) => {
            const entry = byId.get(account.instanceId);
            const name = entry?.displayName ?? account.instanceId;
            // Same-provider accounts keep the thread's model; only other
            // providers need one, and Claude is what a profile configures.
            const showModel =
              account.model !== undefined ||
              (entry !== undefined && entry.driverKind !== CLAUDE_DRIVER);
            return (
              <li
                key={account.instanceId}
                className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5"
              >
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <BalancedAccountIcon entry={entry} />
                  <span className="min-w-0 truncate text-sm text-foreground">{name}</span>
                  {entry === undefined ? (
                    <span className="shrink-0 text-xs text-muted-foreground">missing</span>
                  ) : !entry.enabled ? (
                    <span className="shrink-0 text-xs text-muted-foreground">disabled</span>
                  ) : null}
                </span>
                {showModel ? (
                  <AccountModelSelect
                    account={account}
                    entry={entry}
                    onChange={(model) =>
                      onChange(setBalancedAccountModel(profile, account.instanceId, model))
                    }
                  />
                ) : null}
                <AccountPreferenceSelect
                  account={account}
                  label={name}
                  onChange={(weight) =>
                    onChange(setBalancedAccountWeight(profile, account.instanceId, weight))
                  }
                />
                <div className="flex shrink-0 items-center">
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={index === 0}
                    onClick={() => onChange(moveBalancedAccount(profile, account.instanceId, -1))}
                    aria-label={`Move ${name} up`}
                  >
                    <ArrowUpIcon />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={index === accounts.length - 1}
                    onClick={() => onChange(moveBalancedAccount(profile, account.instanceId, 1))}
                    aria-label={`Move ${name} down`}
                  >
                    <ArrowDownIcon />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-destructive"
                    onClick={() => onChange(removeBalancedAccount(profile, account.instanceId))}
                    aria-label={`Remove ${name}`}
                  >
                    <XIcon />
                  </Button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </SettingsRow>
  );
}

/**
 * Editor for one code profile, or a draft profile when `name` is undefined.
 * Root and Claude config dir are required; an edit that clears either is not saved.
 */
export function CodeProfileEditor({
  name,
  profile,
  status,
  version,
  existingNames,
  instances,
  readOnly,
  isRefreshing,
  onSave,
  onDelete,
  onRefresh,
}: {
  readonly name: string | undefined;
  readonly profile: CodeProfile | undefined;
  readonly status: ServerProviderCodeProfile | undefined;
  readonly version: string | null;
  readonly existingNames: ReadonlyArray<string>;
  /** The environment's provider instances, for the balancing list. */
  readonly instances: ReadonlyArray<ProviderInstanceEntry>;
  readonly readOnly: boolean;
  readonly isRefreshing: boolean;
  readonly onSave: (name: string, profile: CodeProfile) => void;
  readonly onDelete: (name: string) => void;
  readonly onRefresh: () => void;
}) {
  const [draft, setDraft] = useState({ name: "", root: "", configDir: "", extra: "" });
  const isNew = name === undefined || profile === undefined;
  const versionLabel = getProviderVersionLabel(version);
  const icon = (
    <ProviderInstanceIcon
      driverKind={CLAUDE_DRIVER}
      displayName={name ?? "New profile"}
      className="size-5"
      iconClassName="size-4 text-foreground/80"
    />
  );

  if (isNew) {
    const draftName = draft.name.trim();
    const nameTaken = existingNames.includes(draftName);
    const canAdd =
      !readOnly &&
      draftName.length > 0 &&
      !nameTaken &&
      draft.root.trim().length > 0 &&
      draft.configDir.trim().length > 0;
    const field = (key: keyof typeof draft, title: string, placeholder: string) => (
      <SettingsRow
        title={title}
        control={
          <Input
            size="sm"
            className="min-w-0 flex-1 @min-[32rem]/settings-row:w-72"
            value={draft[key]}
            placeholder={placeholder}
            spellCheck={false}
            disabled={readOnly}
            aria-label={title}
            onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
          />
        }
      />
    );
    return (
      <SettingsSection title="New code profile" icon={icon}>
        {field("name", "Name", "work")}
        {nameTaken ? (
          <p className="px-4 pb-2 text-xs text-destructive-foreground">
            A profile with this name exists.
          </p>
        ) : null}
        {field("root", "Root folder", "~/code/work")}
        {field("configDir", "Claude config dir", "~/code/work/.claude")}
        {field("extra", "Extra config dirs", "Optional, comma separated")}
        <div className="flex justify-end px-4 py-3">
          <Button
            size="sm"
            disabled={!canAdd}
            onClick={() =>
              onSave(draftName, {
                root: draft.root.trim(),
                claude: {
                  configDir: draft.configDir.trim(),
                  extraConfigDirs: splitDirs(draft.extra),
                },
              })
            }
          >
            Add profile
          </Button>
        </div>
      </SettingsSection>
    );
  }

  const email = status?.auth.status === "authenticated" ? status.auth.email : undefined;
  const configDir = profile.claude?.configDir ?? "";
  const commitRequired = (key: "root" | "configDir") => (value: string) => {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      toastManager.add({
        type: "error",
        title: key === "root" ? "Root folder is required" : "Claude config dir is required",
      });
      return;
    }
    onSave(name, profileWith(profile, { [key]: trimmed }));
  };

  return (
    <SettingsSection
      title={name}
      icon={icon}
      headerAction={
        <div className="flex shrink-0 items-center gap-1.5">
          <Badge variant="outline" size="sm" className="shrink-0">
            profile
          </Badge>
          {versionLabel ? (
            <code className="text-xs text-muted-foreground">{versionLabel}</code>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            disabled={isRefreshing}
            onClick={onRefresh}
            aria-label={`Refresh ${name} account`}
          >
            <RefreshIcon refreshing={isRefreshing} />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-destructive"
            disabled={readOnly}
            onClick={() => onDelete(name)}
            aria-label={`Delete code profile ${name}`}
          >
            <Trash2Icon />
          </Button>
        </div>
      }
    >
      <SettingsRow
        title="Account"
        status={
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
            <StatusDot status={status} />
            {email ? (
              <>
                <span>Authenticated as</span>
                <RedactedSensitiveText
                  value={email}
                  ariaLabel="Toggle account email visibility"
                  revealTooltip="Click to reveal email"
                  hideTooltip="Click to hide email"
                  className="max-w-full truncate"
                />
                {status?.auth.label ? <span>· {status.auth.label}</span> : null}
              </>
            ) : (
              <span>{codeProfileHeadline(status)}</span>
            )}
            {status?.message ? (
              <span className="min-w-0 [overflow-wrap:anywhere]">· {status.message}</span>
            ) : null}
          </div>
        }
      >
        {status?.auth.status === "unauthenticated" && configDir ? (
          <div className="pb-2">
            <LoginCommand configDir={status.configDir ?? configDir} />
          </div>
        ) : null}
      </SettingsRow>
      <div
        inert={readOnly}
        aria-disabled={readOnly || undefined}
        className={readOnly ? "opacity-50 select-none" : undefined}
      >
        <SettingsRow
          title="Root folder"
          description="Threads in this folder, and in worktrees of its repositories, use this profile."
          control={
            <DraftInput
              size="sm"
              className="min-w-0 flex-1 @min-[32rem]/settings-row:w-72"
              value={profile.root}
              onCommit={commitRequired("root")}
              spellCheck={false}
              aria-label="Root folder"
            />
          }
        />
        <SettingsRow
          title="Claude config dir"
          description="CLAUDE_CONFIG_DIR for this profile's sessions."
          control={
            <DraftInput
              size="sm"
              className="min-w-0 flex-1 @min-[32rem]/settings-row:w-72"
              value={configDir}
              onCommit={commitRequired("configDir")}
              spellCheck={false}
              aria-label="Claude config dir"
            />
          }
        />
        <SettingsRow
          title="Extra config dirs"
          description="Other logins of this profile, kept when a session already uses one. Comma separated."
          control={
            <DraftInput
              size="sm"
              className="min-w-0 flex-1 @min-[32rem]/settings-row:w-72"
              value={(profile.claude?.extraConfigDirs ?? []).join(", ")}
              onCommit={(value) => onSave(name, profileWith(profile, { extra: splitDirs(value) }))}
              placeholder="None"
              spellCheck={false}
              aria-label="Extra config dirs"
            />
          }
        />
        <SettingsRow
          title="Account balancing"
          description="New threads start on the account with the most quota left. A thread that hits a limit moves to the next account and continues."
          control={
            <Switch
              checked={profile.accountBalancing?.enabled ?? false}
              onCheckedChange={(checked) => onSave(name, setBalancingEnabled(profile, checked))}
              aria-label="Balance threads across accounts"
            />
          }
        />
        {profile.accountBalancing?.enabled ? (
          <>
            <BalancedAccountsRow
              profile={profile}
              instances={instances}
              onChange={(next) => onSave(name, next)}
            />
            <SettingsRow
              title="Also move the manager thread"
              description="Off, the manager thread stays on its account when it hits a limit."
              control={
                <Switch
                  checked={profile.accountBalancing.includeManager}
                  onCheckedChange={(checked) =>
                    onSave(name, setBalancingIncludeManager(profile, checked))
                  }
                  aria-label="Also move the manager thread"
                />
              }
            />
          </>
        ) : null}
      </div>
    </SettingsSection>
  );
}
