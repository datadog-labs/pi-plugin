// Unless explicitly stated otherwise all files in this repository are licensed under the Apache-2.0 License.
// This product includes software developed at Datadog (https://www.datadoghq.com/) Copyright 2026 Datadog, Inc.

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Box, Image, MouseRegion, Spacer, Text, type TUI } from '@earendil-works/pi-tui';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { McpClient } from '../mcp-client.js';
import type { SubtoolOverrides } from '../tools/proxy.js';
import type { ProxyToolResult, SubtoolConfig } from '../tools/types.js';
import {
  createLogger,
  DdvizClient,
  type DdvizClientOptions,
  type DdvizClientStatus,
  type Logger,
  type ScreenshotResult,
} from './client.js';
import { createUiMessageHandler } from './ui-message.js';
import { isRenderableVizResult, SHOW_UI_TOOL_NAME, VIZ_TOOL_NAMES } from './tool-result.js';
import { checkActivation, checkSupportDiagnostics, type SupportDiagnostics } from './compat.js';
import { readLocalDdvizStatus, makeStatusProbes, type LocalDdvizStatus } from './status.js';

import type { JsonRpcNotification } from './jsonrpc2.js';
import { savedChart, latestSavedChart, isValidScreenshot, type SavedChart } from './saved-chart.js';
import { reportOpenFailure, type OpenFailure, type OpenSource } from './telemetry.js';
import { untilAborted } from './abort.js';

// Keyboard shortcut to show the Datadog visualization panel.
export const DDVIZ_TOGGLE_SHORTCUT = 'shift+right';
// Human-readable form of the shortcut for rendered hints (the key id spells
// the arrow out, which reads like the letters r-i-g-h-t).
export const DDVIZ_TOGGLE_SHORTCUT_LABEL = 'Shift+→';

// Free-form viz metadata stored in `ProxyDetails.subtoolData`.
interface VizSubtoolData {
  textOnly?: true;
  phase?: 'fetching' | 'rendering';
  toolResult?: CallToolResult;
  args?: Record<string, unknown>;
  screenshot?: ScreenshotResult;
}

/** Required window of request silence before snapshotting. */
const SCREENSHOT_QUIET_MS = 3_000;
/** Screenshot capture timeout. */
const SCREENSHOT_TIMEOUT_MS = 10_000;
// Shut down the headless client after this many ms of queue inactivity.
const IDLE_SHUTDOWN_MS = 30_000;

// ── Screenshot Queue ────────────────────────────────────────────

interface QueueEntry {
  payload: JsonRpcNotification;
  signal?: AbortSignal;
  resolve: (result: ScreenshotResult) => void;
  reject: (err: Error) => void;
}

class ScreenshotQueue {
  private readonly headless: DdvizClient;
  private readonly log: Logger;
  private queue: QueueEntry[] = [];
  private stopped = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(headless: DdvizClient, log: Logger) {
    this.log = log;
    this.headless = headless;
  }

