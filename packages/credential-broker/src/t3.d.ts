import type {
  CredentialBrokerState,
  CredentialBrokerAction,
  CredentialCaller,
  CredentialExecInput,
  CredentialExecution,
  CredentialSignInInput,
} from "@t3tools/contracts";
export class T3CredentialBroker {
  constructor(options: {
    runtime: string;
    onVaultFailure?: (failure: unknown) => void;
    profileRegistryFile?: string;
    workerEntrypoint?: ReadonlyArray<string>;
  });
  state(): CredentialBrokerState;
  subscribe(
    sessionId: string,
    viewId: string,
    listener: (state: CredentialBrokerState) => void,
  ): () => void;
  action(sessionId: string, input: CredentialBrokerAction): Promise<void>;
  execute(
    origin: CredentialCaller,
    input: CredentialExecInput,
    signal?: AbortSignal,
    consumerEnvironment?: { readonly T3_BROWSER_URL: string },
  ): Promise<CredentialExecution>;
  signIn(
    origin: CredentialCaller,
    input: CredentialSignInInput,
    signal: AbortSignal,
    submit: (login: string, signal: AbortSignal) => Promise<void>,
  ): Promise<CredentialExecution>;
  cancelCall(toolCallId: string): Promise<void>;
  cancelSession(providerSessionId: string): Promise<void>;
  close(): Promise<void>;
}
