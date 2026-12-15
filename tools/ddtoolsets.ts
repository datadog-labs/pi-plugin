// Unless explicitly stated otherwise all files in this repository are licensed under the Apache-2.0 License.
// This product includes software developed at Datadog (https://www.datadoghq.com/) Copyright 2026 Datadog, Inc.

import { type AgentToolResult, defineTool, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

import { profileLabel } from '../config.js';
import { readToolsetCatalog } from '../toolsets.js';
import { formatToolsetList, lines, parseToolsetList } from '#shared/text';
import { pickToolsets } from './tui.js';
import type { ToolDeps } from './types.js';

export type ToolsetAction = 'list' | 'enable' | 'disable' | 'reset' | 'configure';
export type DdtoolsetsParams = { action?: ToolsetAction; toolsets?: string; force?: boolean };

export type DdtoolsetsDetails =
  | { state: 'not-setup' }
  | { state: 'not-tui' }
  | { state: 'error' }
  | { state: 'cancelled'; toolsets: string[] }
  | { state: 'updated'; toolsets: string[] }
  | { state: 'list'; toolsets: string[] }
  | { state: 'rejected' };

export type DdtoolsetsResult = AgentToolResult<DdtoolsetsDetails>;

const ddtoolsetsOutputSchema = Type.Object({
  state: Type.Union([
    Type.Literal('not-setup'),
    Type.Literal('not-tui'),
    Type.Literal('error'),
    Type.Literal('cancelled'),
    Type.Literal('updated'),
    Type.Literal('list'),
    Type.Literal('rejected'),
  ]),
  toolsets: Type.Array(Type.String()),
  profile: Type.Optional(Type.String()),
  scope: Type.Optional(Type.Union([Type.Literal('project'), Type.Literal('profile')])),
  message: Type.Optional(Type.String()),
});

// Computes the next toolset list. Returns a string to short-circuit with an
// error message, or an array with the new toolsets. `force` gates removal of
// the core toolset because it's the foundation for most Datadog workflows.
const computeNewToolsets = (
  action: Exclude<ToolsetAction, 'list' | 'configure'>,
  current: string[],
  requested: string | undefined,
  force: boolean,
): string[] | string => {
  if (action === 'reset') return [];

  if (!requested) return `Provide a comma-separated list of toolset names to ${action}. Example: "core,alerting"`;
  const target = parseToolsetList(requested);
  if (target.length === 0) return 'No valid toolset names provided.';

  const next = (() => {
    if (action === 'enable') {
      if (target.includes('all')) return [...new Set(['all', ...target.filter((t) => t !== 'all')])];
      return [...new Set([...current, ...target])];
    }

    if (target.includes('all')) return [];
    return current.filter((t) => !new Set(target).has(t));
  })();

  const hasCore = (toolsets: readonly string[]): boolean =>
    toolsets.length === 0 || toolsets.includes('core') || toolsets.includes('all');

  if (hasCore(current) && !hasCore(next) && !force) {
    return lines(
      'Warning: removing the "core" toolset may break most Datadog workflows.',
      'The core toolset provides essential functionality that other toolsets depend on.',
      '',
      'To confirm, call ddtoolsets again with force set to true.',
      `Current toolsets: ${formatToolsetList(current)}`,
      `Proposed toolsets: ${formatToolsetList(next)}`,
    );
  }

  return next;
};

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const runDdtoolsets = async (
  { connections }: ToolDeps,
  params: DdtoolsetsParams,
  ctx: ExtensionContext,
  onChanged?: () => void,
): Promise<DdtoolsetsResult> => {
  const selected = await connections.current();
  if (!selected) {
    const message = 'The Datadog MCP server has not been set up. Open /datadog to connect.';
    return {
      content: [{ type: 'text', text: message }],
      structuredContent: { state: 'not-setup', toolsets: [], message },
      details: { state: 'not-setup' },
    };
  }

  const current = parseToolsetList(selected.toolsets);
  const label = profileLabel(selected.profile);
  const action: ToolsetAction = params.action ?? 'list';

  if (action === 'configure') {
    if (ctx.mode !== 'tui') {
      const message = lines(
        'The interactive Datadog toolset picker is only available in Pi TUI mode.',
        '',
        'Use ddtoolsets with action "list", "enable", "disable", or "reset" in this mode.',
      );
      return {
        content: [{ type: 'text', text: message }],
        structuredContent: { state: 'not-tui', toolsets: current, profile: label, scope: selected.scope, message },
        details: { state: 'not-tui' },
      };
    }

    let catalog;
    try {
      const { client } = await connections.connection(ctx.signal);
      catalog = await readToolsetCatalog(client);
    } catch (error) {
      const message = lines(
        `Failed to load Datadog MCP toolsets: ${errorMessage(error)}`,
        '',
        'The server may be configured but not responding. Use ddconfig with action "check" to diagnose issues. Open /datadog if sign-in is required.',
      );
      return {
        content: [{ type: 'text', text: message }],
        structuredContent: { state: 'error', toolsets: current, profile: label, scope: selected.scope, message },
        isError: true,
        details: { state: 'error' },
      };
    }

    const nextToolsets = await pickToolsets(ctx, catalog, selected.toolsets);
    if (nextToolsets === undefined || nextToolsets === null) {
      const message = 'Toolset configuration unchanged.';
      return {
        content: [{ type: 'text', text: message }],
        structuredContent: { state: 'cancelled', toolsets: current, profile: label, scope: selected.scope, message },
        details: { state: 'cancelled', toolsets: current },
      };
    }

    await connections.setToolsets(selected, nextToolsets);
    onChanged?.();
    const next = parseToolsetList(nextToolsets);
    const message = lines(
      `Toolsets updated: ${formatToolsetList(next)}`,
      '',
      'The next Datadog tool call will use the updated toolsets.',
    );
    return {
      content: [{ type: 'text', text: message }],
      structuredContent: { state: 'updated', toolsets: next, profile: label, scope: selected.scope, message },
      details: { state: 'updated', toolsets: next },
    };
  }

  if (action === 'list') {
    const message = lines(
      `Datadog toolsets for ${label} (${selected.scope}):`,
      current.length > 0 ? `  Enabled: ${current.join(', ')}` : '  Using server defaults',
      '',
      'Available actions:',
      '  - ddtoolsets with action "enable" and toolsets "name1,name2" to enable toolsets',
      '  - ddtoolsets with action "enable" and toolsets "all" to enable every generally available toolset',
      '  - ddtoolsets with action "disable" and toolsets "name1,name2" to disable toolsets',
      '  - ddtoolsets with action "reset" to revert to server defaults',
      '  - ddtoolsets with action "configure" in Pi TUI mode to open an interactive picker',
    );
    return {
      content: [{ type: 'text', text: message }],
      structuredContent: { state: 'list', toolsets: current, profile: label, scope: selected.scope },
      details: { state: 'list', toolsets: current },
    };
  }

  const next = computeNewToolsets(action, current, params.toolsets, params.force ?? false);
  if (typeof next === 'string') {
    return {
      content: [{ type: 'text', text: next }],
      structuredContent: { state: 'rejected', toolsets: current, profile: label, scope: selected.scope, message: next },
      details: { state: 'rejected' },
    };
  }

  const newToolsets = next.join(',');
  await connections.setToolsets(selected, newToolsets);
  onChanged?.();

  const statusLine =
    action === 'reset' ? 'Toolsets reset to server defaults.' : `Toolsets updated: ${formatToolsetList(next)}`;
  const message = lines(statusLine, '', 'The next Datadog tool call will use the updated toolsets.');
  return {
    content: [{ type: 'text', text: message }],
    structuredContent: { state: 'updated', toolsets: next, profile: label, scope: selected.scope, message: statusLine },
    details: { state: 'updated', toolsets: next },
  };
};

export const createDdtoolsets = (deps: ToolDeps, onChanged?: () => void) =>
  defineTool({
    name: 'ddtoolsets',
    label: 'Datadog Toolsets',
    description: lines(
      'View and manage Datadog MCP server toolsets.',
      'Toolsets control which groups of tools are available.',
      'Use to list current toolsets, enable or disable specific ones, or reset to server defaults.',
    ),
    parameters: Type.Object({
      action: Type.Optional(
        Type.Union(
          [
            Type.Literal('list'),
            Type.Literal('enable'),
            Type.Literal('disable'),
            Type.Literal('reset'),
            Type.Literal('configure'),
          ],
          {
            description:
              'Action to perform. Omit to list current toolsets. Use "configure" in Pi TUI mode to open an interactive picker.',
          },
        ),
      ),
      toolsets: Type.Optional(
        Type.String({ description: 'Comma-separated toolset names, or "all" for every GA toolset.' }),
      ),
      force: Type.Optional(Type.Boolean({ description: 'Set to true to confirm removing the core toolset.' })),
    }),
    outputSchema: ddtoolsetsOutputSchema,
    async execute(...args): Promise<DdtoolsetsResult> {
      const [, params, , , ctx] = args;
      return runDdtoolsets(deps, params, ctx, onChanged);
    },
  });
