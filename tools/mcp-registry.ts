// Unless explicitly stated otherwise all files in this repository are licensed under the Apache-2.0 License.
// This product includes software developed at Datadog (https://www.datadoghq.com/) Copyright 2026 Datadog, Inc.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ToolAnnotations,
  ToolCallEvent,
  ToolCallEventResult,
  ToolDefinition,
  ToolNamespace,
  ToolRenderers,
} from '@earendil-works/pi-coding-agent';
import { Box, Container, Text } from '@earendil-works/pi-tui';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { TSchema } from 'typebox';

import { isRecord, profileLabel, type Profile } from '../config.js';
import { errorMessage } from '../connection-errors.js';
import { VIZ_TOOL_NAMES } from '../viz/tool-result.js';
import type { SubtoolOverrides } from './proxy.js';
import {
  formatOrganizationBanner,
  type ProxyDetails,
  type ProxyToolDefinition,
  type SubtoolConfig,
  type ToolDeps,
} from './types.js';

export const MCP_SERVER_NAME = 'datadog';
export const MCP_NAMESPACE = 'mcp__datadog';
export const CODEMODE_TOOL_NAME = 'codemode';
export const TOOL_SEARCH_TOOL_NAME = 'tool_search';
export const DATADOG_MCP_SECTION = 'datadog_mcp';

const MAX_TOOL_NAME_LENGTH = 64;
const MAX_NAMESPACE_DESCRIPTION_CHARS = 250;
const DEFAULT_BACKGROUND_SYNC_TIMEOUT_MS = 5_000;
// Matches Pi 1.10 codemode's PENDING_WAIT_MS so slow handshakes don't fail prematurely while pending.
const PENDING_NAMESPACE_SYNC_TIMEOUT_MS = 60_000;
const DECLARABLE_PARAM_RE = /^[A-Za-z0-9_.-]+$/;
const VIZ_TOOL_NAME_SET = new Set<string>(VIZ_TOOL_NAMES);
const ANNOTATION_HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const CONTENT_BLOCK_SCHEMA = {
  // Pi codemode's `api()` declares a titled type once per answer instead of repeating it in every signature.
  title: 'McpContent',
  type: 'object',
  properties: {
    type: { enum: ['text', 'image', 'audio', 'resource_link', 'resource'] },
    text: { type: 'string' },
    data: { type: 'string' },
    mimeType: { type: 'string' },
  },
  required: ['type'],
  additionalProperties: true,
} as const;

const ORGANIZATION_SCHEMA = {
  type: 'object',
  properties: { label: { type: 'string' }, domain: { type: 'string' }, orgUuid: { type: 'string' } },
  required: ['label', 'domain', 'orgUuid'],
  additionalProperties: false,
} as const;

const SCHEMA_DATA_KEYWORDS = new Set(['const', 'enum', 'default', 'examples']);
const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
  '$defs',
  'definitions',
]);

/** Rewrites local JSON pointer refs (`#`, `#/$defs/...`) when embedding a server outputSchema under `structuredContent`. */
export const relocateSchema = (schema: unknown, pointer: string): unknown => {
  if (Array.isArray(schema)) return schema.map((item) => relocateSchema(item, pointer));
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$ref' && typeof value === 'string' && (value === '#' || value.startsWith('#/'))) {
      out[key] = `${pointer}${value.slice(1)}`;
    } else if (SCHEMA_DATA_KEYWORDS.has(key)) {
      out[key] = value;
    } else if (SCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, subschema]) => [name, relocateSchema(subschema, pointer)]),
      );
    } else {
      out[key] = relocateSchema(value, pointer);
    }
  }
  return out;
};

/** Pi-compatible `mcp__datadog__<tool>` naming with deterministic 64-char hash truncation on overflow or collision. */
export const createDatadogToolName = (
  toolName: string,
  isTaken: (candidate: string) => boolean = () => false,
): string => {
  const plain = `${MCP_NAMESPACE}__${toolName}`.replace(/[^A-Za-z0-9_]/g, '_');
  if (plain.length <= MAX_TOOL_NAME_LENGTH && !isTaken(plain)) return plain;
  const hash = createHash('sha256').update(`${MCP_SERVER_NAME}\0${toolName}`).digest('hex').slice(0, 8);
  return `${plain.slice(0, MAX_TOOL_NAME_LENGTH - hash.length - 1)}_${hash}`;
};

/** Ensures an MCP tool's inputSchema is a valid object JSON Schema for Pi/TypeBox. */
export const normalizeInputSchema = (schema: unknown): TSchema => {
  if (!isRecord(schema) || schema.type !== 'object') {
    return { type: 'object', properties: {} } as unknown as TSchema;
  }
  return { ...schema, properties: isRecord(schema.properties) ? schema.properties : {} } as unknown as TSchema;
};

