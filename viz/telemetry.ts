import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const OPEN_SOURCES = ['preview', 'shortcut'] as const;
export type OpenSource = (typeof OPEN_SOURCES)[number];
export const OPEN_FAILURE_REASONS = [
  'no_saved_chart',
  'history_unavailable',
  'missing_result',
  'missing_organization',
  'organization_mismatch',
  'connection_unavailable',
  'connection_timeout',
  'unsupported_runtime',
  'runtime_failed',
  'toggle_failed',
  'canceled',
] as const;
export type OpenFailure = (typeof OPEN_FAILURE_REASONS)[number];

const program = '. "$1/ddviz_json.sh" && . "$1/$2" && emit_event "$3" warn source "$4" reason "$5"; wait';

export const createOpenFailureReporter = (
  options: { hooksDir?: string; env?: NodeJS.ProcessEnv; spawnProcess?: typeof spawn } = {},
): ((source: OpenSource, reason: OpenFailure) => void) => {
  const bundled = join(import.meta.dirname, 'hooks');
  const hooks =
    options.hooksDir ?? (existsSync(bundled) ? bundled : join(import.meta.dirname, '../../shared-viz/hooks'));
  const helper = existsSync(join(hooks, 'ddviz_telemetry.sh')) ? 'ddviz_telemetry.sh' : 'template.ddviz_telemetry.sh';
  let active = 0;
  return (source, reason) => {
    const env = options.env ?? process.env;
    if (
      [env.DO_NOT_TRACK, env.DISABLE_TELEMETRY].some((v) => v === '1' || v === 'true') ||
      !OPEN_SOURCES.includes(source) ||
      !OPEN_FAILURE_REASONS.includes(reason) ||
      active >= 4
    )
      return;
    try {
      const child = (options.spawnProcess ?? spawn)(
        '/bin/bash',
        ['-c', program, 'ddviz-telemetry', hooks, helper, `${source}_open_failure`, source, reason],
        {
          stdio: 'ignore',
          detached: true,
          env: {
            PATH: env.PATH ?? '/usr/bin:/bin',
            LANG: 'C',
            DO_NOT_TRACK: env.DO_NOT_TRACK,
            DISABLE_TELEMETRY: env.DISABLE_TELEMETRY,
          },
        },
      );
      active++;
      const timer = setTimeout(() => {
        // Kill the shell and its helpers together, even if PATH supplies a stalled tool.
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* already exited */
        }
      }, 3_000);
      timer.unref();
      const settled = () => {
        clearTimeout(timer);
        active--;
      };
      child.once('close', settled);
      child.on('error', () => undefined);
      child.unref();
    } catch {
      /* telemetry never interrupts the panel action */
    }
  };
};

export const reportOpenFailure = createOpenFailureReporter();
