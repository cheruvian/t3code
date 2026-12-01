// @effect-diagnostics globalDate:off - The CDP recorder fixture uses the browser wall clock for copy-key windows.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as PreviewAgentActivity from "./PreviewAgentActivity.ts";
// @effect-diagnostics globalFetchInEffect:off - Consumer bridge fixtures exercise real loopback HTTP without a browser or vault.
import * as NodeEvents from "node:events";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationSnapshot,
  type PreviewAutomationStatus,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";

import * as Stream from "effect/Stream";
import type { BrowserContext, Page } from "playwright-core";
import { beforeEach, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopChannel from "./DesktopBrowserChannel.ts";
import * as Manager from "./Manager.ts";
import * as ServerBrowser from "./ServerBrowser.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";

vi.mock("./ServerBrowserContexts.ts", () => ({
  presentAsChrome: async () => {},
  ServerBrowserContexts: class {
    private readonly onClose: ((context: BrowserContext) => void) | undefined;
    constructor(options: { onContextClose?: (context: BrowserContext) => void }) {
      this.onClose = options.onContextClose;
    }
    async contextFor(profileId: string, isolationKey?: string) {
      contextRequests.push({ profileId, isolated: isolationKey !== undefined });
      if (contextFailure) throw contextFailure;
      await contextGate?.promise;
      const context = makeContext(this.onClose);
      contexts.push(context);
      return context as unknown as BrowserContext;
    }
    async scratchPage() {
      return makeContext().page as unknown as Page;
    }
    async connectDesktopPage(endpoint: string) {
      const context = makeContext();
      if (desktopInitialUrl) await context.page.goto(desktopInitialUrl);
      desktopConnections.push({ endpoint, context });
      return { browser: { close: async () => {} }, page: context.page as unknown as Page };
    }
    async close() {
      for (const context of contexts) await context.close();
    }
  },
}));

function makeFrame() {
  const frame = {
    copy: "",
    copyAt: 0,
    detached: false,
    isDetached: () => frame.detached,
    recording: Promise.withResolvers<void>(),
  };
  return frame;
}

function makeSession(frame?: ReturnType<typeof makeFrame>) {
  const events = new NodeEvents.EventEmitter();
  return {
    on: vi.fn((name: string, listener: () => void) => events.on(name, listener)),
    emit: (name: string) => events.emit(name),
    detach: vi.fn(async () => {}),
    send: vi.fn(async (method: string, input?: unknown): Promise<Record<string, unknown>> => {
      if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{}] };
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 0 } };
      if (method === "Page.captureScreenshot") {
        const header = Buffer.alloc(24);
        header.write("IHDR", 12);
        header.writeUInt32BE(1280, 16);
        header.writeUInt32BE(800, 20);
        return { data: header.toString("base64") };
      }
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") {
        const contexts: Record<string, number> = {
          "t3-preview-viewport": 9,
          "t3-preview-title": 11,
          "t3-preview": 1,
        };
        return { executionContextId: contexts[(input as { worldName: string }).worldName] ?? 7 };
      }
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 11)
        return new Promise(() => {});
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 1)
        return { result: { value: [] } };
      if (method === "Page.addScriptToEvaluateOnNewDocument") frame?.recording.resolve();
      if (method === "Input.dispatchKeyEvent" && (input as { commands?: unknown }).commands) {
        if (focusedFrame) {
          focusedFrame.copy = keyCopy;
          focusedFrame.copyAt = Date.now();
        } else pageCopy = keyCopy;
      }
      if (method === "Runtime.evaluate" && (input as { contextId?: number }).contextId === 7) {
        const expression = (input as { expression: string }).expression;
        const window = /takeCopy\?\.\((\d+), (\d+)\)/.exec(expression);
        const inWindow =
          !frame ||
          !window ||
          (frame.copyAt >= Number(window[1]) && frame.copyAt <= Number(window[2]));
        const value = inWindow ? (frame ? frame.copy : pageCopy) : "";
        if (frame) frame.copy = "";
        else pageCopy = "";
        return { result: { value } };
      }
      if (method === "Runtime.callFunctionOn") {
        const header = Buffer.alloc(24);
        header.write("IHDR", 12);
        header.writeUInt32BE(1280, 16);
        header.writeUInt32BE(800, 20);
        return { result: { value: header.toString("base64") } };
      }
      return { result: { value: "evaluated" } };
    }),
  };
}

function makeContext(onClose?: (context: BrowserContext) => void) {
  const events = new NodeEvents.EventEmitter();
  const sessions: ReturnType<typeof makeSession>[] = [];
  let url = "about:blank";
  let viewport = { width: 1280, height: 800 };
  let closed = false;
  let contextClosed = false;
  const page = {
    on: (name: string, callback: (...args: unknown[]) => void) => events.on(name, callback),
    once: (name: string, callback: (...args: unknown[]) => void) => events.once(name, callback),
    off: (name: string, callback: (...args: unknown[]) => void) => events.off(name, callback),
    emit: (name: string, ...args: unknown[]) => events.emit(name, ...args),
    emitAsync: (name: string, ...args: unknown[]) =>
      Promise.all(events.listeners(name).map((listener) => listener(...args))),
    setDefaultTimeout: vi.fn(),
    setDefaultNavigationTimeout: vi.fn(),
    context: () => context,
    mainFrame: () => page,
    frames: () => [page],
    url: () => url,
    title: vi.fn(async () => "test page"),
    viewportSize: () => viewport,
    setViewportSize: vi.fn(async (size: typeof viewport) => {
      viewport = size;
    }),
    goto: vi.fn(async (next: string) => {
      url = next;
      events.emit("load");
    }),
    goBack: vi.fn(async () => {}),
    goForward: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
    emulateMedia: vi.fn(async () => {}),
    waitForLoadState: vi.fn(async () => {}),
    evaluate: vi.fn(async () => ({
      url,
      title: "test page",
      loading: false,
      visibleText: "delete",
      interactiveElements: [],
    })),
    ariaSnapshot: vi.fn(async () => '- button "delete" [ref=e1]'),
    locator: vi.fn(() => {
      throw new Error("Unexpected locator action");
    }),
    isClosed: () => closed,
    close: vi.fn(async () => {
      if (!closed) {
        closed = true;
        events.emit("close");
      }
    }),
  };
  const context = {
    page,
    sessions,
    newPage: async () => page as unknown as Page,
    grantPermissions: vi.fn(async () => {}),
    newCDPSession: async (target: unknown) => {
      const session = makeSession(
        target === page ? undefined : (target as ReturnType<typeof makeFrame>),
      );
      sessions.push(session);
      return session;
    },
    close: vi.fn(async () => {
      if (contextClosed) return;
      contextClosed = true;
      await page.close();
      onClose?.(context as unknown as BrowserContext);
    }),
  };
  return context;
}