/** Whether every property key in an input schema is accepted by LLM providers for direct tool declarations. */
export const isDeclarableInputSchema = (schema: unknown): boolean => {
  if (Array.isArray(schema)) return schema.every((item) => isDeclarableInputSchema(item));
  if (!isRecord(schema)) return true;
  if (isRecord(schema.properties)) {
    for (const [key, subschema] of Object.entries(schema.properties)) {
      if (!DECLARABLE_PARAM_RE.test(key) || !isDeclarableInputSchema(subschema)) return false;
    }
  }
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' || SCHEMA_DATA_KEYWORDS.has(key)) continue;
    if (!isDeclarableInputSchema(value)) return false;
  }
  return true;
};

/** Output schema matching Pi's built-in MCP `CallToolResult` shape, plus optional Datadog `organization` metadata. */
export const createMcpResultOutputSchema = (structuredContentSchema?: Record<string, unknown>): TSchema =>
  ({
    type: 'object',
    properties: {
      content: { type: 'array', items: CONTENT_BLOCK_SCHEMA },
      structuredContent: structuredContentSchema
        ? relocateSchema(structuredContentSchema, '#/properties/structuredContent')
        : {},
      isError: { type: 'boolean' },
      organization: ORGANIZATION_SCHEMA,
    },
    required: ['content'],
    additionalProperties: true,
  }) as unknown as TSchema;

export const toToolAnnotations = (tool: Tool): ToolAnnotations | undefined => {
  const annotations: ToolAnnotations = {};
  for (const hint of ANNOTATION_HINTS) {
    const value = tool.annotations?.[hint];
    if (typeof value === 'boolean') annotations[hint] = value;
  }
  return Object.keys(annotations).length > 0 ? annotations : undefined;
};

const comparable = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Whether a `reachesTools` result (`"all"` or words from a script) may reference Datadog tools. */
export const reachesDatadog = (reach: 'all' | readonly string[]): boolean => {
  if (reach === 'all') return true;
  return reach.some((word) => comparable(word).includes(MCP_SERVER_NAME));
};