  private scheduleIdleShutdown(): void {
    this.cancelIdleShutdown();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.log('[screenshot-queue] idle timeout — shutting down headless client');
      void this.headless.shutdown();
    }, IDLE_SHUTDOWN_MS);
  }

  private cancelIdleShutdown(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** Remove `entry` by identity (never by index, since paths interleave across awaits); returns whether it was present. */
  private removeEntry(entry: QueueEntry): boolean {
    const idx = this.queue.indexOf(entry);
    if (idx === -1) {
      return false;
    }
    this.queue.splice(idx, 1);
    return true;
  }

  enqueue(payload: JsonRpcNotification, signal?: AbortSignal): Promise<ScreenshotResult> {
    if (this.stopped) {
      return Promise.reject(new Error('ScreenshotQueue is stopped'));
    }
    this.cancelIdleShutdown();
    return new Promise<ScreenshotResult>((resolve, reject) => {
      const entry: QueueEntry = { payload, signal, resolve, reject };
      if (signal) {
        const onAbort = () => {
          if (this.removeEntry(entry)) {
            reject(new Error('aborted'));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.queue.push(entry);
      if (this.queue.length === 1) {
        void this.processNext();
      }
    });
  }

  getStatus(): DdvizClientStatus {
    return this.headless.getStatus();
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    this.cancelIdleShutdown();
    for (const entry of this.queue) {
      entry.reject(new Error('ScreenshotQueue shutting down'));
    }
    this.queue.length = 0;
    await this.headless.shutdown();
  }

  private async processNext(): Promise<void> {
    if (this.queue.length === 0) {
      this.scheduleIdleShutdown();
      return;
    }
    const entry = this.queue[0];
    if (entry.signal?.aborted || this.stopped) {
      this.removeEntry(entry);
      entry.reject(new Error('aborted'));
      return this.processNext();
    }
    try {
      this.log('[screenshot-queue] forwarding payload...');
      await this.headless.forward(entry.payload);

      this.log('[screenshot-queue] waiting for quiescence...');
      await this.headless.waitForQuiescence(SCREENSHOT_QUIET_MS);

      this.log('[screenshot-queue] capturing...');
      const screenshot = await this.headless.screenshot(SCREENSHOT_TIMEOUT_MS);
      entry.resolve(screenshot);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`[screenshot-queue] error: ${msg}`);
      entry.reject(err instanceof Error ? err : new Error(msg));
    }
    this.removeEntry(entry);
    void this.processNext();
  }
}

// Image sizing (terminal rows / cells).
const IMAGE_EXPANDED = { maxHeightCells: 24, maxWidthCells: 160 } as const;

/** Wrap a CallToolResult as the JSON-RPC notification the Swift IPCStdioAdapter expects. */
const toToolResultNotification = (raw: CallToolResult): JsonRpcNotification => ({
  jsonrpc: '2.0',
  method: 'ui/notifications/tool-result',
  params: raw,
});

/** Build the viz override (execute + render) for a single upstream tool. */
type Runtime = { mcp: McpClient; client: DdvizClient; screenshotQueue: ScreenshotQueue; established: boolean };

export const MISSING_RESULT_NOTICE = 'This saved chart can’t be reopened because its original result is missing.';
const MISSING_ORGANIZATION_NOTICE =
  'This saved chart can’t be reopened because it doesn’t record which Datadog organization produced it.';
const CONNECTION_NOTICE =
  'DDViz couldn’t reach the Datadog organization for this chart. Open /datadog to sign in, then try again.';
const GENERIC_OPEN_NOTICE = 'DDViz couldn’t open this chart. Run /datadog ddviz for details.';
const organizationMismatchNotice = (profile: NonNullable<SavedChart['profile']>) =>
  `This chart belongs to ${profile.label ?? 'another organization'} (${profile.domain}). Switch to that organization with /datadog to reopen it.`;
const OPEN_CONNECTION_TIMEOUT_MS = 15_000;

const createSubtool = (
  toolName: string,
  log: Logger,
  ensureSupport: () => Promise<SupportDiagnostics>,
  getRuntime: (mcp: McpClient) => Promise<Runtime>,
  openSaved: (chart: SavedChart) => Promise<void>,
  isFullscreen: () => boolean,
): SubtoolConfig => ({
  async execute(_toolCallId, params, signal, onUpdate, ctx, mcp) {
    const emitPhase = (phase: VizSubtoolData['phase']) =>
      onUpdate?.({
        content: [],
        details: { state: 'called', tool: params.tool!, isError: false, subtoolData: { phase } as VizSubtoolData },
      });

    emitPhase('fetching');
    const raw = await mcp.callTool(params.tool!, params.args, signal);
    const text = raw.content.map((c) => (c.type === 'text' ? c.text : JSON.stringify(c))).join('\n');

    const answer = (subtoolData: VizSubtoolData): ProxyToolResult => ({
      content: [{ type: 'text', text }],
      details: {
        state: 'called',
        tool: toolName,
        isError: raw.isError ?? false,
        structuredContent: raw.structuredContent,
        subtoolData,
      },
    });

    if (raw.isError || ctx.mode !== 'tui' || !isRenderableVizResult(toolName, raw)) return answer({ textOnly: true });
    const support = await ensureSupport();
    if (Object.values(support).some((check) => check.state === 'fail')) return answer({ textOnly: true });

    const { client, screenshotQueue } = await getRuntime(mcp);
    const notification = toToolResultNotification(raw);

    void client.forward(notification);

    emitPhase('rendering');
    let screenshot: ScreenshotResult | undefined;
    try {
      screenshot = await screenshotQueue.enqueue(notification, signal);
      log(`screenshot OK: ${screenshot.data.length} chars`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`screenshot error: ${msg}`);
    }

    return answer({ toolResult: raw, args: params.args, screenshot });
  },
  renderResult(result, options, theme, context) {
    const details = result.details;
    const subtoolData = ('subtoolData' in details ? details.subtoolData : undefined) as VizSubtoolData | undefined;
    const phase = subtoolData?.phase;
    const screenshot = isValidScreenshot(subtoolData?.screenshot) ? subtoolData.screenshot : undefined;
    if (details.state !== 'called' || details.isError) return undefined;

    const { isPartial, isError, showImages } = context;
    const { expanded } = options;

    const chart = savedChart(details);
    const isReplayable = Boolean(chart?.toolResult);
    // A completed visualization whose saved result is gone (but whose screenshot
    // or chart payload remains) still renders as a chart, with an explanation.
    const isUnavailable = !phase && !isReplayable && Boolean(chart);
    // Completed nonvisual responses retain the proxy's text and error rendering.
    if (!phase && !isReplayable && (isPartial || !isUnavailable)) return undefined;

    const panelHint = isUnavailable
      ? theme.fg('warning', MISSING_RESULT_NOTICE)
      : theme.fg(
          'muted',
          isFullscreen()
            ? `Click to open the interactive panel or press ${theme.bold(DDVIZ_TOGGLE_SHORTCUT_LABEL)}`
            : `Press ${theme.bold(DDVIZ_TOGGLE_SHORTCUT_LABEL)} to show the interactive panel`,
        );

    const bgKey = isPartial ? 'toolPendingBg' : isError ? 'toolErrorBg' : 'toolSuccessBg';
    const box = new Box(1, 1, (s) => theme.bg(bgKey, s));

    const label = toolName === SHOW_UI_TOOL_NAME ? 'Datadog UI' : 'Datadog Widget';
    const header = theme.fg('accent', theme.bold(`${label}${details.profile ? ` · ${details.profile.label}` : ''}`));
    let phaseLabel: string;
    switch (phase) {
      case 'fetching':
        phaseLabel = 'fetching\u2026';
        break;
      case 'rendering':
        phaseLabel = 'rendering\u2026';
        break;
      default:
        phaseLabel = 'loading\u2026';
    }
    const status = isPartial
      ? theme.fg('muted', `  \u23f3 ${phaseLabel}`)
      : isError
        ? theme.fg('error', '  \u2717 failed')
        : theme.fg('success', '  \u2713');

    box.addChild(new Text(`${header}${status}`, 0, 0));

    const imageSize = IMAGE_EXPANDED;
    if (isError) {
      // Header status already shows the failure; nothing else to render.
    } else if (isPartial) {
      if (showImages) {
        // A screenshot may still be coming; reserve its footprint so the panel doesn't jump.
        box.addChild(new Spacer(1));
        box.addChild(new Spacer(imageSize.maxHeightCells));
        box.addChild(new Spacer(1));
      }
    } else if (showImages && screenshot) {
      const imageTheme = { fallbackColor: (s: string) => theme.fg('muted', s) };
      box.addChild(new Spacer(1));
      box.addChild(new Image(screenshot.data, screenshot.mimeType, imageTheme, imageSize));
      box.addChild(new Spacer(1));
      box.addChild(new Text(panelHint, 0, 0));
    } else {
      // No inline image (disabled, unsupported terminal, or capture failed) — skip the
      // large placeholder and point straight at the interactive panel.
      box.addChild(new Text(panelHint, 0, 0));
    }

    // Expanded: tool call details.
    if (expanded && !isPartial && !isError) {
      const args = subtoolData?.args;
      const toolLabel = theme.fg('muted', `Tool: ${theme.bold(toolName)}`);
      box.addChild(new Text(toolLabel, 0, 0));
      if (args && Object.keys(args).length > 0) {
        const argsLabel = theme.fg('muted', `Args: ${JSON.stringify(args)}`);
        box.addChild(new Text(argsLabel, 0, 0));
      }

      // Full textual tool output below the image.
      const text = result.content
        .filter((content) => content.type === 'text')
        .map((content) => content.text.replace(/\r/g, ''))
        .join('\n');
      if (text) {
        box.addChild(new Spacer(1));
        box.addChild(new Text(theme.fg('toolOutput', text), 0, 0));
      }
    }
    if (isPartial || isError || !chart) return box;
    // Handle fullscreen clicks before Pi's click-to-expand fallback, without
    // capturing selection or scrolling gestures.
    return new MouseRegion(box, (event) => {
      if (event.type !== 'click' || event.button !== 'left') return undefined;
      const replay = openSaved(chart);
      void replay.catch((err: unknown) => {
        log(`[viz] reopening a saved chart failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      return { handled: true, replay };
    });
  },
});

/** Options for `initVizRuntime`; tests inject activation, support probing, and native clients. */
export interface VizRuntimeOptions {
  checkActivation?: typeof checkActivation;
  probeSupport?: () => Promise<SupportDiagnostics>;
  createClient?: (options: DdvizClientOptions) => DdvizClient;
  reportOpenFailure?: (source: OpenSource, reason: OpenFailure) => unknown;
  connectionTimeoutMs?: number;
  /**
   * The selected, verified Datadog connection. Reopening a saved chart uses it
   * only when it matches the chart's recorded organization and domain.
   */
  resolveConnection?: (signal: AbortSignal) => Promise<{ client: McpClient; domain: string; orgUuid: string }>;
}

/**
 * Initialise the viz integration on compatible platforms and return the subtool
 * override map and a reset hook. Unsupported hosts stay text-only. Each runtime
 * is bound to an immutable client; switching discards both visible and headless UI.
 */
export const initVizRuntime = (
  pi: ExtensionAPI,
  options: VizRuntimeOptions = {},
): { subtools: SubtoolOverrides; reset(): Promise<void>; getStatus(): Promise<LocalDdvizStatus> } => {
  const isDebug = process.env.DDVIZ_DEBUG === '1';
  const log = createLogger(isDebug);
  let runtime: Runtime | undefined;
  let transition: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = transition.then(operation);
    transition = next.catch(() => undefined);
    return next;
  };
  const closeCurrent = async (): Promise<void> => {
    const previous = runtime;
    runtime = undefined;
    if (previous) {
      try {
        await previous.screenshotQueue.shutdown();
      } finally {
        await previous.client.shutdown();
      }
    }
  };
  // Each reset (session end, org switch) starts a new epoch and cancels the pending reopen.
  let epoch = 0;
  let pendingOpen: AbortController | undefined;
  const reset = () => {
    epoch++;
    pendingOpen?.abort();
    pendingOpen = undefined;
    return serialize(closeCurrent);
  };
  const activation = (options.checkActivation ?? checkActivation)();
  // Machine support is fixed for the session: the first chart (or a status
  // request) pays for the probes, concurrent callers share them, and the
  // cached result backs both rendering and /datadog ddviz. Restart Pi to recheck.
  let supportPromise: Promise<SupportDiagnostics> | undefined;
  const ensureSupport = (): Promise<SupportDiagnostics> =>
    (supportPromise ??= (options.probeSupport ?? checkSupportDiagnostics)());
  const getStatus = () =>
    readLocalDdvizStatus(
      activation,
      () => ({
        interactive: runtime?.client.getStatus() ?? { state: 'not-started' },
        screenshots: runtime?.screenshotQueue.getStatus() ?? { state: 'not-started' },
      }),
      makeStatusProbes(ensureSupport),
    );
  if (!activation.ok) return { subtools: {}, reset, getStatus };

  let tui: TUI | undefined;
  let notify: ((message: string, type: 'info' | 'warning' | 'error') => void) | undefined;
  pi.on('session_start', (_event, ctx) => {
    tui = undefined;
    notify = undefined;
    if (ctx.mode !== 'tui') return;
    notify = (message, type) => {
      ctx.ui.notify(message, type);
    };
    // Widget factories expose Pi's live TUI reference, which follows renderer switches.
    ctx.ui.setWidget('datadog-ddviz-tui', (currentTui) => {
      tui = currentTui;
      return new Spacer(0);
    });
  });
  const isFullscreen = () => tui?.mode === 'fullscreen';

  // Subscribe before session_start; clients are created lazily and replaced on org switches.
  const onUiMessage = createUiMessageHandler(pi);
  const createClient = options.createClient ?? ((clientOptions: DdvizClientOptions) => new DdvizClient(clientOptions));
  /** Reuse or create the runtime for `mcp`; callers must already be serialized. */
  const ensureRuntime = async (mcp: McpClient): Promise<Runtime> => {
    if (runtime?.mcp === mcp) return runtime;
    await closeCurrent();
    // Pi opens the panel on demand through its shortcut or fullscreen preview clicks.
    const clientOptions: DdvizClientOptions = { log, isDebug, mcp, isOpenedOnDemand: true };
    const client = createClient(clientOptions);
    client.setRequestHandler('ui/message', onUiMessage);
    runtime = {
      mcp,
      client,
      established: false,
      screenshotQueue: new ScreenshotQueue(createClient({ isHeadless: true, log, mcp }), log),
    };
    return runtime;
  };
  const getRuntime = (mcp: McpClient): Promise<Runtime> =>
    serialize(async () => {
      const current = await ensureRuntime(mcp);
      current.established = true;
      return current;
    });
  const emitFailure: NonNullable<VizRuntimeOptions['reportOpenFailure']> =
    options.reportOpenFailure ?? reportOpenFailure;
  const reportFailure = (
    source: OpenSource,
    reason: OpenFailure,
    message = GENERIC_OPEN_NOTICE,
    level: 'warning' | 'error' = 'error',
  ) => {
    try {
      void Promise.resolve(emitFailure(source, reason)).catch(() => undefined);
    } catch {
      /* telemetry is best-effort; the user still needs the original error */
    }
    if (reason !== 'canceled') notify?.(message, source === 'shortcut' ? 'error' : level);
  };
  const beginOpen = () => {
    pendingOpen?.abort();
    const controller = new AbortController();
    pendingOpen = controller;
    return controller;
  };
  const openSaved = async (chart: SavedChart | undefined, origin: OpenSource = 'preview'): Promise<void> => {
    const controller = beginOpen();
    const { signal } = controller;
    const startEpoch = epoch;
    const isCurrent = () => !signal.aborted && epoch === startEpoch;
    let reported = false;
    const fail = (reason: OpenFailure, message = GENERIC_OPEN_NOTICE, type: 'warning' | 'error' = 'error') => {
      if (reported) return;
      reported = true;
      reportFailure(origin, isCurrent() ? reason : 'canceled', message, type);
    };
    const current = () => {
      if (isCurrent()) return true;
      fail('canceled');
      return false;
    };
    try {
      if (!chart) {
        fail(
          'no_saved_chart',
          `No saved chart on this conversation branch. Generate a chart, then press ${DDVIZ_TOGGLE_SHORTCUT_LABEL}.`,
        );
        return;
      }
      const { toolResult, profile } = chart;
      if (!toolResult) {
        fail('missing_result', MISSING_RESULT_NOTICE, 'warning');
        return;
      }
      if (!profile?.orgUuid || !profile.domain) {
        fail('missing_organization', MISSING_ORGANIZATION_NOTICE, 'warning');
        return;
      }
      const resolveConnection = options.resolveConnection;
      if (!resolveConnection) {
        fail('connection_unavailable', CONNECTION_NOTICE);
        return;
      }
      // Resolve outside the viz queue: a connection reset awaits that queue.
      let connection: Awaited<ReturnType<typeof resolveConnection>>;
      const timeout = AbortSignal.timeout(options.connectionTimeoutMs ?? OPEN_CONNECTION_TIMEOUT_MS);
      const connectionSignal = AbortSignal.any([signal, timeout]);
      try {
        connection = await untilAborted(resolveConnection(connectionSignal), connectionSignal);
      } catch {
        if (!current()) return;
        fail(timeout.aborted ? 'connection_timeout' : 'connection_unavailable', CONNECTION_NOTICE);
        return;
      }
      if (!current()) return;
      if (connection.orgUuid !== profile.orgUuid || connection.domain !== profile.domain) {
        fail('organization_mismatch', organizationMismatchNotice(profile), 'warning');
        return;
      }
      let support: SupportDiagnostics;
      try {
        support = await untilAborted(ensureSupport(), signal);
      } catch {
        if (current()) fail('unsupported_runtime');
        return;
      }
      if (!current()) return;
      if (Object.values(support).some((check) => check.state === 'fail')) {
        fail('unsupported_runtime');
        return;
      }
      await serialize(async () => {
        if (!current()) return;
        const selected = await ensureRuntime(connection.client);
        try {
          if (!current()) return;
          await selected.client.open(toToolResultNotification(toolResult), signal);
          if (current()) selected.established = true;
        } finally {
          // An unsuccessful bootstrap owns only its hidden runtime, never a later live chart.
          if (runtime === selected && !selected.established) await closeCurrent();
        }
      });
    } catch {
      if (current()) fail('runtime_failed');
    } finally {
      if (pendingOpen === controller) pendingOpen = undefined;
    }
  };
  const togglePanel = async (ctx: ExtensionContext): Promise<void> => {
    if (!runtime?.established) {
      let chart: SavedChart | undefined;
      try {
        chart = latestSavedChart(ctx);
      } catch {
        pendingOpen?.abort();
        reportFailure(
          'shortcut',
          'history_unavailable',
          'DDViz couldn’t read the conversation history to find a chart.',
        );
        return;
      }
      await openSaved(chart, 'shortcut');
      return;
    }
    const controller = beginOpen();
    const target = runtime;
    const startEpoch = epoch;
    try {
      await serialize(async () => {
        if (controller.signal.aborted || startEpoch !== epoch || target !== runtime) throw new Error('canceled');
        await target.client.toggle(controller.signal);
      });
    } catch {
      reportFailure(
        'shortcut',
        controller.signal.aborted || startEpoch !== epoch ? 'canceled' : 'toggle_failed',
        'DDViz couldn’t toggle the interactive panel. Run /datadog ddviz for details.',
      );
    } finally {
      if (pendingOpen === controller) pendingOpen = undefined;
    }
  };
  pi.registerShortcut(DDVIZ_TOGGLE_SHORTCUT, {
    description: 'Show Datadog visualization panel',
    handler: async (ctx) => {
      try {
        await togglePanel(ctx);
      } catch {
        reportFailure('shortcut', 'runtime_failed');
      }
    },
  });
  // Session replacement (/new, /resume, reload) tears down the runtime like an org switch.
  pi.on('session_shutdown', async () => {
    log('[viz] session_shutdown — closing runtime');
    notify = undefined;
    await reset();
  });

  return {
    subtools: Object.fromEntries(
      VIZ_TOOL_NAMES.map((name) => [
        name,
        createSubtool(name, log, ensureSupport, getRuntime, openSaved, isFullscreen),
      ]),
    ),
    reset,
    getStatus,
  };
};