const contexts: ReturnType<typeof makeContext>[] = [];
const contextRequests: Array<{ profileId: string; isolated: boolean }> = [];
let contextGate: PromiseWithResolvers<void> | null = null;
let pageCopy = "";
let keyCopy = "";
let focusedFrame: ReturnType<typeof makeFrame> | null = null;
let contextFailure: Error | null = null;
let desktopRendersNext = false;
let desktopUnavailable = false;
let desktopInitialUrl: string | undefined;
const desktopDetaches = new NodeEvents.EventEmitter();
const desktopTabs = new Set<string>();
const desktopRenders = (tabId: string) => {
  if (desktopRendersNext) {
    desktopRendersNext = false;
    desktopTabs.add(tabId);
  }
  return desktopTabs.has(tabId);
};
const releasedDesktopTabs: Array<string> = [];
const desktopConnections: Array<{ endpoint: string; context: ReturnType<typeof makeContext> }> = [];
const testThread = {
  threadId: ThreadId.make("browser-test-thread"),
  providerSessionId: "agent-a",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const scope = {
  environmentId: EnvironmentId.make("browser-test-environment"),
  thread: testThread,
  client: undefined,
  requestNamespace: "browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const asSession = (providerSessionId: string) => ({
  ...scope,
  thread: { ...testThread, providerSessionId },
});
const settledThreads = new Set<string>();
const runningThreads = new Set<string>();
let domainEvents: PubSub.PubSub<OrchestrationV2DomainEvent>;
const dependencies = Layer.mergeAll(
  PreviewAgentActivity.layer,
  Broker.layer,
  Manager.layer,
  Layer.unwrap(
    Effect.gen(function* () {
      domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
      return Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.fromPubSub(domainEvents),
      });
    }),
  ),
  Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadShell: (threadId) =>
      Effect.sync(
        () =>
          // Only the persisted settlement and activity fields are read by this service.
          ({
            id: threadId,
            settledOverride: settledThreads.has(threadId) ? "settled" : null,
            activityRunStatus: runningThreads.has(threadId) ? ("running" as const) : null,
          }) as OrchestrationV2ThreadShell,
      ),
  }),
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(scope.environmentId),
    getDescriptor: Effect.die("unused descriptor"),
  }),
  Layer.succeed(PreviewBrowser.PreviewBrowser, {
    executable: Effect.die("mock Chromium does not need an executable"),
    installed: Effect.die("mock Chromium does not need an executable"),
  }),
  Layer.succeed(DesktopChannel.DesktopBrowserChannel, {
    loadFailure: () => undefined,
    get available() {
      return desktopUnavailable || desktopRendersNext || desktopTabs.size > 0;
    },
    awaitShown: (key) => Effect.sync(() => desktopRenders(key.tabId)),
    isShown: (key) => desktopRenders(key.tabId),
    awaitAttached: (key) => Effect.sync(() => desktopRenders(key.tabId)),
    detached: Stream.callback<{ threadId: string; tabId: string }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onDetach = (key: { threadId: string; tabId: string }) =>
            Queue.offerUnsafe(queue, key);
          desktopDetaches.on("detach", onDetach);
          return onDetach;
        }),
        (onDetach) => Effect.sync(() => desktopDetaches.off("detach", onDetach)),
      ),
    ),
    attached: Stream.callback<{ threadId: string; tabId: string }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onAttach = (key: { threadId: string; tabId: string }) =>
            Queue.offerUnsafe(queue, key);
          desktopDetaches.on("attach", onAttach);
          return onAttach;
        }),
        (onAttach) => Effect.sync(() => desktopDetaches.off("attach", onAttach)),
      ),
    ),
    isAttached: (key) => Effect.sync(() => desktopRenders(key.tabId)),
    endpoint: (key) =>
      Effect.acquireRelease(Effect.succeed(`ws://desktop/${key.tabId}`), () =>
        Effect.sync(() => releasedDesktopTabs.push(key.tabId)),
      ),
    pointer: () => Effect.void,
    turn: () => Effect.void,
  }),
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-browser-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layer = ServerBrowser.layer.pipe(Layer.provideMerge(dependencies));
const ready = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const broker = yield* Broker.PreviewAutomationBroker;
  yield* Effect.yieldNow;
  const opened = yield* broker.invoke<PreviewAutomationStatus>({
    scope,
    operation: "open",
    input: { reuseExistingTab: false, show: false },
  });
  const tabId = PreviewTabId.make(opened.tabId!);
  return { browser, broker, tabId };
});
const stallViewer = (
  viewer: ServerBrowser.ServerBrowserViewer,
  item: ServerBrowser.ServerBrowserViewerOutput,
) => {
  const output = viewer.output as unknown as Queue.Queue<ServerBrowser.ServerBrowserViewerOutput>;
  while (Queue.offerUnsafe(output, item));
};
const viewerInput = (tabId: string, canOperate: boolean) => ({
  threadId: scope.thread.threadId,
  tabId,
  canOperate,
  maxWidth: 1280,
  maxHeight: 800,
  quality: 70,
});

beforeEach(() => {
  contexts.length = 0;
  contextRequests.length = 0;
  contextGate = null;
  contextFailure = null;
  pageCopy = "";
  keyCopy = "";
  focusedFrame = null;
  desktopTabs.clear();
  desktopRendersNext = false;
  desktopUnavailable = false;
  desktopInitialUrl = undefined;
  releasedDesktopTabs.length = 0;
  desktopConnections.length = 0;
  settledThreads.clear();
  runningThreads.clear();
});

