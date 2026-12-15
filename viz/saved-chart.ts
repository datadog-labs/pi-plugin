import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { isRecord } from '../config.js';
import { isRecognizableVizContent, isRenderableVizResult, VIZ_TOOL_NAMES } from './tool-result.js';
import type { ScreenshotResult } from './client.js';

export interface SavedChart {
  toolName: string;
  toolResult?: CallToolResult;
  profile?: { label?: string; domain?: string; orgUuid?: string };
}

export const isValidScreenshot = (value: unknown): value is ScreenshotResult =>
  isRecord(value) &&
  typeof value.data === 'string' &&
  value.data.length > 0 &&
  typeof value.mimeType === 'string' &&
  value.mimeType.startsWith('image/');

export const savedChart = (details: unknown): SavedChart | undefined => {
  if (
    !isRecord(details) ||
    details.state !== 'called' ||
    details.isError !== false ||
    typeof details.tool !== 'string' ||
    !VIZ_TOOL_NAMES.some((name) => name === details.tool)
  )
    return undefined;
  const data = isRecord(details.subtoolData) ? details.subtoolData : undefined;
  // A text-only answer can carry chart data without ever having had a preview.
  if (data?.textOnly === true || data?.phase) return undefined;
  const raw = data?.toolResult;
  if (isRecord(raw) && raw.isError === true) return undefined;
  const result =
    isRecord(raw) &&
    (raw.isError === undefined || raw.isError === false) &&
    (raw['_meta'] === undefined || isRecord(raw['_meta'])) &&
    (raw.structuredContent === undefined || isRecord(raw.structuredContent)) &&
    Array.isArray(raw.content) &&
    raw.content.every((block: unknown) => isRecord(block) && typeof block.type === 'string') &&
    isRenderableVizResult(details.tool, raw as CallToolResult)
      ? (raw as CallToolResult)
      : undefined;
  if (!result && !isValidScreenshot(data?.screenshot) && !isRecognizableVizContent(details.structuredContent))
    return undefined;
  const profile = isRecord(details.profile) ? details.profile : {};
  return {
    toolName: details.tool,
    toolResult: result,
    profile: {
      label: typeof profile.label === 'string' ? profile.label : undefined,
      domain: typeof profile.domain === 'string' && profile.domain.trim() ? profile.domain : undefined,
      orgUuid: typeof profile.orgUuid === 'string' && profile.orgUuid.trim() ? profile.orgUuid : undefined,
    },
  };
};

export const latestSavedChart = (ctx: ExtensionContext): SavedChart | undefined => {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (
      entry.type !== 'message' ||
      entry.message.role !== 'toolResult' ||
      (entry.message.toolName !== 'datadog' && !entry.message.toolName.startsWith('mcp__datadog__')) ||
      entry.message.isError
    )
      continue;
    const candidate = savedChart(entry.message.details);
    if (candidate) return candidate;
  }
  return undefined;
};