// Matches Pi 1.9/1.10 codemode script globals (`api`, `describeNamespace`, `describeTool`, `searchTools`) and
// `tools.*` accessors (see `@earendil-works/pi-coding-agent` docs/codemode.md). Heuristic only: a miss falls back
// to cached tools or Pi 1.10's pending-namespace wait.
const EXPLICIT_CODEMODE_CALL_RE =
  /\btools\s*(?:\.\s*(?:(?:mcp\s*\.\s*)?datadog(?:__|(?=\s*[.(]))|mcp__datadog__)|\[\s*['"`](?:mcp__)?datadog(?:__|['"`]))/i;
const EXPLICIT_DISCOVERY_NAMESPACE_ARG_RE =
  /\b(?:api|describeNamespace|describeTool)\s*\((?:[^)]*[,\[])?\s*['"`](?:mcp__)?datadog(?:__[\w-]+|\.[\w-]+)?['"`]/i;
const EXPLICIT_DISCOVERY_NAMESPACE_OPT_RE =
  /\b(?:api|searchTools)\s*\([^)]*namespace\s*:\s*['"`](?:mcp__)?datadog['"`]/i;
const EXPLICIT_QUERY_RE = /\bdatadog\b|mcp__datadog/i;

const isExplicitDatadogDiscovery = (toolName: string, input: Record<string, unknown>): boolean => {
  if (toolName === CODEMODE_TOOL_NAME && typeof input.code === 'string') {
    return EXPLICIT_DISCOVERY_NAMESPACE_ARG_RE.test(input.code) || EXPLICIT_DISCOVERY_NAMESPACE_OPT_RE.test(input.code);
  }
  if (toolName === TOOL_SEARCH_TOOL_NAME) {
    const ns = typeof input.namespace === 'string' ? input.namespace.trim() : '';
    if (ns) return comparable(ns) === MCP_SERVER_NAME || comparable(ns) === comparable(MCP_NAMESPACE);
    const query = typeof input.query === 'string' ? input.query : '';
    return EXPLICIT_QUERY_RE.test(query);
  }
  return false;
};

/** Whether a discovery/codemode call explicitly targets Datadog (so auth errors should surface instead of hiding). */
export const explicitlyTargetsDatadog = (toolName: string, input: Record<string, unknown>): boolean => {
  if (isExplicitDatadogDiscovery(toolName, input)) return true;
  return (
    toolName === CODEMODE_TOOL_NAME && typeof input.code === 'string' && EXPLICIT_CODEMODE_CALL_RE.test(input.code)
  );
};

const firstSummaryLine = (text: string | undefined): string => {
  const lines = (text?.trim() ?? '').split('\n').map((line) => line.trim());
  return lines.find((line) => line !== '' && !line.endsWith(':')) ?? lines[0];
};

const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

const namespaceDescription = (profile: Profile, instructions: string | undefined): string => {
  const base = `Datadog observability MCP server for ${profileLabel(profile)} (${profile.domain})`;
  const summary = firstSummaryLine(instructions);
  return truncate(
    summary ? `${base} — ${summary}` : `${base}: logs, metrics, traces, monitors, dashboards, and more.`,
    MAX_NAMESPACE_DESCRIPTION_CHARS,
  );
};

interface ParsedMcpJson {
  autoEnableCodemode?: boolean;
  servers: Record<string, Record<string, unknown>>;
}

const readMcpJsonFile = async (path: string): Promise<ParsedMcpJson | undefined> => {
  try {
    const parsed = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')) as unknown;
    if (!isRecord(parsed)) return undefined;
    const servers: Record<string, Record<string, unknown>> = {};
    if (isRecord(parsed.mcpServers)) {
      for (const [name, entry] of Object.entries(parsed.mcpServers)) {
        if (isRecord(entry)) servers[name] = entry;
      }
    }
    return {
      ...(typeof parsed.autoEnableCodemode === 'boolean' ? { autoEnableCodemode: parsed.autoEnableCodemode } : {}),
      servers,
    };
  } catch {
    return undefined;
  }
};

const isServerOverride = (entry: Record<string, unknown>): boolean =>
  entry.command === undefined && entry.url === undefined && entry.type === undefined;

export interface McpJsonSettings {
  autoEnableCodemode: boolean;
  hasConfiguredDatadogServer: boolean;
}

/** Reads effective `mcp.json` settings (global + trusted project) for auto-enable and `mcp__datadog` collision detection. */
export const readMcpJsonSettings = async (
  agentDir: string,
  cwd: string,
  projectTrusted: boolean,
): Promise<McpJsonSettings> => {
  const globalCfg = await readMcpJsonFile(join(agentDir, 'mcp.json'));
  const projectCfg = projectTrusted ? await readMcpJsonFile(join(cwd, '.pi', 'mcp.json')) : undefined;

  const effective = new Map<string, boolean>();
  for (const [name, entry] of Object.entries(globalCfg?.servers ?? {})) {
    if (!isServerOverride(entry)) effective.set(name, entry.enabled !== false);
  }
  for (const [name, entry] of Object.entries(projectCfg?.servers ?? {})) {
    if (isServerOverride(entry)) {
      if (effective.has(name) && typeof entry.enabled === 'boolean') effective.set(name, entry.enabled);
    } else {
      effective.set(name, entry.enabled !== false);
    }
  }

  let hasConfiguredDatadogServer = false;
  for (const [name, enabled] of effective) {
    if (enabled && `mcp__${name.replace(/-/g, '_')}` === MCP_NAMESPACE) {
      hasConfiguredDatadogServer = true;
      break;
    }
  }

  return {
    autoEnableCodemode: projectCfg?.autoEnableCodemode ?? globalCfg?.autoEnableCodemode ?? true,
    hasConfiguredDatadogServer,
  };
};

const toModelContent = (
  target: { label: string; domain: string; orgUuid: string },
  result: CallToolResult,
): AgentToolResult<ProxyDetails>['content'] => {
  const blocks: AgentToolResult<ProxyDetails>['content'] = [{ type: 'text', text: formatOrganizationBanner(target) }];
  for (const item of result.content) {
    if (item.type === 'text') blocks.push({ type: 'text', text: item.text });
    else if (item.type === 'image') blocks.push({ type: 'image', data: item.data, mimeType: item.mimeType });
    else blocks.push({ type: 'text', text: JSON.stringify(item) });
  }
  return blocks;
};

const toScriptResult = (
  result: CallToolResult,
  target: { label: string; domain: string; orgUuid: string },
): JsonValue => {
  const { _meta: _ignored, ...clean } = result;
  return { ...clean, organization: target } as unknown as JsonValue;
};

const renderDefaultMcpResult: NonNullable<ToolRenderers['renderResult']> = (result, _options, theme, context) => {
  const details = isRecord(result.details) ? result.details : undefined;
  const profile = isRecord(details?.profile) ? details.profile : undefined;
  const bgKey = (() => {
    if (context.isPartial) return 'toolPendingBg';
    if (
      context.isError ||
      details?.state === 'error' ||
      details?.state === 'bad-input' ||
      details?.state === 'not-setup' ||
      (details?.state === 'called' && details.isError === true)
    ) {
      return 'toolErrorBg';
    }
    return 'toolSuccessBg';
  })();
  const box = new Box(1, 1, (s) => theme.bg(bgKey, s));
  if (typeof profile?.label === 'string' && typeof profile.domain === 'string') {
    box.addChild(new Text(theme.fg('muted', `${profile.label} · ${profile.domain}`), 0, 0));
  }
  const output = result.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text.replace(/\r/g, ''))
    .join('\n');
  if (output) box.addChild(new Text(theme.fg('toolOutput', output), 0, 0));
  return box;
};

/** Fallback renderer for resumed sessions containing `mcp__datadog__*` calls before tools connect. */
export const createDatadogToolRenderer = (
  subtools: SubtoolOverrides,
): ((toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined) => {
  const vizByPiName = new Map<string, SubtoolConfig>();
  for (const [upstream, config] of Object.entries(subtools)) {
    if (config) vizByPiName.set(createDatadogToolName(upstream), config);
  }
  return (toolName, next) => {
    const existing = next();
    if (existing) return existing;
    if (!toolName.startsWith(`${MCP_NAMESPACE}__`)) return undefined;
    const viz = vizByPiName.get(toolName);
    if (viz) {
      return {
        renderShell: 'self',
        renderCall: (args, theme, context) => {
          const upstream = toolName.slice(`${MCP_NAMESPACE}__`.length);
          const rendered = viz.renderCall?.(
            { tool: upstream, args: isRecord(args) ? args : undefined },
            theme,
            context as never,
          );
          return rendered ?? new Container();
        },
        renderResult: (result, options, theme, context) =>
          viz.renderResult?.(result as AgentToolResult<ProxyDetails>, options, theme, context as never) ??
          renderDefaultMcpResult(result, options, theme, context),
      };
    }
    return { renderShell: 'self', renderCall: () => new Container(), renderResult: renderDefaultMcpResult };
  };
};

export interface DatadogToolRegistryOptions {
  agentDir: string;
  proxyTool: ProxyToolDefinition;
  backgroundSyncTimeoutMs?: number;
}

export interface DatadogToolRegistry {
  readonly instructions: string | undefined;
  resetSessionDefaults(): void;
  ensureDiscoveryActive(ctx?: ExtensionContext): Promise<void>;
  sync(signal?: AbortSignal, options?: { force?: boolean }): Promise<void>;
  startBackgroundSync(): void;
  hideAll(): void;
  beforeAgentStart(sections: Record<string, string>, ctx: ExtensionContext, signal?: AbortSignal): Promise<void>;
  beforeToolCall(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined>;
}

const waitForPromise = async (promise: Promise<void>, signal?: AbortSignal): Promise<void> => {
  if (!signal) return promise;
  if (signal.aborted) return;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        onAbort = () => {
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
};

type DiscoveryHost = Pick<ExtensionAPI, 'registerTool'> &
  Partial<
    Pick<
      ExtensionAPI,
      | 'getAllTools'
      | 'getActiveTools'
      | 'setActiveTools'
      | 'getMcpServers'
      | 'registerPendingNamespace'
      | 'getPendingNamespaces'
    >
  >;

const isReachingTool = (host: DiscoveryHost, name: string): boolean =>
  host.getAllTools?.().some((tool) => tool.name === name && typeof tool.reachesTools === 'function') ?? false;

export const createDatadogToolRegistry = (
  pi: ExtensionAPI,
  { connections }: ToolDeps,
  subtools: SubtoolOverrides,
  options: DatadogToolRegistryOptions,
): DatadogToolRegistry => {
  const host: DiscoveryHost = pi;
  const backgroundTimeoutMs = options.backgroundSyncTimeoutMs ?? DEFAULT_BACKGROUND_SYNC_TIMEOUT_MS;
  const registered = new Map<string, ToolDefinition>();
  const owners = new Map<string, string>();
  let currentNames = new Set<string>();
  let syncedKey: string | undefined;
  let cachedInstructions: string | undefined;
  let syncEpoch = 0;
  let inFlight:
    | { epoch: number; promise: Promise<void>; force: boolean; signal?: AbortSignal; backgroundSignal?: AbortSignal }
    | undefined;
  let backgroundAbort: AbortController | undefined;
  const pendingSyncAborts = new Set<AbortController>();
  const pendingRejecters = new Set<(reason: string) => void>();
  // Track every ToolNamespace object we pass to Pi so a settled entry is never mistaken for
  // an external extension while Pi's microtask cleanup removes it from getPendingNamespaces().
  const ownPendingNamespaces = new WeakSet<ToolNamespace>();
  let lastProfile: Profile | undefined;
  let proxyHidden = false;
  let collisionNotified = false;
  let autoEnableApplied = false;
  let configuredDatadogServer = false;
  let lastCwd = process.cwd();
  let lastTrusted = false;

  const hasExternalDatadogServer = (): boolean => {
    if (configuredDatadogServer) return true;
    const mcpServers = host.getMcpServers?.() ?? [];
    if (mcpServers.some((server) => `mcp__${server.name.replace(/-/g, '_')}` === MCP_NAMESPACE)) return true;
    const pending = host.getPendingNamespaces?.() ?? [];
    if (pending.some((entry) => entry.namespace.name === MCP_NAMESPACE && !ownPendingNamespaces.has(entry.namespace))) {
      return true;
    }
    const allTools = host.getAllTools?.() ?? [];
    return allTools.some((tool) => tool.name.startsWith(`${MCP_NAMESPACE}__`) && !registered.has(tool.name));
  };

  const refreshMcpJsonSettings = async (): Promise<McpJsonSettings> => {
    const settings = await readMcpJsonSettings(options.agentDir, lastCwd, lastTrusted);
    configuredDatadogServer = settings.hasConfiguredDatadogServer;
    return settings;
  };

  const hasDiscoveryHost = (): boolean =>
    isReachingTool(host, CODEMODE_TOOL_NAME) || isReachingTool(host, TOOL_SEARCH_TOOL_NAME);

  const isDiscoveryActive = (): boolean => {
    const active = host.getActiveTools?.() ?? [];
    return (
      (active.includes(CODEMODE_TOOL_NAME) && isReachingTool(host, CODEMODE_TOOL_NAME)) ||
      (active.includes(TOOL_SEARCH_TOOL_NAME) && isReachingTool(host, TOOL_SEARCH_TOOL_NAME))
    );
  };

  const syncProxyVisibility = (): void => {
    const shouldHide = isDiscoveryActive() && !hasExternalDatadogServer();
    if (shouldHide === proxyHidden) return;
    proxyHidden = shouldHide;
    if (shouldHide) {
      host.registerTool({ ...options.proxyTool, exposure: 'hidden' });
      const active = host.getActiveTools?.();
      if (active?.includes(options.proxyTool.name)) {
        host.setActiveTools?.(active.filter((name) => name !== options.proxyTool.name));
      }
    } else {
      host.registerTool({ ...options.proxyTool, exposure: 'direct' });
    }
  };

  const hideTools = (names: Iterable<string>): void => {
    const hidden = new Set<string>();
    for (const name of names) {
      const def = registered.get(name);
      if (def) {
        host.registerTool({ ...def, exposure: 'hidden' });
        hidden.add(name);
      }
    }
    if (hidden.size > 0) {
      const active = host.getActiveTools?.();
      if (active?.some((name) => hidden.has(name))) {
        host.setActiveTools?.(active.filter((name) => !hidden.has(name)));
      }
    }
  };

  const abortBackgroundSync = (): void => {
    backgroundAbort?.abort();
    backgroundAbort = undefined;
    for (const controller of pendingSyncAborts) controller.abort();
    pendingSyncAborts.clear();
  };

  const rejectAllPending = (reason: string): void => {
    for (const rejectPending of pendingRejecters) rejectPending(reason);
    pendingRejecters.clear();
  };

  // Pi 1.10+ lets codemode list `mcp__datadog` as connecting and wait per-call on `ready`
  // without delaying unrelated scripts.
  const declarePending = (promise: Promise<void>): void => {
    if (!host.registerPendingNamespace || currentNames.size > 0 || !lastProfile) return;
    if (!hasDiscoveryHost() || hasExternalDatadogServer()) return;
    let rejectPending!: (reason: string) => void;
    const cancelled = new Promise<void>((_resolve, reject) => {
      rejectPending = (reason) => {
        reject(new Error(reason));
      };
    });
    const namespace: ToolNamespace = {
      name: MCP_NAMESPACE,
      aliases: [MCP_SERVER_NAME],
      description: namespaceDescription(lastProfile, undefined),
    };
    pendingRejecters.add(rejectPending);
    ownPendingNamespaces.add(namespace);
    const ready = Promise.race([
      promise.catch((error: unknown) => {
        throw new Error(errorMessage(error), { cause: error });
      }),
      cancelled,
    ]).finally(() => {
      pendingRejecters.delete(rejectPending);
    });
    // Ensure a test/mock host that doesn't attach a rejection handler cannot trigger unhandledRejection.
    ready.catch(() => undefined);
    host.registerPendingNamespace(namespace, ready);
  };

  const hideAll = (): void => {
    syncEpoch++;
    abortBackgroundSync();
    rejectAllPending('The Datadog organization or toolsets changed. Retry the Datadog lookup.');
    syncedKey = undefined;
    cachedInstructions = undefined;
    inFlight = undefined;
    hideTools(currentNames);
    currentNames = new Set();
  };

  const resetSessionDefaults = (): void => {
    autoEnableApplied = false;
    collisionNotified = false;
  };

  const ensureDiscoveryActive = async (ctx?: ExtensionContext): Promise<void> => {
    if (ctx) {
      lastCwd = ctx.cwd;
      lastTrusted = ctx.isProjectTrusted();
    }
    if (!hasDiscoveryHost()) return;
    const mcpJson = await refreshMcpJsonSettings();
    if (hasExternalDatadogServer()) {
      if (!collisionNotified) {
        collisionNotified = true;
        ctx?.ui.notify(
          'An external "datadog" MCP server is configured in mcp.json; keeping the datadog proxy tool to avoid colliding with mcp__datadog__*.',
          'warning',
        );
      }
      if (currentNames.size > 0) hideAll();
      syncProxyVisibility();
      return;
    }

    let hasProfile = false;
    try {
      const selected = await connections.current();
      lastProfile = selected?.profile;
      hasProfile = selected !== undefined;
    } catch {
      lastProfile = undefined;
      hasProfile = false;
    }
    if (!autoEnableApplied && hasProfile) {
      autoEnableApplied = true;
      if (!isDiscoveryActive() && isReachingTool(host, CODEMODE_TOOL_NAME) && mcpJson.autoEnableCodemode) {
        const active = host.getActiveTools?.() ?? [];
        if (!active.includes(CODEMODE_TOOL_NAME)) {
          host.setActiveTools?.([...active, CODEMODE_TOOL_NAME]);
        }
      }
    }

    syncProxyVisibility();
  };

  const buildToolDefinition = (tool: Tool, piName: string, namespace: ToolNamespace): ToolDefinition => {
    const isViz = VIZ_TOOL_NAME_SET.has(tool.name);
    const subtool = subtools[tool.name];
    const exposure = isViz && isDeclarableInputSchema(tool.inputSchema) ? 'direct' : 'deferred';
    const annotations = toToolAnnotations(tool);
    const title = tool.annotations?.title;
    const description = tool.description?.trim() || title || `Datadog MCP tool ${tool.name}`;

    const definition: ToolDefinition = {
      name: piName,
      label: `${MCP_SERVER_NAME}/${tool.name}`,
      description,
      ...(exposure === 'direct'
        ? {
            promptGuidelines: [
              'Call this tool directly (outside codemode) when presenting a chart or Datadog UI to the user so Pi renders the inline interactive preview.',
            ],
          }
        : {}),
      parameters: normalizeInputSchema(tool.inputSchema),
      outputSchema: createMcpResultOutputSchema(isRecord(tool.outputSchema) ? tool.outputSchema : undefined),
      exposure,
      namespace,
      ...(annotations ? { annotations } : {}),
      renderShell: 'self',
      renderCall: (args, theme, context) => {
        if (subtool?.renderCall) {
          return subtool.renderCall(
            { tool: tool.name, args: isRecord(args) ? args : undefined },
            theme,
            context as never,
          );
        }
        return new Container();
      },
      renderResult: (result, renderOptions, theme, context) => {
        if (subtool?.renderResult) {
          const rendered = subtool.renderResult(
            result as AgentToolResult<ProxyDetails>,
            renderOptions,
            theme,
            context as never,
          );
          if (rendered) return rendered;
        }
        return renderDefaultMcpResult(result, renderOptions, theme, context);
      },
      async execute(toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult<ProxyDetails>> {
        if (syncedKey === undefined) await sync(signal);
        const epoch = syncEpoch;
        if (!currentNames.has(piName)) {
          throw new Error(`Datadog tool "${tool.name}" is not available for the current organization or toolsets.`);
        }
        const { client: mcp, profile, identity } = await connections.connection(signal);
        if (epoch !== syncEpoch) {
          throw new Error('The Datadog organization or toolsets changed. Retry the Datadog tool call.');
        }
        const target = {
          id: profile.id,
          label: profileLabel(profile),
          domain: profile.domain,
          orgUuid: identity.orgUuid,
        };
        const orgInfo = { label: target.label, domain: target.domain, orgUuid: target.orgUuid };
        const toolArgs = isRecord(params) ? params : undefined;

        if (subtool?.execute) {
          const outcome = await subtool.execute(
            toolCallId,
            { tool: tool.name, args: toolArgs },
            signal,
            onUpdate as never,
            ctx,
            mcp,
          );
          const rawResult =
            outcome.details.state === 'called' &&
            isRecord(outcome.details.subtoolData) &&
            isRecord(outcome.details.subtoolData.toolResult)
              ? (outcome.details.subtoolData.toolResult as CallToolResult)
              : undefined;
          const structuredContent: JsonValue = rawResult
            ? toScriptResult(rawResult, orgInfo)
            : ({
                content: outcome.content,
                ...(outcome.details.state === 'called' && outcome.details.structuredContent !== undefined
                  ? { structuredContent: outcome.details.structuredContent }
                  : {}),
                ...(outcome.details.state === 'called' && outcome.details.isError ? { isError: true } : {}),
                organization: orgInfo,
              } as unknown as JsonValue);
          const isError = outcome.details.state === 'called' && outcome.details.isError;
          return {
            ...outcome,
            content: [{ type: 'text', text: formatOrganizationBanner(target) }, ...outcome.content],
            structuredContent,
            ...(isError ? { isError: true } : {}),
            details: { ...outcome.details, profile: target },
          };
        }

        const result = await mcp.callTool(tool.name, toolArgs, signal);
        return {
          content: toModelContent(target, result),
          structuredContent: toScriptResult(result, orgInfo),
          ...(result.isError ? { isError: true } : {}),
          details: {
            state: 'called',
            tool: tool.name,
            isError: result.isError ?? false,
            structuredContent: result.structuredContent,
            profile: target,
          },
        };
      },
    };
    return definition;
  };

  const performSync = async (epoch: number, signal: AbortSignal | undefined, force: boolean): Promise<void> => {
    if (!hasDiscoveryHost()) return;
    await refreshMcpJsonSettings();
    if (epoch !== syncEpoch || hasExternalDatadogServer()) return;
    const selected = await connections.current();
    if (epoch !== syncEpoch) return;
    lastProfile = selected?.profile;
    if (!selected) {
      hideAll();
      return;
    }
    const key = JSON.stringify([
      selected.profile.id,
      selected.profile.domain,
      selected.profile.auth,
      selected.toolsets,
    ]);
    if (!force && syncedKey === key && currentNames.size > 0) return;

    const { client, profile } = await connections.connection(signal);
    if (epoch !== syncEpoch) return;
    const [tools, instructions] = await Promise.all([client.listTools(signal), client.instructions(signal)]);
    if (epoch !== syncEpoch) return;

    const namespace: ToolNamespace = {
      name: MCP_NAMESPACE,
      aliases: [MCP_SERVER_NAME],
      description: namespaceDescription(profile, instructions),
      ...(instructions ? { instructions } : {}),
    };

    const previous = currentNames;
    const next = new Set<string>();
    const plain = [...new Set(tools.map((tool) => tool.name))].map((name) => createDatadogToolName(name));
    const assignName = (upstream: string): string => {
      const assigned = createDatadogToolName(upstream, (candidate) => {
        const existingOwner = owners.get(candidate);
        return (
          (existingOwner !== undefined && existingOwner !== upstream) ||
          next.has(candidate) ||
          plain.indexOf(candidate) !== plain.lastIndexOf(candidate)
        );
      });
      owners.set(assigned, upstream);
      next.add(assigned);
      return assigned;
    };

    const nextDefs: ToolDefinition[] = tools.map((tool) => buildToolDefinition(tool, assignName(tool.name), namespace));

    // Publish the live set before registering so concurrent calls see the new catalog immediately.
    currentNames = next;
    syncedKey = key;
    cachedInstructions = instructions;

    for (const def of nextDefs) {
      registered.set(def.name, def);
      pi.registerTool(def);
    }

    const removed = [...previous].filter((name) => !next.has(name));
    if (removed.length > 0) hideTools(removed);
  };

  const sync = async (
    signal?: AbortSignal,
    syncOptions?: { force?: boolean; backgroundSignal?: AbortSignal },
  ): Promise<void> => {
    if (!hasDiscoveryHost() || hasExternalDatadogServer()) return;
    const force = syncOptions?.force ?? false;
    const epoch = syncEpoch;
    const previous = inFlight;
    if (previous?.epoch === epoch && !previous.signal?.aborted && (!force || previous.force)) {
      return waitForPromise(previous.promise, signal);
    }
    const run = async () => {
      if (previous?.epoch === epoch) {
        await waitForPromise(previous.promise, signal).catch(() => undefined);
        if (epoch !== syncEpoch) return;
      }
      await performSync(epoch, signal, force);
    };
    const promise = run().finally(() => {
      if (inFlight?.promise === promise) inFlight = undefined;
    });
    inFlight = { epoch, promise, force, signal, backgroundSignal: syncOptions?.backgroundSignal };
    return promise;
  };

  const startBackgroundSync = (): void => {
    if (!hasDiscoveryHost() || hasExternalDatadogServer()) return;
    abortBackgroundSync();
    const controller = new AbortController();
    backgroundAbort = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(backgroundTimeoutMs)]);
    const promise = sync(signal, { backgroundSignal: signal });
    declarePending(promise);
    void promise
      .catch(() => undefined)
      .finally(() => {
        if (backgroundAbort === controller) backgroundAbort = undefined;
      });
  };

  const beforeAgentStart = async (
    sections: Record<string, string>,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<void> => {
    // Only abort a stalled startup handshake if the prompt budget actually expires while
    // reading connection state; never block the prompt waiting for background `tools/list`.
    const onBudgetExpired = () => {
      abortBackgroundSync();
    };
    if (signal?.aborted) onBudgetExpired();
    else signal?.addEventListener('abort', onBudgetExpired, { once: true });
    try {
      await ensureDiscoveryActive(ctx);
      if (!isDiscoveryActive() || hasExternalDatadogServer()) {
        Reflect.deleteProperty(sections, DATADOG_MCP_SECTION);
        return;
      }
      // Pi's built-in `codemode` extension runs `before_agent_start` before user extensions.
      // Keep the fallback hint unless the rendered `codemode` section actually lists `mcp__datadog`.
      const listedInCodemode =
        Object.hasOwn(sections, CODEMODE_TOOL_NAME) && sections[CODEMODE_TOOL_NAME].includes(MCP_NAMESPACE);
      if (listedInCodemode) {
        Reflect.deleteProperty(sections, DATADOG_MCP_SECTION);
        return;
      }

      let selected;
      try {
        selected = await connections.current();
      } catch {
        selected = undefined;
      }
      const via = (host.getActiveTools?.() ?? []).includes(CODEMODE_TOOL_NAME)
        ? 'from `codemode` scripts (call `await api("datadog")` to inspect available tools)'
        : 'via `tool_search` (search for `datadog`)';
      sections[DATADOG_MCP_SECTION] = selected
        ? `Datadog MCP tools (namespace \`${MCP_NAMESPACE}\`, alias \`${MCP_SERVER_NAME}\`) for ${profileLabel(selected.profile)} (${selected.profile.domain}) are reached ${via}.`
        : `Datadog MCP is not configured yet. Ask the user to open /datadog to sign in and connect an organization.`;
    } finally {
      signal?.removeEventListener('abort', onBudgetExpired);
    }
  };

  const beforeToolCall = async (
    event: ToolCallEvent,
    ctx: ExtensionContext,
  ): Promise<ToolCallEventResult | undefined> => {
    if (!hasDiscoveryHost() || hasExternalDatadogServer()) return undefined;
    const tool = host.getAllTools?.().find((candidate) => candidate.name === event.toolName);
    if (!tool) return undefined;
    const reach = tool.reachesTools?.(event.input);
    if (reach !== undefined) {
      const explicitDiscovery = isExplicitDatadogDiscovery(event.toolName, event.input);
      const explicit = explicitDiscovery || explicitlyTargetsDatadog(event.toolName, event.input);
      // On Pi 1.10+, `codemode.reachesTools` returns `[]` because scripts wait on pending
      // namespaces; we still check `explicit` so explicit Datadog discovery can retry/refresh.
      if (!reachesDatadog(reach) && !explicit) return undefined;
      // Only force-refresh the catalog for explicit Datadog discovery; unrelated `reach === 'all'`
      // lookups (e.g. `api("github")` on Pi 1.9 or `tool_search`) reuse any cached catalog.
      if (!explicit && syncedKey !== undefined && currentNames.size > 0) return undefined;
      const lookupEpoch = syncEpoch;
      const selectionChanged = {
        block: true,
        reason: 'The Datadog organization or toolsets changed. Retry the Datadog lookup.',
      };
      const joinedBackgroundSignal = inFlight?.backgroundSignal;

      // On Pi 1.10+, don't delay `codemode` before the script starts when the catalog is empty:
      // register/upgrade the pending namespace so Pi waits only if the script actually reaches
      // Datadog, and retry once under the call's signal if the background sync timed out in the
      // same registry epoch.
      if (
        event.toolName === CODEMODE_TOOL_NAME &&
        host.registerPendingNamespace &&
        lastProfile &&
        currentNames.size === 0
      ) {
        if (explicit) {
          const runTrackedSync = async () => {
            const controller = new AbortController();
            pendingSyncAborts.add(controller);
            const trackedSignal = AbortSignal.any([
              controller.signal,
              ...(ctx.signal ? [ctx.signal] : []),
              AbortSignal.timeout(PENDING_NAMESPACE_SYNC_TIMEOUT_MS),
            ]);
            try {
              await sync(trackedSignal, { force: false });
              trackedSignal.throwIfAborted();
            } finally {
              pendingSyncAborts.delete(controller);
            }
          };
          const pendingPromise = (async () => {
            try {
              if (joinedBackgroundSignal) {
                await sync(ctx.signal, { force: false });
                ctx.signal?.throwIfAborted();
              } else {
                await runTrackedSync();
              }
            } catch (error) {
              if (lookupEpoch !== syncEpoch) throw new Error(selectionChanged.reason, { cause: error });
              if (joinedBackgroundSignal?.aborted && currentNames.size === 0 && !ctx.signal?.aborted) {
                await runTrackedSync();
                if (lookupEpoch !== syncEpoch) throw new Error(selectionChanged.reason);
                return;
              }
              throw error;
            }
            if (lookupEpoch !== syncEpoch) throw new Error(selectionChanged.reason);
          })();
          pendingPromise.catch(() => undefined);
          declarePending(pendingPromise);
        }
        return undefined;
      }

      const syncSignal = explicit
        ? ctx.signal
        : ctx.signal
          ? AbortSignal.any([ctx.signal, AbortSignal.timeout(backgroundTimeoutMs)])
          : AbortSignal.timeout(backgroundTimeoutMs);
      const forceRefresh = explicitDiscovery && currentNames.size > 0;
      try {
        await sync(syncSignal, { force: forceRefresh });
      } catch (error) {
        // If an explicit Datadog lookup joined a background sync that timed out or was aborted by
        // the prompt budget within the same epoch, retry once under the tool call's own signal.
        if (explicit && joinedBackgroundSignal?.aborted && !ctx.signal?.aborted) {
          if (lookupEpoch !== syncEpoch) return selectionChanged;
          if (currentNames.size > 0) return undefined;
          try {
            await sync(ctx.signal, { force: false });
            return lookupEpoch === syncEpoch ? undefined : selectionChanged;
          } catch (retryError) {
            return { block: true, reason: errorMessage(retryError) };
          }
        }
        if (explicit && currentNames.size === 0) {
          return lookupEpoch === syncEpoch ? { block: true, reason: errorMessage(error) } : selectionChanged;
        }
        // Don't fail unrelated codemode/tool_search calls (or transient refreshes with cached tools).
      }
      if (explicit && lookupEpoch !== syncEpoch) return selectionChanged;
      return undefined;
    }
    // Freshness check on direct calls so out-of-band edits to `mcp.json` or the profile store
    // (e.g. an external `datadog` server or changed toolsets) take effect without restarting.
    if (registered.has(event.toolName)) {
      try {
        await sync(ctx.signal);
      } catch (error) {
        throw new Error(`Datadog tool "${event.toolName}" failed: ${errorMessage(error)}`, { cause: error });
      }
    }
    return undefined;
  };

  return {
    get instructions() {
      return cachedInstructions;
    },
    resetSessionDefaults,
    ensureDiscoveryActive,
    sync,
    startBackgroundSync,
    hideAll,
    beforeAgentStart,
    beforeToolCall,
  };
};
