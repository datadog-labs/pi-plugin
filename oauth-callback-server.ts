// Unless explicitly stated otherwise all files in this repository are licensed under the Apache-2.0 License.
// This product includes software developed at Datadog (https://www.datadoghq.com/) Copyright 2026 Datadog, Inc.

import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AuthorizationAttempt } from './oauth-provider.js';

export type LoginCallback = AuthorizationAttempt & {
  code: Promise<string>;
  submitRedirectUrl(raw: string): void;
  close(): Promise<void>;
};

export type ParsedRedirect = { kind: 'code'; code: string } | { kind: 'declined'; message: string };

export const DEFAULT_CALLBACK_PORT = 19876;

export const callbackPort = (): number => {
  const raw = process.env.DD_OAUTH_CALLBACK_PORT;
  const port = raw === undefined ? DEFAULT_CALLBACK_PORT : Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid DD_OAUTH_CALLBACK_PORT.');
  return port;
};

export const parseRedirectUrl = (raw: string, expectedRedirectUrl: string, expectedState: string): ParsedRedirect => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('Paste the full redirect URL from your browser address bar.');
  }
  const expected = new URL(expectedRedirectUrl);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
    throw new Error('That redirect URL does not match this sign-in attempt.');
  }
  if (url.searchParams.get('state') !== expectedState) {
    throw new Error('That redirect URL belongs to a different sign-in attempt.');
  }
  if (url.searchParams.has('error')) {
    const description = url.searchParams.get('error_description');
    return {
      kind: 'declined',
      message: description
        ? `Datadog authorization was declined: ${description}`
        : 'Datadog authorization was declined.',
    };
  }
  const code = url.searchParams.get('code');
  if (!code) {
    throw new Error('That redirect URL does not contain an authorization code.');
  }
  return { kind: 'code', code };
};

const listenLoopback = (server: Server, port: number): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });

// Bind before opening a browser, and own all resources for exactly one attempt.
// Default port 19876 falls back to an ephemeral port on EADDRINUSE unless the
// caller or DD_OAUTH_CALLBACK_PORT pinned a specific port.
export const startLoginCallback = async (
  signal: AbortSignal | undefined,
  port: number | undefined,
  launchBrowser: (url: string) => unknown,
  options?: { fallbackToEphemeral?: boolean },
): Promise<LoginCallback> => {
  signal?.throwIfAborted();
  const targetPort = port ?? callbackPort();
  const allowFallback =
    options?.fallbackToEphemeral ?? (port === undefined && process.env.DD_OAUTH_CALLBACK_PORT === undefined);
  const cancellation = new AbortController();
  signal = AbortSignal.any([cancellation.signal, ...(signal ? [signal] : [])]);
  let timedOut = false;
  const state = randomBytes(32).toString('hex');
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // The browser might fail or the attempt might abort before anyone awaits code.
  void code.catch(() => undefined);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method !== 'GET' || url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    if (url.searchParams.get('state') !== state) {
      res.writeHead(400).end('Invalid OAuth state.');
      return;
    }
    if (url.searchParams.has('error')) {
      res.writeHead(400).end('Datadog sign-in was not completed. Return to Pi.');
      rejectCode(new Error('Datadog authorization was declined.'));
      return;
    }
    const value = url.searchParams.get('code');
    if (!value) {
      res.writeHead(400).end('Missing authorization code.');
      return;
    }
    res
      .writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
      .end('Authorization received. Return to Pi to finish verifying your organization.');
    resolveCode(value);
  });
  try {
    await listenLoopback(server, targetPort);
  } catch (error) {
    const errCode = (error as NodeJS.ErrnoException).code;
    if (errCode !== 'EADDRINUSE' || !allowFallback || targetPort === 0) throw error;
    await listenLoopback(server, 0);
  }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Datadog callback did not bind.');
  const redirectUrl = `http://localhost:${address.port}/callback`;
  const abort = () => {
    rejectCode(
      new Error(timedOut ? 'Datadog sign-in timed out. Open /datadog to try again.' : 'Datadog sign-in cancelled.'),
    );
    server.closeAllConnections();
    server.close();
  };
  signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    cancellation.abort();
  }, 5 * 60_000);
  timeout.unref();
  server.on('error', rejectCode);
  if (signal.aborted) abort();
  return {
    state,
    signal,
    code,
    redirectUrl,
    async open(url) {
      signal.throwIfAborted();
      await launchBrowser(url.toString());
    },
    submitRedirectUrl(raw) {
      signal.throwIfAborted();
      const parsed = parseRedirectUrl(raw, redirectUrl, state);
      if (parsed.kind === 'declined') {
        rejectCode(new Error(parsed.message));
        return;
      }
      resolveCode(parsed.code);
    },
    async close() {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      cancellation.abort();
      rejectCode(new Error('Datadog login attempt closed.'));
      server.closeAllConnections();
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          }),
        );
    },
  };
};