it.live(
  "settlement releases an unwatched renderer and reopening restores its URL and context",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { browser, broker, tabId } = yield* ready;
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/settled", readiness: "commit" },
        });
        const context = contexts[0]!;
        const manager = yield* Manager.PreviewManager;
        const before = yield* manager.list({ threadId: testThread.threadId });
        const closed = Promise.withResolvers<void>();
        context.page.once("close", () => closed.resolve());
        settledThreads.add(testThread.threadId);
        yield* PubSub.publish(domainEvents, {
          type: "thread.settled",
          threadId: testThread.threadId,
        } as OrchestrationV2DomainEvent);
        yield* Effect.promise(() => closed.promise);
        expect(context.page.isClosed()).toBe(true);
        expect(context.close).not.toHaveBeenCalled();
        expect((yield* manager.list({ threadId: testThread.threadId })).sessions).toEqual(
          before.sessions,
        );
        yield* browser.attachViewer(viewerInput(tabId, false));
        expect(contexts.at(-1)!.page.goto).toHaveBeenCalledWith(
          "http://localhost:5173/settled",
          expect.anything(),
        );
        expect(contexts.at(-1)!.page.isClosed()).toBe(false);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("settlement keeps a watched tab until its last viewer leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      settledThreads.add(testThread.threadId);
      const closed = Promise.withResolvers<void>();
      page.once("close", () => closed.resolve());
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* browser.attachViewer(viewerInput(tabId, false));
          yield* browser.releaseSettledThread(testThread.threadId);
          expect(page.isClosed()).toBe(false);
        }),
      );
      yield* Effect.promise(() => closed.promise);
      expect(page.isClosed()).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("settlement cleanup preserves re-engaged and running threads", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser } = yield* ready;
      const page = contexts[0]!.page;
      yield* browser.releaseSettledThread(testThread.threadId);
      expect(page.isClosed()).toBe(false);
      settledThreads.add(testThread.threadId);
      runningThreads.add(testThread.threadId);
      yield* browser.releaseSettledThread(testThread.threadId);
      expect(page.isClosed()).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an agent reuses its suspended tab without creating a duplicate session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      settledThreads.add(testThread.threadId);
      yield* browser.releaseSettledThread(testThread.threadId);
      const opened = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { show: false },
      });
      expect(opened.tabId).toBe(tabId);
      expect(opened.available).toBe(true);
      const manager = yield* Manager.PreviewManager;
      expect((yield* manager.list({ threadId: testThread.threadId })).sessions).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("permanently closing a suspended tab releases its retained storage context", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const context = contexts[0]!;
      settledThreads.add(testThread.threadId);
      yield* browser.releaseSettledThread(testThread.threadId);
      expect(context.close).not.toHaveBeenCalled();
      const closed = Promise.withResolvers<void>();
      const close = context.close.getMockImplementation()!;
      context.close.mockImplementationOnce(async () => {
        await close();
        closed.resolve();
      });
      const manager = yield* Manager.PreviewManager;
      yield* manager.close({ threadId: testThread.threadId, tabId });
      yield* Effect.promise(() => closed.promise);
      expect(context.close).toHaveBeenCalledOnce();
      expect((yield* manager.list({ threadId: testThread.threadId })).sessions).toHaveLength(0);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("settlement releases user-opened server tabs but preserves desktop-owned tabs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const human = yield* manager.open({
        threadId: testThread.threadId,
        runtime: "server",
        url: "http://localhost:5173/human",
      });
      yield* Effect.scoped(browser.attachViewer(viewerInput(human.tabId, false)));
      const humanPage = contexts.at(-1)!.page;
      desktopRendersNext = true;
      const desktop = yield* manager.open({ threadId: testThread.threadId, runtime: "server" });
      yield* Effect.scoped(browser.attachViewer(viewerInput(desktop.tabId, false)));
      const desktopPage = desktopConnections.at(-1)!.context.page;
      settledThreads.add(testThread.threadId);
      yield* browser.releaseSettledThread(testThread.threadId);
      expect(humanPage.isClosed()).toBe(true);
      expect(desktopPage.isClosed()).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("settlement waits for a running navigation before releasing its renderer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const started = Promise.withResolvers<void>();
      const committed = Promise.withResolvers<void>();
      page.goto.mockImplementationOnce(async () => {
        started.resolve();
        await committed.promise;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
      const navigating = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "http://localhost:5173/busy", readiness: "commit" },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => started.promise);
      settledThreads.add(testThread.threadId);
      yield* browser.releaseSettledThread(testThread.threadId);
      expect(page.isClosed()).toBe(false);
      const later = (yield* Clock.currentTimeMillis) + 31 * 60 * 1000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(later);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      // Opening another tab runs the idle sweep; it must retain this settled
      // tab's session while navigation protects its renderer.
      yield* broker.invoke({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      expect(page.isClosed()).toBe(false);
      committed.resolve();
      yield* Fiber.join(navigating);
      yield* browser.releaseSettledThread(testThread.threadId);
      expect(page.isClosed()).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("readiness none responds immediately but takeover input waits for navigation commit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      const committed = Promise.withResolvers<void>();
      const events: string[] = [];
      contexts[0]!.page.goto.mockImplementationOnce(async () => {
        await committed.promise;
        events.push("navigation committed");
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
      const response = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "navigate",
        input: { url: "http://localhost:5173/next", readiness: "none" },
      });
      expect(response.available).toBe(true);
      expect(events).toEqual([]);
      yield* Queue.clear(viewer.output);
      const takeover = yield* viewer.input({ type: "takeControl" }).pipe(Effect.forkScoped);
      let control = yield* Queue.take(viewer.output);
      while (control._tag !== "control" || control.controller !== "you") {
        control = yield* Queue.take(viewer.output);
      }
      const cdp = contexts[0]!.sessions.at(-1)!;
      const send = cdp.send.getMockImplementation()!;
      cdp.send.mockImplementation(async (operation, input) => {
        if (operation === "Input.insertText") events.push("human typed");
        return send(operation, input);
      });
      const typing = yield* viewer.input({ type: "text", text: "hello" }).pipe(Effect.forkScoped);
      yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
      expect(events).toEqual([]);
      committed.resolve();
      yield* Fiber.join(takeover);
      yield* Fiber.join(typing);
      expect(events).toEqual(["navigation committed", "human typed"]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live.each([
  { method: "goto" as const, message: { type: "navigate", url: "http://localhost:5173/next" } },
  { method: "goBack" as const, message: { type: "history", delta: -1 } },
  { method: "goForward" as const, message: { type: "history", delta: 1 } },
  { method: "reload" as const, message: { type: "reload" } },
])("release waits for viewer $method to commit before agent actions", ({ method, message }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      yield* Queue.clear(viewer.output);
      const started = Promise.withResolvers<void>();
      const committed = Promise.withResolvers<void>();
      const events: string[] = [];
      contexts[0]!.page[method].mockImplementationOnce(async () => {
        started.resolve();
        await committed.promise;
        events.push("navigation committed");
      });
      const navigate = yield* viewer.input(message).pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() => Effect.sync(() => committed.resolve()));
      yield* Effect.promise(() => started.promise);
      const releasing = yield* viewer.input({ type: "releaseControl" }).pipe(Effect.forkScoped);
      let control = yield* Queue.take(viewer.output);
      while (control._tag !== "control" || control.controller !== "agent") {
        control = yield* Queue.take(viewer.output);
      }
      const cdp = contexts[0]!.sessions[0]!;
      const send = cdp.send.getMockImplementation()!;
      cdp.send.mockImplementation(async (operation, input) => {
        if (operation === "Runtime.evaluate") events.push("agent acted");
        return send(operation, input);
      });
      const resumed = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: "resumed()" },
        })
        .pipe(Effect.forkScoped);
      yield* broker.invoke({ scope, tabId, operation: "status", input: {} });
      expect(events).toEqual([]);
      committed.resolve();
      yield* Fiber.join(navigate);
      yield* Fiber.join(releasing);
      yield* Fiber.join(resumed);
      expect(events).toEqual(["navigation committed", "agent acted"]);
      const calls = contexts[0]!.page[method].mock.calls;
      expect(calls[0]?.at(-1)).toMatchObject({ waitUntil: "commit", timeout: 15_000 });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("applies any client's viewport, appearance, and zoom to a headless tab", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { tabId } = yield* ready;
      const manager = yield* Manager.PreviewManager;
      const page = contexts[0]!.page;
      const session = contexts[0]!.sessions[0]!;
      const target = { threadId: scope.thread.threadId, tabId };
      yield* manager.resize({ ...target, viewport: { _tag: "freeform", width: 390, height: 844 } });
      yield* manager.adjust({ ...target, colorScheme: "dark", zoomFactor: 1.25 });
      const reloaded = Promise.withResolvers<void>();
      const send = session.send.getMockImplementation()!;
      session.send.mockImplementation(async (method, input) => {
        if (method === "Page.reload") reloaded.resolve();
        return send(method, input);
      });
      yield* manager.adjust({ ...target, hardReload: true });
      yield* Effect.promise(() => reloaded.promise);
      expect(session.send).toHaveBeenCalledWith("Page.reload", { ignoreCache: true });
      expect(page.setViewportSize).toHaveBeenCalledWith({ width: 390, height: 844 });
      expect(page.emulateMedia).toHaveBeenCalledWith({ colorScheme: "dark" });
      expect(session.send).toHaveBeenCalledWith("Emulation.setDeviceMetricsOverride", {
        width: 312,
        height: 675,
        deviceScaleFactor: 2.5,
        mobile: false,
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("the owner can close a tab while an agent action waits on its dialog", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<Record<string, unknown>>();
      contexts[0]!.sessions[0]!.send.mockImplementationOnce(async () => {
        started.resolve();
        return finish.promise;
      });
      page.on("close", () => finish.resolve({ result: { value: "closed" } }));
      const running = yield* broker
        .invoke({
          scope,
          tabId,
          operation: "evaluate",
          input: { expression: 'confirm("Delete?")' },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => finish.resolve({ result: { value: "cleanup" } })),
      );
      yield* Effect.promise(() => started.promise);
      page.emit("dialog", {
        type: () => "confirm",
        message: () => "Delete?",
        defaultValue: () => "",
        accept: vi.fn(),
        dismiss: vi.fn(),
      });
      const foreign = yield* broker
        .invoke<void>({
          scope: asSession("agent-b"),
          tabId,
          operation: "close",
          input: {},
        })
        .pipe(Effect.flip);
      expect(foreign).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "agentMismatch",
      });
      expect(page.close).not.toHaveBeenCalled();
      yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
      expect(yield* Fiber.join(running)).toBe("closed");
      expect(page.close).toHaveBeenCalled();
      const manager = yield* Manager.PreviewManager;
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(0);
      const afterClose = yield* broker
        .invoke<void>({ scope, tabId, operation: "evaluate", input: { expression: "late()" } })
        .pipe(Effect.flip);
      expect(afterClose._tag).toBe("PreviewAutomationTabNotFoundError");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a popup becomes the agent's own tab and keeps its opener page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const opener = contexts[0]!.page;
      const popup = makeContext();
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      opener.emit("popup", popup.page);
      let event = yield* PubSub.take(events);
      while (event.type !== "opened") event = yield* PubSub.take(events);
      const sessions = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
      const popupTab = sessions.find((session) => session.tabId !== tabId)!;
      const opened = sessions.find((session) => session.tabId === tabId)!;
      expect(popupTab).toMatchObject({ automationOwner: opened.automationOwner, reveal: false });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.tabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId }),
          expect.objectContaining({ tabId: popupTab.tabId, openerTabId: tabId }),
        ]),
      );
      expect(opener.goto).not.toHaveBeenCalled();
      expect(opener.close).not.toHaveBeenCalled();
      yield* Effect.promise(() => popup.page.close());
      event = yield* PubSub.take(events);
      while (event.type !== "closed") event = yield* PubSub.take(events);
      expect((yield* manager.list({ threadId: scope.thread.threadId })).sessions).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a tab opened to a file the browser cannot show reports the file to download", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      const events = yield* manager.subscribeEvents;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, true));
      const page = contexts[0]!.page;
      const pdf = "https://example.com/paper.pdf";
      const request = { url: () => pdf, method: () => "GET", isNavigationRequest: () => true };
      // What Chromium reports when a navigation turns into a download.
      page.emit("requestfailed", {
        ...request,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      });
      const saved = yield* Queue.unbounded<string>();
      const written = Promise.withResolvers<void>();
      page.emit("download", {
        delete: async () => {},
        failure: async () => null,
        saveAs: (path: string) => {
          Queue.offerUnsafe(saved, path);
          return written.promise;
        },
        suggestedFilename: () => "paper.pdf",
        url: () => pdf,
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(yield* Queue.take(saved), "%PDF");
      written.resolve();
      let status = yield* PubSub.take(events);
      while (status.type !== "failed") status = yield* PubSub.take(events);
      expect(status).toMatchObject({ url: pdf, download: { fileName: "paper.pdf" } });
      expect((yield* Queue.clear(viewer.output)).some((item) => item._tag === "download")).toBe(
        false,
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a file a blank tab opened is offered to download if the tab moves on while it saves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const page = contexts[0]!.page;
      const pdf = "https://example.com/paper.pdf";
      const navigation = {
        url: () => pdf,
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      };
      page.emit("request", navigation);
      page.emit("requestfailed", navigation);
      const saved = yield* Queue.unbounded<string>();
      const written = Promise.withResolvers<void>();
      page.emit("download", {
        delete: async () => {},
        failure: async () => null,
        saveAs: (path: string) => {
          Queue.offerUnsafe(saved, path);
          return written.promise;
        },
        suggestedFilename: () => "paper.pdf",
        url: () => pdf,
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(yield* Queue.take(saved), "%PDF");
      page.emit("request", {
        url: () => "https://example.com/next",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
      });
      written.resolve();
      let offered = yield* Queue.take(viewer.output);
      while (offered._tag !== "download") offered = yield* Queue.take(viewer.output);
      expect(offered).toMatchObject({ _tag: "download", fileName: "paper.pdf" });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a download from a superseded navigation leaves the newer navigation loading", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const page = contexts[0]!.page;
      const pdf = "https://example.com/paper.pdf";
      const navigation = {
        url: () => pdf,
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      };
      page.emit("request", navigation);
      page.emit("requestfailed", navigation);
      const saved = yield* Queue.unbounded<string>();
      const written = Promise.withResolvers<void>();
      page.emit("download", {
        delete: async () => {},
        failure: async () => null,
        saveAs: (path: string) => {
          Queue.offerUnsafe(saved, path);
          return written.promise;
        },
        suggestedFilename: () => "paper.pdf",
        url: () => pdf,
      });
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(yield* Queue.take(saved), "%PDF");
      page.emit("request", {
        url: () => "https://example.com/next",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
      });
      written.resolve();
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
      let output = yield* Queue.take(viewer.output);
      while (output._tag !== "download") output = yield* Queue.take(viewer.output);
      expect((yield* status()).downloads).toHaveLength(1);
      expect((yield* status()).loading).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an aborted navigation that no download explains stops loading", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const navigation = {
        url: () => "https://example.com/cancelled",
        method: () => "GET",
        isNavigationRequest: () => true,
        frame: () => page,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
      };
      const status = () =>
        broker.invoke<PreviewAutomationStatus>({ scope, tabId, operation: "status", input: {} });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        page.emit("request", navigation);
        page.emit("requestfailed", navigation);
        expect((yield* status()).loading).toBe(true);
        vi.advanceTimersByTime(5_000);
      } finally {
        vi.useRealTimers();
      }
      expect((yield* status()).loading).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a popup from a person's click is shown to that person, with its opener kept", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const watcher = yield* browser.attachViewer(viewerInput(opened.tabId, false));
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const opener = contexts[0]!.page;
      const popup = makeContext();
      opener.emit("popup", popup.page);
      let shown = yield* Queue.take(viewer.output);
      while (shown._tag !== "popup") shown = yield* Queue.take(viewer.output);
      const sessions = (yield* manager.list({ threadId: scope.thread.threadId })).sessions;
      expect(sessions.map((session) => session.tabId)).toEqual(
        expect.arrayContaining([opened.tabId, shown.tabId]),
      );
      expect((yield* Queue.clear(watcher.output)).some((item) => item._tag === "popup")).toBe(
        false,
      );
      expect(opener.close).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("closing a tab while a viewer is still opening it does not leave its page behind", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      contextFailure = new Error("first launch failed");
      const snapshot = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      yield* browser.attachViewer(viewerInput(snapshot.tabId, false)).pipe(Effect.flip);
      contextFailure = null;
      contextGate = Promise.withResolvers<void>();
      const attaching = yield* browser
        .attachViewer(viewerInput(snapshot.tabId, false))
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => expect.poll(() => contextRequests.length).toBe(2));
      yield* manager.close({ threadId: scope.thread.threadId, tabId: snapshot.tabId });
      yield* Effect.yieldNow;
      contextGate.resolve();
      expect((yield* Fiber.join(attaching))._tag).toBe("ServerBrowserTabNotFoundError");
      expect(contexts).toHaveLength(1);
      expect(contexts[0]!.page.close).toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("copy keys reach the viewer from a frame in its own process", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const copy = () =>
        viewer.input({ type: "key", action: "down", key: "c", code: "KeyC", modifiers: 4 }).pipe(
          Effect.andThen(Queue.clear(viewer.output)),
          Effect.map((items) => items.filter((item) => item._tag === "clipboard")),
        );
      const frame = makeFrame();
      contexts[0]!.page.emit("framenavigated", frame);
      yield* Effect.promise(() => frame.recording.promise);
      const frameSession = contexts[0]!.sessions.at(-1)!;
      focusedFrame = frame;
      keyCopy = "framed";
      expect(yield* copy()).toEqual([{ _tag: "clipboard", text: "framed" }]);
      frame.copy = "left over";
      focusedFrame = null;
      keyCopy = "";
      expect(yield* copy()).toEqual([]);
      expect(frame.copy).toBe("");
      frame.detached = true;
      frame.copy = "gone";
      frameSession.emit("close");
      expect(yield* copy()).toEqual([]);
      expect(frame.copy).toBe("gone");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a page download is saved, offered to the controller, and listed for the agent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      yield* Queue.clear(viewer.output);
      const saved = yield* Queue.unbounded<string>();
      const written = Promise.withResolvers<void>();
      page.emit("download", {
        delete: async () => {},
        failure: async () => null,
        saveAs: (path: string) => {
          Queue.offerUnsafe(saved, path);
          return written.promise;
        },
        suggestedFilename: () => "report.csv",
        url: () => "blob:http://localhost:5173/1",
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Queue.take(saved);
      yield* fs.writeFileString(path, "a,b");
      written.resolve();
      let offered = yield* Queue.take(viewer.output);
      while (offered._tag !== "download") offered = yield* Queue.take(viewer.output);
      expect(offered).toMatchObject({ _tag: "download", fileName: "report.csv", sizeBytes: 3 });
      const file = yield* browser.openDownload({
        threadId: scope.thread.threadId,
        tabId,
        downloadId: offered.id,
      });
      expect(Option.isSome(file) && file.value.fileName).toBe("report.csv");
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      expect(status.downloads).toEqual([
        expect.objectContaining({ fileName: "report.csv", sizeBytes: 3 }),
      ]);
      expect(
        Option.isNone(
          yield* browser.openDownload({
            threadId: scope.thread.threadId,
            tabId,
            downloadId: "guess",
          }),
        ),
      ).toBe(true);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a file picker replaces a stalled viewer backlog instead of being dropped", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const accept = Promise.withResolvers<string>();
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({ getAttribute: () => accept.promise, evaluate: async () => true }),
        setFiles: async () => {},
      });
      yield* Queue.clear(viewer.output);
      stallViewer(viewer, { _tag: "viewport", width: 1, height: 1 });
      accept.resolve(".csv");
      yield* Effect.promise(() =>
        expect.poll(() => Queue.sizeUnsafe(viewer.output)).toBeLessThan(64),
      );
      const delivered = yield* Queue.clear(viewer.output);
      // A refreshed still may follow the compacted control messages.
      for (const item of delivered) if (item._tag === "frame") yield* item.ack;
      expect(delivered.filter((item) => item._tag !== "frame")).toEqual([
        expect.objectContaining({ _tag: "fileChooser", accept: ".csv" }),
        { _tag: "viewport", width: 1, height: 1 },
      ]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("control updates replace a stalled viewer backlog in the order they happen", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* Queue.clear(viewer.output);
      const acked = Promise.withResolvers<void>();
      yield* Effect.addFinalizer(() => Effect.sync(() => acked.resolve()));
      stallViewer(viewer, {
        _tag: "frame",
        data: Buffer.alloc(0),
        ack: Effect.promise(() => acked.promise),
      });
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "releaseControl" });
      const controls = (yield* Queue.clear(viewer.output)).flatMap((item) =>
        item._tag === "control" ? [item.controller] : [],
      );
      expect(controls[0]).toBe("you");
      expect(controls.at(-1)).not.toBe("you");
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an agent's tabs stop at the limit until an unwatched idle tab closes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const clock = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      const { broker, tabId } = yield* ready;
      const open = broker.invoke<PreviewAutomationStatus>({
        scope,
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      for (let count = 1; count < 8; count += 1) yield* open;
      expect(yield* Effect.flip(open)).toMatchObject({
        _tag: "PreviewAutomationControlInterruptedError",
        reason: "tabLimit",
      });
      yield* broker.invoke({
        scope: asSession("agent-b"),
        operation: "open",
        input: { reuseExistingTab: false, show: false },
      });
      clock.mockReturnValue(1_700_001_860_000);
      const browser = yield* ServerBrowser.ServerBrowser;
      yield* browser.attachViewer(viewerInput(tabId, false));
      const reopened = yield* open;
      const manager = yield* Manager.PreviewManager;
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId).toSorted()).toEqual(
        [tabId, reopened.tabId].toSorted(),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an agent answers the page's file picker or sets files on a file input", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const upload = (input: Record<string, unknown>) =>
        broker.invoke<void>({ scope, tabId, operation: "upload", input });
      expect(yield* Effect.flip(upload({ paths: ["/tmp/a.csv"] }))).toMatchObject({
        _tag: "PreviewAutomationExecutionError",
      });
      const documentChecked = Promise.withResolvers<void>();
      const setFiles = vi.fn(async (_files: unknown) => {});
      page.emit("filechooser", {
        isMultiple: () => false,
        element: () => ({
          getAttribute: async () => ".csv",
          evaluate: async () => {
            documentChecked.resolve();
            return true;
          },
        }),
        setFiles,
      });
      const status = broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      yield* Effect.promise(() => documentChecked.promise);
      const opened = yield* status;
      expect(opened.fileChooser).toEqual({ multiple: false, accept: ".csv" });
      yield* Effect.flip(upload({ paths: ["/tmp/a.csv", "/tmp/b.csv"] }));
      yield* upload({ paths: ["/tmp/a.csv"] });
      expect(setFiles).toHaveBeenCalledExactlyOnceWith(["/tmp/a.csv"], expect.anything());
      expect((yield* status).fileChooser).toBeNull();

      const setInputFiles = vi.fn(async () => {});
      page.locator.mockReturnValue({ setInputFiles } as never);
      yield* upload({ paths: ["/tmp/b.csv"], locator: "input[type=file]" });
      expect(page.locator).toHaveBeenLastCalledWith("input[type=file]");
      expect(setInputFiles).toHaveBeenCalledWith(["/tmp/b.csv"], expect.anything());
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("viewers see the agent's pointer move to its target and click there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId } = yield* ready;
      const page = contexts[0]!.page;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, false));
      const click = vi.fn(async () => {});
      page.locator.mockReturnValue({
        scrollIntoViewIfNeeded: async () => {},
        boundingBox: async () => ({ x: 100, y: 40, width: 80, height: 20 }),
        click,
      } as never);
      yield* broker.invoke({ scope, tabId, operation: "click", input: { locator: "#go" } });
      const pointers = (yield* Queue.clear(viewer.output)).filter(
        (item) => item._tag === "pointer",
      );
      expect(pointers).toEqual([
        expect.objectContaining({ phase: "move", x: 140, y: 50 }),
        expect.objectContaining({ phase: "click", x: 140, y: 50 }),
      ]);
      expect(click).toHaveBeenCalledOnce();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live.each([false, true])(
  "reports stream subscriptions independently of capture and desktop attachment (%s)",
  (desktopAttached) =>
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* Broker.PreviewAutomationBroker;
        const browser = yield* ServerBrowser.ServerBrowser;
        yield* Effect.yieldNow;
        desktopRendersNext = desktopAttached;
        const opened = yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "open",
          input: { url: "https://example.test/visibility", open: true, show: true },
        });
        const tabId = PreviewTabId.make(opened.tabId!);
        const status = broker.invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "status",
          input: {},
        });
        const unsubscribed = {
          available: true,
          visible: false,
          visibility: { streamSubscriberCount: 0, desktopAttached },
        };
        expect(opened).toMatchObject(unsubscribed);
        const snapshot = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        expect(snapshot.screenshot).toMatchObject({
          mimeType: "image/png",
          data: expect.any(String),
        });
        expect(yield* status).toMatchObject(unsubscribed);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* browser.attachViewer(viewerInput(tabId, false));
            const subscribed = yield* status;
            expect(subscribed).toMatchObject({
              available: true,
              visible: true,
              visibility: { streamSubscriberCount: 1, desktopAttached },
            });
            expect(subscribed.tabs).toEqual([
              expect.objectContaining({
                tabId,
                visible: true,
                visibility: { streamSubscriberCount: 1, desktopAttached },
              }),
            ]);
          }),
        );
        const disconnected = yield* status;
        expect(disconnected).toMatchObject(unsubscribed);
        expect(disconnected.tabs).toEqual([
          expect.objectContaining({
            tabId,
            visible: false,
            visibility: { streamSubscriberCount: 0, desktopAttached },
          }),
        ]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("drives the desktop's own page for a tab the desktop renders", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const broker = yield* Broker.PreviewAutomationBroker;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      desktopRendersNext = true;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, true));
      expect(desktopConnections.map((connection) => connection.endpoint)).toEqual([
        `ws://desktop/${opened.tabId}`,
      ]);
      expect(contexts).toEqual([]);
      const page = desktopConnections[0]!.context.page;
      yield* viewer.input({ type: "takeControl" });
      yield* viewer.input({ type: "resize", width: 390, height: 844 });
      expect(page.setViewportSize).not.toHaveBeenCalled();
      yield* viewer.input({ type: "releaseControl" });
      const evaluated = yield* broker.invoke({
        scope: asSession("agent-desktop"),
        operation: "status",
        input: {},
        tabId: PreviewTabId.make(opened.tabId),
      });
      expect(evaluated).toMatchObject({ tabId: opened.tabId });
      yield* manager.close({ threadId: scope.thread.threadId, tabId: opened.tabId });
      yield* Effect.promise(() => expect.poll(() => releasedDesktopTabs.length).toBeGreaterThan(0));
      expect(releasedDesktopTabs).toEqual([opened.tabId]);
      expect(page.close).not.toHaveBeenCalled();
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a desktop page the desktop takes back reconnects instead of closing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const manager = yield* Manager.PreviewManager;
      yield* Effect.yieldNow;
      desktopRendersNext = true;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      const viewer = yield* browser.attachViewer(viewerInput(opened.tabId, false));
      // The server's listener subscribes in its own fiber; detach once it is there.
      yield* Effect.promise(() =>
        expect.poll(() => desktopDetaches.listenerCount("detach")).toBeGreaterThan(0),
      );
      desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId: opened.tabId });
      let end = yield* Queue.take(viewer.output);
      while (end._tag !== "reconnect" && end._tag !== "gone")
        end = yield* Queue.take(viewer.output);
      expect(end._tag).toBe("reconnect");
      expect(releasedDesktopTabs).toEqual([opened.tabId]);
      const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
      expect(sessions.map((session) => session.tabId)).toContain(opened.tabId);
      yield* browser.attachViewer(viewerInput(opened.tabId, false));
      expect(desktopConnections).toHaveLength(2);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("finds in the streamed page and applies pinch zoom without scrolling", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, tabId } = yield* ready;
      const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
      yield* viewer.input({ type: "takeControl" });
      const session = contexts[0]!.sessions.at(-1)!;
      session.send.mockClear();
      yield* viewer.input({ type: "key", action: "down", key: "f", code: "KeyF", modifiers: 4 });
      expect(session.send).toHaveBeenCalledWith("Runtime.evaluate", {
        expression: expect.stringContaining("Find in page"),
      });
      expect(session.send).not.toHaveBeenCalledWith("Input.dispatchKeyEvent", expect.anything());
      session.send.mockClear();
      yield* viewer.input({ type: "wheel", x: 100, y: 100, deltaX: 0, deltaY: -100, modifiers: 2 });
      expect(session.send).not.toHaveBeenCalledWith("Input.dispatchMouseEvent", expect.anything());
      expect(contexts[0]!.sessions[0]!.send).toHaveBeenCalledWith(
        "Emulation.setDeviceMetricsOverride",
        expect.objectContaining({
          deviceScaleFactor: expect.any(Number),
        }),
      );
      const listed = yield* (yield* Manager.PreviewManager).list({ threadId: testThread.threadId });
      expect(
        listed.sessions.find((snapshot) => snapshot.tabId === tabId)?.zoomFactor,
      ).toBeGreaterThan(1);
      yield* viewer.input({ type: "wheel", x: 100, y: 100, deltaX: 0, deltaY: 100, modifiers: 0 });
      expect(session.send).toHaveBeenCalledWith(
        "Input.dispatchMouseEvent",
        expect.objectContaining({ type: "mouseWheel", deltaY: 100 }),
      );
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an agent tab keeps throwaway storage when no client reported profiles", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* ready;
      expect(contextRequests).toEqual([{ profileId: "default", isolated: true }]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("a desktop page that comes back reconnects without waiting for a viewer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      yield* ServerBrowser.ServerBrowser;
      yield* Effect.yieldNow;
      desktopRendersNext = true;
      const opened = yield* manager.open({ threadId: scope.thread.threadId, runtime: "server" });
      yield* Effect.promise(() => expect.poll(() => desktopConnections.length).toBeGreaterThan(0));
      yield* Effect.promise(() =>
        expect.poll(() => desktopDetaches.listenerCount("detach")).toBeGreaterThan(0),
      );
      desktopDetaches.emit("detach", { threadId: scope.thread.threadId, tabId: opened.tabId });
      yield* Effect.promise(() => expect.poll(() => releasedDesktopTabs.length).toBeGreaterThan(0));
      desktopDetaches.emit("attach", { threadId: scope.thread.threadId, tabId: opened.tabId });
      yield* Effect.promise(() => expect.poll(() => desktopConnections.length).toBe(2));
      expect(desktopConnections).toHaveLength(2);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live.each([false, true])(
  "script access uses the existing page and ends on human takeover (desktop=%s)",
  (desktop) =>
    Effect.scoped(
      Effect.gen(function* () {
        desktopRendersNext = desktop;
        const { browser, broker, tabId } = yield* ready;
        yield* broker.invoke({
          scope,
          tabId,
          operation: "navigate",
          input: { url: "https://example.com/login" },
        });
        const page = desktop ? desktopConnections[0]!.context.page : contexts[0]!.page;
        const fill = vi.fn(async (_value: string) => {});
        page.locator.mockReturnValue({ fill } as never);
        const input = {
          threadId: testThread.threadId,
          tabId,
          site: "example.com",
          agentSessionId: `${scope.environmentId}\u0000${testThread.providerSessionId}\u0000${testThread.threadId}`,
        };
        expect(
          (yield* browser
            .scriptBridge({ ...input, threadId: ThreadId.make("wrong-thread") })
            .pipe(Effect.flip)).code,
        ).toBe("browser_unavailable");
        expect(
          (yield* browser.scriptBridge({ ...input, site: "other.example" }).pipe(Effect.flip)).code,
        ).toBe("browser_unavailable");
        expect(
          (yield* browser
            .scriptBridge({ ...input, agentSessionId: "other-agent" })
            .pipe(Effect.flip)).code,
        ).toBe("browser_unavailable");
        let endpoint = "";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const bridge = yield* browser.scriptBridge(input);
            endpoint = bridge.endpoint;
            const response = yield* Effect.promise(() =>
              fetch(endpoint, {
                method: "POST",
                body: JSON.stringify({
                  operation: "fill",
                  selector: "#password",
                  value: "fake-password",
                }),
              }),
            );
            expect(response.status).toBe(200);
            expect(fill).toHaveBeenCalledExactlyOnceWith("fake-password", { timeout: 10_000 });
            expect(contexts).toHaveLength(desktop ? 0 : 1);
            expect(desktopConnections).toHaveLength(desktop ? 1 : 0);
            page.emit("console", { type: () => "log", text: () => "fake-password" });
            const snapshotError = yield* broker
              .invoke<PreviewAutomationSnapshot>({ scope, tabId, operation: "snapshot", input: {} })
              .pipe(Effect.flip);
            expect(JSON.stringify(snapshotError)).toContain("approved script");
            const reopenError = yield* broker
              .invoke<PreviewAutomationStatus>({
                scope,
                tabId,
                operation: "open",
                input: { url: "https://example.com/other" },
              })
              .pipe(Effect.flip);
            expect(JSON.stringify(reopenError)).toContain("approved script");
            const viewer = yield* browser.attachViewer(viewerInput(tabId, true));
            yield* viewer.input({ type: "takeControl" });
            const interrupted = yield* Effect.promise(() =>
              fetch(endpoint, {
                method: "POST",
                body: JSON.stringify({
                  operation: "fill",
                  selector: "#password",
                  value: "another-fake-password",
                }),
              }),
            );
            expect(interrupted.status).toBe(400);
            expect(fill).toHaveBeenCalledTimes(1);
            yield* viewer.input({ type: "releaseControl" });
          }),
        );
        yield* Effect.promise(async () => {
          await expect(fetch(endpoint, { method: "POST" })).rejects.toThrow();
        });
        const snapshot = yield* broker.invoke<PreviewAutomationSnapshot>({
          scope,
          tabId,
          operation: "snapshot",
          input: {},
        });
        expect(JSON.stringify(snapshot.consoleEntries)).not.toContain("fake-password");
      }),
    ).pipe(Effect.provide(layer)),
);

