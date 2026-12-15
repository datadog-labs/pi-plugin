import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpClient } from '../mcp-client.js';
import { DdvizClient as StdioClient, type DdvizClientOptions as StdioOptions, type Logger } from './stdio/client.js';

export const DEFAULT_DDVIZ_SCRIPT = join(import.meta.dirname, 'ddviz.swift');

export const createLogger =
  (debug: boolean): Logger =>
  (message: string): void => {
    if (debug) appendFileSync('/tmp/ddpi.log', `[${new Date().toISOString()}] ${message}\n`);
  };

export interface DdvizClientOptions extends Omit<StdioOptions, 'scriptPath'> {
  scriptPath?: string;
  mcp?: McpClient;
}

/** Both Pi viewers proxy iframe tool calls to the active MCP connection. */
export class DdvizClient extends StdioClient {
  constructor({ scriptPath = DEFAULT_DDVIZ_SCRIPT, mcp, ...options }: DdvizClientOptions = {}) {
    super({ ...options, scriptPath });
    if (mcp) {
      this.setRequestHandler('tools/call', async ({ name, arguments: args }) => {
        options.log?.(`[ddviz] proxying tools/call → ${name}`);
        const result = await mcp.callTool(name, args);
        options.log?.(`[ddviz] tools/call ${name} resolved`);
        return result;
      });
    }
  }
}

export type { DdvizClientStatus, DdvizRequestHandler, Logger, ScreenshotResult } from './stdio/client.js';
