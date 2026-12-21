import {
  credentialBrokerActionError,
  credentialDialogAttentionKey,
  newlyFailedCredentialRequests,
  reconcileCredentialDialog,
  type CredentialDialogPresentation,
} from "@t3tools/client-runtime/state/credentialBroker";
import type { ViewInstance, TextInputInstance } from "react-native";
import { useGT } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthAccessReadScope,
  resolveEnvironmentMachineKind,
  type CredentialApproval,
  type CredentialBrokerState,
  type CredentialBrokerAction,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
  Modal,
  Pressable,
  ScrollView,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import * as Crypto from "expo-crypto";
import { AppText as Text } from "../../components/ui/AppText";
import { Toast } from "../../components/ui/Toast";
import { Button } from "../../components/ui/Button";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { useProject } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { credentialBroker } from "../../state/credentialBroker";
import { useAtomCommand } from "../../state/use-atom-command";

export function CredentialBrokerCoordinator({
  viewedThread,
}: {
  readonly viewedThread: { readonly environmentId: string; readonly threadId: string } | null;
}) {
  const { environments } = useEnvironments();
  const [active, setActive] = useState<EnvironmentId>();
  const attention = useRef(new Set<EnvironmentId>());
  const report = useCallback((id: EnvironmentId, hasAttention: boolean) => {
    if (hasAttention) attention.current.add(id);
    else attention.current.delete(id);
    setActive((current) =>
      current && attention.current.has(current)
        ? current
        : (attention.current.values().next().value ?? current),
    );
  }, []);
  return (
    <View pointerEvents="box-none" className="absolute bottom-4 right-4 gap-2">
      {environments.map((e) => (
        <AuthorizedBroker
          key={e.environmentId}
          environmentId={e.environmentId}
          environmentLabel={e.label}
          focused={active === e.environmentId}
          viewedThread={viewedThread}
          select={() => setActive(e.environmentId)}
          report={report}
        />
      ))}
    </View>
  );
}
type BrokerProps = {
  environmentId: EnvironmentId;
  environmentLabel: string;
  focused: boolean;
  viewedThread: { readonly environmentId: string; readonly threadId: string } | null;
  select: () => void;
  report: (id: EnvironmentId, attention: boolean) => void;
};
function AuthorizedBroker(props: BrokerProps) {
  return useEnvironmentScope(props.environmentId, AuthAccessReadScope) ? (
    <EnvironmentBroker {...props} />
  ) : null;
}
function EnvironmentBroker({
  environmentId,
  environmentLabel,
  focused,
  viewedThread,
  select,
  report,
}: BrokerProps) {
  const gt = useGT();
  const [viewId] = useState(() => Crypto.randomUUID());
  const result = useAtomValue(credentialBroker.state({ environmentId, input: { viewId } }));
  const run = useAtomCommand(credentialBroker.action, {
    reportFailure: false,
    reportDefect: false,
  });
  const canAct = useAtomValue(credentialBroker.action.permissionAtom(environmentId));
  const state = AsyncResult.isSuccess(result) ? result.value : undefined;
  const viewKey = JSON.stringify(viewedThread);
  const [presentation, setPresentation] = useState<CredentialDialogPresentation>({
    viewKey,
    attentionKey: null,
    open: false,
  });

  const nativeVisible = useRef(false);
  const noticeViews = useRef(new Map<string, ViewInstance>());
  const { height } = useWindowDimensions();
  const [error, setError] = useState<string>();
  const [selectedTab, setSelectedTab] = useState<string | null>(null);
  const tab = selectedTab ?? (state?.status === "ready" ? "requests" : "accounts");
  const act = async (input: CredentialBrokerAction) => {
    if (input.type === "unlock") setSelectedTab("accounts");
    const outcome = await run({ environmentId, input });
    if (outcome._tag !== "Failure" && input.type === "revoke")
      setPresentation((current) => ({ ...current, open: false }));
    setError(
      outcome._tag === "Failure"
        ? (credentialBrokerActionError(outcome.cause) ??
            gt`Could not reach Credential access. Check your connection and permissions.`)
        : undefined,
    );
  };
  // Each new subscription snapshot must restore presenter visibility after reconnect.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish native app visibility to the broker presenter registry.
  useEffect(() => {
    if (!state?.status || !canAct) return;
    const publish = (status: string) => {
      void run({
        environmentId,
        input: { type: "presenter", viewId, visible: status === "active" },
      });
    };
    publish(AppState.currentState ?? "unknown");
    const subscription = AppState.addEventListener("change", publish);
    return () => subscription.remove();
  }, [state, canAct, environmentId, run, viewId]);
  const previousRequests = useRef<CredentialBrokerState["requests"]>(undefined);
  const [failure, setFailure] = useState<CredentialBrokerState["requests"][number]>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Present live broker failures as a transient native toast.
  useEffect(() => {
    if (!state) return;
    const [request] = newlyFailedCredentialRequests(previousRequests.current, state.requests);
    previousRequests.current = state.requests;
    if (request) setFailure(request);
  }, [state]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear the native toast when its display timer expires.
  useEffect(() => {
    if (!failure) return;
    const timer = setTimeout(() => setFailure(undefined), 8000);
    return () => clearTimeout(timer);
  }, [failure]);
  const pending =
    state?.requests.filter(
      (r) => !r.grantId && ["pending", "awaiting_unlock", "searching"].includes(r.state),
    ) ?? [];
  const active =
    state?.requests.filter((r) => ["running", "preparing", "saving"].includes(r.state)) ?? [];
  const hasRequests = pending.length + active.length > 0;
  const locked = state?.status === "locked" || state?.status === "unlocking";
  const attentionRequests =
    state?.requests.filter(
      (request) =>
        !request.grantId &&
        ["pending", "awaiting_unlock", "searching", "saving", "preparing", "running"].includes(
          request.state,
        ),
    ) ?? [];
  const attentionKey = attentionRequests.length
    ? JSON.stringify(attentionRequests.map((request) => request.requestId).sort())
    : null;
  const nextPresentation = reconcileCredentialDialog(
    presentation,
    viewKey,
    attentionKey,
    credentialDialogAttentionKey(attentionRequests, environmentId, viewedThread) !== null,
  );
  if (nextPresentation !== presentation) setPresentation(nextPresentation);
  const open = nextPresentation.open;
  const setOpen = (open: boolean) => setPresentation({ ...nextPresentation, open });
  const hasAttention = open;
  const shown = focused && open;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Register this dialog's attention state with the native credential coordinator.
  useEffect(() => {
    report(environmentId, hasAttention);
    return () => report(environmentId, false);
  }, [environmentId, hasAttention, report]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate the native onShow acknowledgment when the modal leaves the visible surface.
  useEffect(() => {
    if (!shown) nativeVisible.current = false;
  }, [shown]);
  const acknowledged = useRef(new Set<string>());
  // Native onShow is the visibility acknowledgment; hidden/background clients cannot deliver automatically.
  const acknowledge = () => {
    if (AppState.currentState !== "active" || !canAct || !nativeVisible.current) return;
    for (const notice of state?.notices ?? []) {
      if (acknowledged.current.has(notice.noticeId)) continue;
      noticeViews.current.get(notice.noticeId)?.measureInWindow((_x, y, _width, noticeHeight) => {
        if (
          y >= 0 &&
          y + noticeHeight <= height &&
          nativeVisible.current &&
          AppState.currentState === "active"
        ) {
          acknowledged.current.add(notice.noticeId);
          void run({ environmentId, input: { type: "seen", viewId, noticeId: notice.noticeId } });
        }
      });
    }
  };
  return (
    <>
      <Button
        label={
          "Credential access · " +
          environmentLabel +
          (pending.length ? ` · ${pending.length} waiting` : "")
        }
        onPress={() => {
          select();
          setOpen(true);
        }}
      />
      {failure && (
        <Toast
          tone="danger"
          message={gt`The request failed.`}
          description={failure.error ? `${failure.site} · ${failure.error}` : failure.site}
          onDismiss={() => setFailure(undefined)}
        />
      )}
      <Modal
        visible={shown}
        animationType="none"
        onShow={() => {
          nativeVisible.current = true;
          acknowledge();
        }}
        onDismiss={() => {
          nativeVisible.current = false;
        }}
        onRequestClose={() => {
          setOpen(false);
        }}
      >
        <ScrollView
          onScroll={acknowledge}
          scrollEventThrottle={100}
          contentContainerClassName="gap-4 bg-screen px-5 pb-8 pt-16"
        >
          <Button label={hasRequests ? "Hide for now" : "Close"} onPress={() => setOpen(false)} />
          <Text className="text-2xl font-t3-semibold text-foreground">
            {locked ? "Unlock Bitwarden" : hasRequests ? "Credential request" : "Credential access"}
          </Text>
          {!hasRequests && (
            <Text className="text-sm text-foreground-muted">{environmentLabel}</Text>
          )}
          <Text className="text-sm text-foreground-muted">
            Credentials go directly to the approved program.
          </Text>
          {error && (
            <Text accessibilityRole="alert" className="text-danger">
              {error}
            </Text>
          )}
          {state?.error && <Text className="text-danger">{state.error}</Text>}
          {state?.status === "unsupported" && (
            <Text className="text-foreground">Windows security adapters are not supported.</Text>
          )}
          <View className="flex-row flex-wrap gap-2">
            {["requests", "accounts", "approvals"].map((value) => (
              <Button
                key={value}
                label={
                  value === "requests"
                    ? "Requests"
                    : value === "accounts"
                      ? gt`Vaults`
                      : "Saved approvals"
                }
                onPress={() => setSelectedTab(value)}
              />
            ))}
          </View>
          {tab === "accounts" && (
            <View className="gap-3">
              {!!state?.accounts?.length && (
                <Text className="text-sm text-foreground">
                  Unlocked accounts: {state.accounts.join(", ")}
                </Text>
              )}
              {state && state.status !== "unsupported" && (
                <VaultManager profiles={state.profiles ?? []} disabled={!canAct} act={act} />
              )}
              {state?.status === "ready" && (
                <Button
                  label={state.refreshing ? "Refreshing accounts…" : "Refresh accounts"}
                  disabled={!canAct || state.refreshing === true}
                  onPress={() => void act({ type: "refresh" })}
                />
              )}
            </View>
          )}
          {tab === "requests" && (
            <>
              {state?.notices.map((notice) => (
                <View
                  key={notice.noticeId}
                  ref={(view) => {
                    if (view) noticeViews.current.set(notice.noticeId, view);
                    else noticeViews.current.delete(notice.noticeId);
                  }}
                  className="gap-3 rounded-2xl border border-border p-4"
                  onLayout={acknowledge}
                >
                  <Text className="font-t3-medium text-foreground">
                    {notice.revoked ? "Permission revoked" : "Saved credential used automatically"}
                  </Text>
                  <Text className="text-foreground-muted">
                    {notice.site} · {notice.command}
                  </Text>
                  {notice.reason && <Text>{notice.reason}</Text>}
                  <Text className="text-xs text-foreground-muted">
                    Notice available until {new Date(notice.expiresAt).toLocaleTimeString()}
                  </Text>
                  <Button
                    label="Dismiss"
                    disabled={!canAct}
                    onPress={() => void act({ type: "dismiss", noticeId: notice.noticeId })}
                  />
                  <Button
                    label="Revoke & stop"
                    tone="danger"
                    disabled={!canAct || notice.revoked}
                    onPress={() => void act({ type: "revoke", grantId: notice.grantId })}
                  />
                </View>
              ))}
              {[...pending, ...active]
                .sort(
                  (a, b) =>
                    Number(b.origin?.threadId === viewedThread?.threadId) -
                    Number(a.origin?.threadId === viewedThread?.threadId),
                )
                .map((request) => (
                  <Approval
                    key={request.requestId}
                    request={request}
                    environmentId={environmentId}
                    environmentLabel={environmentLabel}
                    disabled={!canAct}
                    act={act}
                  />
                ))}
              {state?.requests
                .filter((r) =>
                  ["expired", "denied", "completed", "released", "revoked"].includes(r.state),
                )
                .slice(0, 3)
                .map((request) => (
                  <Text
                    key={request.requestId}
                    accessibilityLiveRegion="polite"
                    className="text-foreground-muted"
                  >
                    {request.site} ·{" "}
                    {request.state === "expired"
                      ? "Request expired. Ask the agent for a new request to continue."
                      : (request.error ?? `Request ${request.state}.`)}
                  </Text>
                ))}
            </>
          )}
          {tab === "approvals" && (
            <>
              {!state?.grants.length && (
                <Text className="text-foreground-muted">No saved approvals.</Text>
              )}
              {state?.grants.map((grant) => (
                <View key={grant.grantId} className="gap-2 rounded-xl border border-border p-4">
                  <Text className="text-foreground">
                    {grant.site} ·{" "}
                    {grant.browserScope ? (
                      gt`Browser sign-in`
                    ) : grant.passwordScope ? (
                      gt`Password access`
                    ) : (
                      <>
                        {grant.field === "sshKey" ? "SSH private key" : grant.field} ·{" "}
                        {grant.maxTtl}s maximum
                      </>
                    )}
                  </Text>
                  <Text selectable className="text-xs text-foreground-muted">
                    {JSON.stringify(
                      (grant.browserScope ?? grant.passwordScope)
                        ? {
                            scope: grant.browserScope ?? grant.passwordScope,
                            thread: grant.threadId,
                          }
                        : {
                            thread: grant.threadId,
                            executable: grant.argv[0],
                            invocationName: grant.argv0,
                            arguments: grant.argv.slice(1),
                            directory: grant.cwd,
                          },
                      null,
                      2,
                    )}
                  </Text>
                  <Button
                    label="Revoke & stop"
                    tone="danger"
                    disabled={!canAct}
                    onPress={() => void act({ type: "revoke", grantId: grant.grantId })}
                  />
                </View>
              ))}
              {state?.status === "ready" && (
                <Button
                  label="Lock vault & stop access"
                  disabled={!canAct}
                  onPress={() => void act({ type: "lock" })}
                />
              )}
              <Text className="text-xs text-foreground-muted">
                Revocation stops supervised programs and deletes credential files. It cannot erase
                copied secrets or end an established website session.
              </Text>
            </>
          )}
          {!pending.length && !state?.notices.length && (
            <Button label="Close" onPress={() => setOpen(false)} />
          )}
        </ScrollView>
      </Modal>
    </>
  );
}
function VaultManager({
  profiles,
  disabled,
  act,
}: {
  profiles: NonNullable<CredentialBrokerState["profiles"]>;
  disabled: boolean;
  act: (input: CredentialBrokerAction) => Promise<void>;
}) {
  const gt = useGT();
  const [selected, setSelected] = useState<string | null>(null);
  const [pending, setPending] = useState<string[]>([]);
  const entry = profiles.find((profile) => profile.directory === selected);
  return (
    <View className="gap-3">
      <View className="flex-row gap-2">
        <Button label={gt`Add vault`} disabled={disabled} onPress={() => setSelected("add")} />
        <Button
          label={gt`Find vaults`}
          tone="text"
          disabled={disabled}
          onPress={() => void act({ type: "discoverProfiles" })}
        />
      </View>
      {profiles.map((profile) => {
        const busy =
          pending.includes(profile.directory) ||
          profile.status === "queued" ||
          profile.status === "unlocking";
        return (
          <View key={profile.directory} className="gap-2 rounded-xl border border-border p-3">
            <Text className="text-sm font-t3-semibold text-foreground">{profile.name}</Text>
            <View className="flex-row flex-wrap gap-2">
              {profile.status === "ready" ? (
                <Text className="text-sm text-foreground-muted">{gt`Unlocked`}</Text>
              ) : (
                <Button
                  label={
                    profile.status === "queued"
                      ? gt`Queued`
                      : busy
                        ? gt`Unlocking…`
                        : gt`Unlock vault`
                  }
                  disabled={disabled || busy}
                  onPress={() => setSelected(profile.directory)}
                />
              )}
              {profile.saved && (
                <Button
                  label={gt`Forget`}
                  tone="text"
                  disabled={disabled || busy}
                  onPress={() => void act({ type: "forgetProfile", directory: profile.directory })}
                />
              )}
            </View>
            {profile.error && (
              <Text accessibilityRole="alert" className="text-sm text-destructive">
                {profile.error}
              </Text>
            )}
          </View>
        );
      })}
      {(selected === "add" || entry) && (
        <VaultPasswordForm
          key={selected}
          entry={entry}
          disabled={disabled}
          cancel={() => setSelected(null)}
          submit={(input) => {
            const key = input.profileDirectory ?? "default";
            setSelected(null);
            setPending((current) => [...current, key]);
            void act(input).finally(() =>
              setPending((current) => current.filter((value) => value !== key)),
            );
          }}
        />
      )}
      <Text className="text-xs text-foreground-muted">
        {gt`Vaults unlock one at a time. You can enter another vault’s password while an unlock is running.`}
      </Text>
    </View>
  );
}
function VaultPasswordForm({
  entry,
  disabled,
  cancel,
  submit,
}: {
  entry: NonNullable<CredentialBrokerState["profiles"]>[number] | undefined;
  disabled: boolean;
  cancel: () => void;
  submit: (input: Extract<CredentialBrokerAction, { type: "unlock" }>) => void;
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [directory, setDirectory] = useState("");
  const [executable, setExecutable] = useState("bw");
  const [password, setPassword] = useState("");
  const [advanced, setAdvanced] = useState(false);
  return (
    <View className="gap-3 rounded-xl border border-border p-3">
      <Text className="text-sm font-t3-semibold text-foreground">
        {entry ? gt`Unlock ${{ vault: entry.name }}` : gt`Add vault`}
      </Text>
      {!entry && (
        <>
          <TextInput
            value={name}
            onChangeText={setName}
            editable={!disabled}
            maxLength={320}
            accessibilityLabel={gt`Vault name`}
            placeholder={gt`Vault name`}
            className="rounded-xl border border-border bg-card px-4 py-3 text-foreground"
          />
          <TextInput
            value={directory}
            onChangeText={setDirectory}
            editable={!disabled}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel={gt`CLI profile directory (blank for default)`}
            placeholder={gt`CLI profile directory (blank for default)`}
            className="rounded-xl border border-border bg-card px-4 py-3 text-foreground"
          />
          <Button
            label={gt`Bitwarden CLI location`}
            tone="text"
            onPress={() => setAdvanced(!advanced)}
          />
          {advanced && (
            <TextInput
              value={executable}
              onChangeText={setExecutable}
              editable={!disabled}
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel={gt`Bitwarden CLI executable`}
              className="rounded-xl border border-border bg-card px-4 py-3 text-foreground"
            />
          )}
        </>
      )}
      <Text className="text-sm text-foreground">{gt`Bitwarden master password`}</Text>
      <TextInput
        secureTextEntry
        autoComplete="off"
        value={password}
        onChangeText={setPassword}
        editable={!disabled}
        maxLength={4096}
        accessibilityLabel={gt`Bitwarden master password`}
        className="rounded-xl border border-border bg-card px-4 py-3 text-foreground"
      />
      <View className="flex-row gap-2">
        <Button
          label={entry ? gt`Unlock vault` : gt`Add and unlock`}
          disabled={disabled || !password || (!entry && !name.trim())}
          onPress={() => {
            const value = password;
            setPassword("");
            submit({
              type: "unlock",
              password: value,
              ...(entry
                ? {
                    profileDirectory: entry.directory,
                    ...(!entry.saved ? { account: entry.name, executable: entry.executable } : {}),
                  }
                : { account: name, profileDirectory: directory || undefined, executable }),
            });
          }}
        />
        <Button label={gt`Cancel`} tone="text" onPress={cancel} />
      </View>
    </View>
  );
}

function Approval({
  request,
  environmentLabel,
  disabled,
  act,
}: {
  environmentId: EnvironmentId;
  request: CredentialApproval;
  environmentLabel: string;
  disabled: boolean;
  act: (input: CredentialBrokerAction) => Promise<void>;
}) {
  const gt = useGT();
  const project = useProject(
    request.origin?.projectId
      ? { environmentId: request.origin.environmentId, projectId: request.origin.projectId }
      : null,
  );
  const { environments } = useEnvironments();
  const environment = environments.find(
    (entry) => entry.environmentId === request.origin?.environmentId,
  );
  const callerLabel = request.origin
    ? [request.origin.projectName, request.origin.threadTitle].filter(Boolean).join(" · ")
    : "Unverified caller";

  const [chosenId, setSelection] = useState<string | undefined>();
  const [adding, setAdding] = useState(false);
  const [destination, setDestination] = useState<string>();
  const generated = request.generatedLogin === true;
  const destinationAccount = request.generateAccount ?? destination;
  const destinationReady =
    !generated ||
    (!!destinationAccount && !!request.destinationAccounts?.includes(destinationAccount));
  const [approvalScope, setApprovalScope] = useState<"thread" | "project" | "t3">("thread");
  const [durationSeconds, setDurationSeconds] = useState<3600 | undefined>();
  const [saveHost, setSaveHost] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [denialMessage, setDenialMessage] = useState("");
  const [showDenialReason, setShowDenialReason] = useState(false);
  const selection = request.candidates.some((c) => c.id === chosenId)
    ? chosenId
    : !request.accountFiltersCleared &&
        request.searchQuery === undefined &&
        request.candidates.length === 1 &&
        !request.candidates[0]!.hostMismatch
      ? request.candidates[0]!.id
      : undefined;
  const selected = request.candidates.find((c) => c.id === selection);
  const canAlways =
    !generated && !!request.origin && (!selected?.hostMismatch || request.canSaveHost === true);
  const unavailable = disabled || submitting || request.state !== "pending";
  const processing = ["preparing", "saving", "running"].includes(request.state);
  const submit = async (choice: "once" | "always" | "deny", noPassword = false) => {
    if (disabled || submitting) return;
    setSubmitting(true);
    return await (async () => {
      await act({
        type: "decide",
        requestId: request.requestId,
        decision: choice,
        ...(choice === "deny"
          ? { denialMessage, ...(noPassword ? { denialReason: "no_saved_password" as const } : {}) }
          : {}),
        ...(choice !== "deny" && generated && destinationAccount
          ? { generateAccount: destinationAccount }
          : {}),
        ...(choice === "always" ? { approvalScope } : {}),
        ...(choice === "always" && durationSeconds ? { durationSeconds } : {}),
        ...(choice !== "deny" && saveHost ? { saveHost: true } : {}),
        ...(choice !== "deny" && selection ? { candidateId: selection } : {}),
      });
    })().finally(() => {
      setSubmitting(false);
    });
  };
  return (
    <View className="gap-4">
      <View className="gap-2">
        <Text className="text-xl font-t3-semibold text-foreground">{request.site}</Text>
        <View className="flex-row flex-wrap items-center gap-1.5">
          {project ? (
            <ProjectFavicon
              environmentId={project.environmentId}
              projectTitle={project.title}
              workspaceRoot={project.workspaceRoot}
              faviconPath={project.faviconPath}
              projectIcon={project.projectIcon}
              size={16}
            />
          ) : null}
          {callerLabel ? (
            <Text className="text-sm text-foreground-muted">{callerLabel} ·</Text>
          ) : null}
          <EnvironmentMachineSymbol
            kind={resolveEnvironmentMachineKind(environment?.serverConfig ?? null)}
            size={16}
            tintColorClassName="accent-icon"
          />
          <Text className="text-sm text-foreground-muted">{environmentLabel}</Text>
        </View>
        <Text className="text-foreground">{request.reason}</Text>
        {request.browserSignIn && (
          <Text className="text-xs text-foreground-muted">
            {gt`T3 sends the saved login to this site. Programs do not receive the password.`}
          </Text>
        )}
        <Text className="text-xs text-foreground-muted">{request.ttlSeconds}s per use</Text>
      </View>
      {generated && (
        <View className="gap-2">
          <Text className="font-medium text-foreground">{gt`Save to vault`}</Text>
          {request.generateAccount ? (
            <Text className="text-foreground">{request.generateAccount}</Text>
          ) : (
            <View className="flex-row flex-wrap gap-2">
              {(request.destinationAccounts ?? []).map((account) => (
                <Button
                  key={account}
                  label={account}
                  tone={destination === account ? "primary" : "secondary"}
                  disabled={unavailable}
                  onPress={() => setDestination(account)}
                />
              ))}
            </View>
          )}
          {request.generateAccount && !destinationReady && (
            <Text accessibilityRole="alert" className="text-danger">
              {gt`Unlock the destination vault before approving.`}
            </Text>
          )}
          <Text className="text-xs text-foreground-muted">
            {gt`Creates a new login with a generated password. Access applies to this operation only.`}
          </Text>
        </View>
      )}
      {(request.accountFilter !== undefined || !!request.excludedAccounts?.length) && (
        <View className="gap-2 rounded-xl border border-border p-3">
          <Text className="font-t3-medium text-foreground">
            {request.accountFiltersCleared ? gt`Account filters cleared` : gt`Account filters`}
          </Text>
          {!request.accountFiltersCleared && (
            <>
              {request.accountFilter !== undefined && (
                <Text className="text-foreground">
                  {gt`Only account: ${{ account: request.accountFilter }}`}
                </Text>
              )}
              {!!request.excludedAccounts?.length && (
                <Text className="text-foreground">
                  {gt`Excluded accounts: ${{ accounts: request.excludedAccounts.join(", ") }}`}
                </Text>
              )}
              <Text className="text-xs text-foreground-muted">
                {gt`Filters match exact, case-sensitive usernames or credential IDs, even when searching Bitwarden.`}
              </Text>
            </>
          )}
          {request.accountFiltersCleared && (
            <Text className="text-xs text-foreground-muted">
              {gt`Choose a saved credential, then approve access. This change applies only to this request.`}
            </Text>
          )}
          {request.canSearch && (
            <Button
              tone="secondary"
              disabled={unavailable || !!request.grantId}
              label={
                request.accountFiltersCleared
                  ? gt`Restore account filters`
                  : gt`Clear account filters`
              }
              onPress={() => {
                setSelection(undefined);
                setSaveHost(false);
                void act({
                  type: "setAccountFilters",
                  requestId: request.requestId,
                  enabled: request.accountFiltersCleared === true,
                });
              }}
            />
          )}
        </View>
      )}
      {processing ? (
        <View className="gap-3 rounded-xl bg-card p-4">
          <Text accessibilityLiveRegion="polite" className="font-t3-medium text-foreground">
            {request.state === "running"
              ? "Program is running"
              : request.state === "saving"
                ? "Saving credential to Bitwarden…"
                : "Preparing approved access…"}
          </Text>
          <Text className="text-foreground-muted">
            You can keep working. Stop ends this operation and removes temporary credential access.
          </Text>
          <Button
            label="Stop operation"
            tone="danger"
            disabled={disabled}
            onPress={() => void act({ type: "stop", requestId: request.requestId })}
          />
        </View>
      ) : request.state === "awaiting_unlock" ? (
        <Text className="text-foreground-muted">
          Unlock Bitwarden to choose a credential for this request.
        </Text>
      ) : (
        <>
          <View className="gap-3">
            <View className="flex-row items-center justify-between gap-2">
              <Text className="font-t3-medium text-foreground">
                {adding || generated
                  ? gt`New login`
                  : request.field === "ssh"
                    ? "SSH key or login"
                    : request.field === "sshKey"
                      ? "SSH key"
                      : "Saved credential"}
              </Text>
              {request.canSave && (
                <Button
                  label={adding ? "Choose saved credential" : "Add credential"}
                  tone="text"
                  disabled={unavailable}
                  onPress={() => setAdding(!adding)}
                />
              )}
            </View>
            {adding ? (
              <SaveLogin request={request} disabled={disabled || submitting} act={act} />
            ) : (
              <>
                {request.canSearch && (
                  <VaultSearch
                    key={request.searchQuery}
                    request={request}
                    disabled={unavailable || !!request.grantId}
                    search={(query) => {
                      setSelection(undefined);
                      void act({
                        type: "search",
                        requestId: request.requestId,
                        ...(query !== undefined ? { query } : {}),
                      });
                    }}
                  />
                )}
                {request.state === "searching" ? (
                  <Text accessibilityLiveRegion="polite" className="py-3 text-foreground-muted">
                    {request.searchPhase === "syncing"
                      ? "Syncing Bitwarden…"
                      : "Finding credentials…"}
                  </Text>
                ) : request.candidates.length ? (
                  <ScrollView
                    className="max-h-56 rounded-xl border border-border"
                    nestedScrollEnabled
                  >
                    <View accessibilityRole="radiogroup">
                      {request.candidates.map((c) => (
                        <Pressable
                          key={c.id}
                          accessibilityRole="radio"
                          accessibilityState={{
                            checked: selection === c.id,
                            disabled: disabled || submitting,
                          }}
                          accessibilityLabel={[
                            c.name,
                            c.kind === "sshKey" ? "SSH key" : c.kind === "login" ? "Login" : "",
                            c.username,
                            c.hosts.join(", ") || "No saved host",
                            c.matchReason === "shortHost"
                              ? "Short hostname suggestion"
                              : c.matchReason === "wildcard"
                                ? "Wildcard host suggestion"
                                : c.hostMismatch
                                  ? "Host does not match"
                                  : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                          disabled={disabled || submitting}
                          onPress={() => setSelection(c.id)}
                          className={selection === c.id ? "gap-1 bg-card p-3" : "gap-1 p-3"}
                        >
                          <Text className="font-t3-medium text-foreground">
                            {selection === c.id ? "✓ " : ""}
                            {c.name}
                            {c.kind ? ` · ${c.kind === "sshKey" ? "SSH key" : "Login"}` : ""}
                          </Text>
                          <Text className="text-xs text-foreground-muted">
                            {[c.username, c.hosts.join(", ") || "No saved host"]
                              .filter(Boolean)
                              .join(" · ")}
                          </Text>
                          {c.hostMismatch && (
                            <Text className="text-xs text-foreground-muted">
                              {c.matchReason === "shortHost"
                                ? "Short hostname suggestion"
                                : c.matchReason === "wildcard"
                                  ? "Wildcard host suggestion"
                                  : "Host does not match"}{" "}
                              · confirm before allowing
                            </Text>
                          )}
                        </Pressable>
                      ))}
                    </View>
                  </ScrollView>
                ) : (
                  !request.error && (
                    <Text className="text-foreground-muted">
                      No credentials found. Search all Bitwarden or add a login.
                    </Text>
                  )
                )}
              </>
            )}
            {request.error && (
              <Text accessibilityRole="alert" className="text-danger">
                {request.error}
              </Text>
            )}
          </View>
          {!adding && (
            <>
              {!generated && (
                <Text className="text-xs text-foreground-muted">
                  {selected?.hostMismatch
                    ? `Always allow also saves ${request.site} to this credential in Bitwarden. Existing hosts are kept.`
                    : request.passwordAccess
                      ? gt`Commands in the selected scope can use this saved password. Revoke anytime in Saved approvals.`
                      : request.browserSignIn
                        ? gt`Remembered access applies to this site and login. Revoke anytime in Saved approvals.`
                        : "Remembered access applies to this credential and command. Revoke anytime in Saved approvals."}
                </Text>
              )}
              <View className="flex-row flex-wrap justify-end gap-2">
                {!generated && (
                  <>
                    <Button
                      label={`Scope: ${approvalScope}`}
                      onPress={() =>
                        setApprovalScope(
                          approvalScope === "thread"
                            ? "project"
                            : approvalScope === "project" && !request.passwordAccess
                              ? "t3"
                              : "thread",
                        )
                      }
                    />
                    <Button
                      label={durationSeconds ? "Duration: 1 hour" : "Duration: unlimited"}
                      onPress={() => setDurationSeconds(durationSeconds ? undefined : 3600)}
                    />
                    {selected?.hostMismatch && request.canSaveHost && (
                      <Button
                        label={
                          saveHost ? "✓ Save domain to credential" : "Save domain to credential"
                        }
                        onPress={() => setSaveHost(!saveHost)}
                      />
                    )}
                    <Button
                      label={
                        durationSeconds
                          ? "Allow for 1 hour"
                          : `Allow for ${approvalScope === "t3" ? "T3" : `this ${approvalScope}`}`
                      }
                      tone="secondary"
                      disabled={unavailable || !selection || !canAlways}
                      onPress={() => void submit("always")}
                    />
                  </>
                )}
                <Button
                  label="Allow once"
                  tone="primary"
                  loading={submitting}
                  disabled={unavailable || !selection || !destinationReady}
                  onPress={() => void submit("once")}
                />
              </View>
            </>
          )}
        </>
      )}
      {["pending", "searching", "awaiting_unlock"].includes(request.state) && (
        <View className="gap-3 border-t border-border pt-3">
          <Button
            label={gt`Add a denial reason (optional)`}
            tone="text"
            onPress={() => setShowDenialReason(!showDenialReason)}
          />
          {showDenialReason && (
            <TextInput
              value={denialMessage}
              onChangeText={setDenialMessage}
              maxLength={500}
              editable={!disabled && !submitting}
              accessibilityLabel={gt`Denial reason`}
              placeholder={gt`Sent to the agent. Do not include passwords.`}
              className="rounded-xl border border-border bg-card px-4 py-3 text-foreground"
            />
          )}
          <View className="flex-row flex-wrap gap-2">
            {!generated && !["ssh", "sshKey"].includes(request.field) && (
              <Button
                label={gt`No password exists`}
                disabled={disabled || submitting}
                onPress={() => void submit("deny", true)}
              />
            )}
            <Button
              label={gt`Deny`}
              tone="text"
              disabled={disabled || submitting}
              onPress={() => void submit("deny")}
            />
          </View>
        </View>
      )}
      <Text className="text-sm text-foreground">
        {request.browserSignIn ? gt`Browser sign-in` : "Request details"}
      </Text>
      <Text selectable className="text-xs text-foreground-muted">
        {JSON.stringify(
          {
            agent: request.origin?.agent,
            ...(request.browserSignIn
              ? {}
              : {
                  executable: request.argv[0],
                  arguments: request.argv.slice(1),
                  directory: request.cwd,
                }),
            fields: request.field,
            lifetimeSeconds: request.ttlSeconds,
            search: request.searchDiagnostics,
          },
          null,
          2,
        )}
      </Text>
    </View>
  );
}

function VaultSearch({
  request,
  disabled,
  search,
}: {
  request: CredentialApproval;
  disabled: boolean;
  search: (query?: string) => void;
}) {
  const [query, setQuery] = useState(request.searchQuery ?? "");
  return (
    <View className="gap-2">
      <Text className="text-sm text-foreground">Search Bitwarden</Text>
      <TextInput
        accessibilityLabel="Search Bitwarden by name, username, or URL"
        value={query}
        onChangeText={setQuery}
        editable={!disabled}
        maxLength={200}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="Name, username, or URL"
        className="rounded-xl border border-border px-3 py-2 text-foreground"
        returnKeyType="search"
        onSubmitEditing={() => {
          if (!disabled) search(query);
        }}
      />
      <Button label="Search" disabled={disabled} onPress={() => search(query)} />
      <Text className="text-xs text-foreground-muted">
        Search names, usernames, and domains/URLs. Leave blank to browse.
      </Text>
      {request.searchQuery !== undefined && (
        <Button
          label="Use suggested credentials"
          tone="text"
          disabled={disabled}
          onPress={() => search()}
        />
      )}
    </View>
  );
}

function SaveLogin({
  request,
  disabled,
  act,
}: {
  request: CredentialApproval;
  disabled: boolean;
  act: (input: CredentialBrokerAction) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [google, setGoogle] = useState(false);
  const account = useRef("");
  const username = useRef("");
  const password = useRef("");
  const usernameInput = useRef<TextInputInstance>(null);
  const passwordInput = useRef<TextInputInstance>(null);
  const clear = () => {
    username.current = "";
    password.current = "";
    usernameInput.current?.clear();
    passwordInput.current?.clear();
  };
  return (
    <View className="gap-2">
      <Text className="text-xs text-foreground-muted">
        Create a new Bitwarden login for {request.site} and share it once with this program. Enter
        the site password, not your vault master password. Values stay out of chat.
      </Text>
      {request.field === "username" && (
        <Button
          label={google ? "Use a regular login" : "Sign in with Google"}
          disabled={disabled || busy}
          onPress={() => {
            clear();
            setGoogle(!google);
          }}
        />
      )}
      {google && (
        <Text className="text-sm text-foreground">
          Save the Google email you use for this site. No Google password is needed.
        </Text>
      )}
      <Text className="text-sm text-foreground">
        Destination account (required with multiple accounts)
      </Text>
      <TextInput
        accessibilityLabel="Destination Bitwarden account"
        onChangeText={(value) => {
          account.current = value;
        }}
        autoCapitalize="none"
        autoCorrect={false}
        className="rounded-xl border border-border bg-card px-4 py-3 text-foreground"
      />
      <Text className="text-sm text-foreground">Username or email</Text>
      <TextInput
        ref={usernameInput}
        accessibilityLabel="New login username"
        placeholder="Username or email"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={google ? 320 : 4096}
        editable={!disabled && !busy}
        onChangeText={(value) => {
          username.current = value;
        }}
        className="rounded-lg border border-border p-3 text-foreground"
      />
      {!google && (
        <>
          <Text className="text-sm text-foreground">Site password</Text>
          <TextInput
            ref={passwordInput}
            accessibilityLabel="New login password"
            placeholder="Site password"
            secureTextEntry
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={4096}
            editable={!disabled && !busy}
            onChangeText={(value) => {
              password.current = value;
            }}
            className="rounded-lg border border-border p-3 text-foreground"
          />
        </>
      )}
      <Button
        label={busy ? "Saving…" : "Save to Bitwarden & allow once"}
        disabled={disabled || busy}
        onPress={() => {
          if (
            disabled ||
            busy ||
            (request.field !== "password" && !username.current) ||
            (request.field !== "username" && !password.current)
          )
            return;
          const login = {
            account: account.current || undefined,
            username: username.current,
            password: google ? "" : password.current,
            ...(google ? { authProvider: "google" as const } : {}),
          };
          clear();
          setBusy(true);
          void act({ type: "saveLogin", requestId: request.requestId, ...login }).finally(() =>
            setBusy(false),
          );
        }}
      />
    </View>
  );
}