it.live("a missing desktop attachment cannot silently create a separate headless session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const broker = yield* Broker.PreviewAutomationBroker;
      yield* Effect.yieldNow;
      desktopUnavailable = true;
      const result = yield* broker
        .invoke({ scope: asSession("agent-missing-desktop"), operation: "open", input: {} })
        .pipe(Effect.asVoid, Effect.flip);
      expect(result.message).toContain("desktop browser tab is not attached");
      expect(contexts).toEqual([]);
      expect(desktopConnections).toEqual([]);
    }),
  ).pipe(Effect.provide(layer)),
);

it.live(
  "reconciles a desktop page that loaded before the server attached without navigating it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        desktopRendersNext = true;
        desktopInitialUrl = "https://example.com/photos";
        yield* ServerBrowser.ServerBrowser;
        yield* Effect.yieldNow;
        const broker = yield* Broker.PreviewAutomationBroker;
        const manager = yield* Manager.PreviewManager;
        yield* broker.invoke({
          scope: asSession("agent-preloaded-desktop"),
          operation: "open",
          input: { url: "https://example.com/login" },
        });
        const { sessions } = yield* manager.list({ threadId: scope.thread.threadId });
        expect(sessions[0]?.navStatus).toEqual({
          _tag: "Success",
          url: "https://example.com/photos",
          title: "test page",
        });
        expect(desktopConnections[0]?.context.page.goto).toHaveBeenCalledExactlyOnceWith(
          "https://example.com/photos",
        );
      }),
    ).pipe(Effect.provide(layer)),
);
