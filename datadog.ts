// Unless explicitly stated otherwise all files in this repository are licensed under the Apache-2.0 License.
// This product includes software developed at Datadog (https://www.datadoghq.com/) Copyright 2026 Datadog, Inc.

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { registerDatadogCommands } from './commands.js';
import { Connections } from './connections.js';
import { isRecord, profileLabel } from './config.js';
import { globalDatadogDir, resolveAgentDir } from './paths.js';
import { createDdconfig } from './tools/ddconfig.js';
import { createDdtoolsets } from './tools/ddtoolsets.js';
import { createDatadogToolRegistry, createDatadogToolRenderer } from './tools/mcp-registry.js';
import { createDatadogProxy } from './tools/proxy.js';
import { initVizRuntime } from './viz/index.js';
import { makeConnectionBuilder } from '#shared/url';

const PLUGIN_VERSION = '0.7.24';
const PLUGIN_ID = 'pi-plugin';
const MCP_FILE = 'datadog.json';
const MCP_ENABLED_TOOLSETS = 'core,visualizations';
const SELECTION_ENTRY = 'datadog-selection';
const ORGANIZATION_SECTION = 'datadog_organization';
const SERVER_INSTRUCTIONS_SECTION = 'datadog_server_instructions';
// Bounds how long a prompt waits on the first connection; a later prompt retries.
const SERVER_INSTRUCTIONS_TIMEOUT_MS = 5_000;

const organizationNotice = async (connections: Connections): Promise<string | undefined> => {
  try {
    const selected = await connections.current();
    if (!selected) return undefined;
    return `The selected Datadog organization is ${profileLabel(selected.profile)} at ${selected.profile.domain}, UUID ${selected.profile.identity?.orgUuid ?? 'not yet verified'}. Datadog calls target the selected connection only, and each datadog result names its organization. To use another saved organization, switch with ddconfig; ask the user to open /datadog to sign in or add one. Do not edit credential/config files to switch. Earlier results may belong to a different organization.`;
  } catch {
    return 'The Datadog selection is invalid. Ask the user to open /datadog; do not fall back to another organization.';
  }
};

const formatServerInstructions = (instructions: string | undefined): string | undefined =>
  instructions ? `Instructions from the Datadog MCP Server:\n${instructions}` : undefined;

// The server returns caller-specific guidance (skills, access notes) only during the MCP handshake.
const serverInstructions = async (connections: Connections, signal: AbortSignal): Promise<string | undefined> => {
  if (signal.aborted) return undefined;
  try {
    const { client } = await connections.connection(signal);
    return formatServerInstructions(await client.instructions(signal));
  } catch {
    return undefined;
  }
};

export default function activate(pi: ExtensionAPI): void {
  const agentDir = resolveAgentDir();
  const connections = new Connections({
    cwd: process.cwd(),
    globalDir: globalDatadogDir(agentDir),
    mcpFile: MCP_FILE,
    endpoint: makeConnectionBuilder({ clientId: PLUGIN_ID, version: PLUGIN_VERSION }),
    defaultToolsets: MCP_ENABLED_TOOLSETS,
  });
  const deps = { connections };
  const viz = initVizRuntime(pi, {
    resolveConnection: async (signal) => {
      const { client, profile, identity } = await connections.connection(signal);
      return { client, domain: profile.domain, orgUuid: identity.orgUuid };
    },
  });
  const proxyTool = createDatadogProxy(deps, viz.subtools);
  pi.registerTool(proxyTool);
  const maybeRenderer = (pi as Partial<Pick<ExtensionAPI, 'registerToolRenderer'>>).registerToolRenderer;
  maybeRenderer?.call(pi, createDatadogToolRenderer(viz.subtools));
  const registry = createDatadogToolRegistry(pi, deps, viz.subtools, {
    agentDir,
    proxyTool,
    backgroundSyncTimeoutMs: SERVER_INSTRUCTIONS_TIMEOUT_MS,
  });
  const refreshTools = () => {
    void registry
      .ensureDiscoveryActive()
      .then(() => {
        registry.startBackgroundSync();
      })
      .catch(() => undefined);
  };

  connections.onReset = async () => {
    registry.hideAll();
    await viz.reset();
  };
  connections.onSelection = (profileId) => {
    pi.appendEntry(SELECTION_ENTRY, { profileId });
  };
  const restore = async (ctx: ExtensionContext) => {
    const entry = [...ctx.sessionManager.getBranch()]
      .reverse()
      .find((item) => item.type === 'custom' && item.customType === SELECTION_ENTRY);
    let saved: string | null | undefined;
    if (entry?.type === 'custom' && isRecord(entry.data)) {
      const value = entry.data.profileId;
      if (typeof value === 'string' || value === null) saved = value;
    }
    registry.resetSessionDefaults();
    await connections.initialize(saved, ctx.isProjectTrusted(), ctx.cwd);
    await registry.ensureDiscoveryActive(ctx);
    registry.startBackgroundSync();
  };
  pi.on('session_start', async (_event, ctx) => {
    await restore(ctx);
  });
  pi.on('session_tree', async (_event, ctx) => {
    await restore(ctx);
  });
  pi.on('session_shutdown', async () => {
    registry.hideAll();
    await connections.close();
  });
  // A prompt section, unlike a returned message, is only re-sent to the model when its text changes.
  pi.on('before_agent_start', async ({ systemPromptOptions: { sections } }, ctx) => {
    const promptBudget = AbortSignal.timeout(SERVER_INSTRUCTIONS_TIMEOUT_MS);
    await registry.beforeAgentStart(sections, ctx, promptBudget);
    const [notice, instructions] = await Promise.all([
      organizationNotice(connections),
      registry.instructions !== undefined
        ? Promise.resolve(formatServerInstructions(registry.instructions))
        : serverInstructions(connections, promptBudget),
    ]);
    if (notice) sections[ORGANIZATION_SECTION] = notice;
    if (instructions) sections[SERVER_INSTRUCTIONS_SECTION] = instructions;
  });
  pi.on('tool_call', (event, ctx) => registry.beforeToolCall(event, ctx));
  pi.registerTool(createDdconfig(deps, refreshTools));
  pi.registerTool(createDdtoolsets(deps, refreshTools));
  registerDatadogCommands(pi, deps, viz, refreshTools);
}
