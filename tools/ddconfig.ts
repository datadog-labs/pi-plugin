// Unless explicitly stated otherwise all files in this repository are licensed under the Apache-2.0 License.
// This product includes software developed at Datadog (https://www.datadoghq.com/) Copyright 2026 Datadog, Inc.

import { defineTool, type AgentToolResult } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { profileLabel, type Profile } from '../config.js';
import { errorMessage, SignInRequired, IdentityMismatch } from '../connection-errors.js';
import type { ToolDeps } from './types.js';

const savedConnectionSchema = Type.Object({
  profileId: Type.String(),
  label: Type.String(),
  domain: Type.String(),
  orgUuid: Type.Optional(Type.String()),
  selected: Type.Boolean(),
});

const ddconfigOutputSchema = Type.Object({
  state: Type.String(),
  profile: Type.Optional(
    Type.Object({
      profileId: Type.String(),
      label: Type.String(),
      domain: Type.String(),
      orgUuid: Type.Optional(Type.String()),
      auth: Type.Union([Type.Literal('oauth'), Type.Literal('environment')]),
      verified: Type.Boolean(),
      toolsets: Type.String(),
      scope: Type.Union([Type.Literal('project'), Type.Literal('profile')]),
    }),
  ),
  savedConnections: Type.Array(savedConnectionSchema),
  error: Type.Optional(Type.String()),
});

const savedConnections = (profiles: Profile[], selectedId?: string): string[] =>
  profiles.length === 0
    ? []
    : [
        'Saved connections:',
        ...profiles.map(
          (entry) =>
            `- ${profileLabel(entry)} · ${entry.domain} · profileId ${entry.id}${entry.id === selectedId ? ' (selected)' : ''}`,
        ),
      ];

const savedConnectionsData = (profiles: Profile[], selectedId?: string) =>
  profiles.map((entry) => ({
    profileId: entry.id,
    label: profileLabel(entry),
    domain: entry.domain,
    ...(entry.identity?.orgUuid ? { orgUuid: entry.identity.orgUuid } : {}),
    selected: entry.id === selectedId,
  }));

export const createDdconfig = ({ connections }: ToolDeps, onChanged?: () => void) =>
  defineTool({
    name: 'ddconfig',
    label: 'Datadog Connection',
    // A switch replaces the shared client, so it mustn't race sibling datadog calls or another switch.
    executionMode: 'sequential',
    description:
      'Show the selected Datadog organization and saved connections, check connectivity, or switch this session to another saved connection (action "switch" with its profileId). Switch only when the user\'s request targets another organization. Never starts browser login; ask the user to open /datadog to sign in or add an organization.',
    parameters: Type.Object({
      action: Type.Optional(Type.Union([Type.Literal('status'), Type.Literal('check'), Type.Literal('switch')])),
      profileId: Type.Optional(Type.String({ description: 'Saved connection ID to switch to (from status).' })),
    }),
    outputSchema: ddconfigOutputSchema,
    async execute(_id, params, signal): Promise<AgentToolResult<{ state: string; profileId?: string }>> {
      const bounded = () =>
        signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
      try {
        if (params.action === 'switch') {
          if (!params.profileId) {
            const msg = 'Provide the profileId of a saved connection to switch to.';
            return {
              content: [{ type: 'text' as const, text: msg }],
              structuredContent: { state: 'bad-input', savedConnections: [], error: msg },
              details: { state: 'bad-input' },
            };
          }
          if (connections.selection !== params.profileId) {
            await connections.select(params.profileId, bounded());
            onChanged?.();
          }
        }
        let selected = await connections.current();
        if (!selected) {
          const { profiles } = await connections.store.read();
          const text = [
            'No Datadog organization selected.',
            ...savedConnections(profiles),
            'Open /datadog to connect.',
          ].join('\n');
          return {
            content: [{ type: 'text' as const, text }],
            structuredContent: { state: 'not-connected', savedConnections: savedConnectionsData(profiles) },
            details: { state: 'not-connected' },
          };
        }
        if (params.action === 'check') selected = await connections.check(bounded());
        const { profile, toolsets, scope } = selected;
        const registry = await connections.store.read();
        const status = connections.isVerified ? 'Verified in this session' : 'Saved; not checked in this session';
        const text = [
          `Datadog: ${profileLabel(profile)}`,
          `Domain: ${profile.domain}`,
          `Status: ${status}`,
          `Organization UUID: ${profile.identity?.orgUuid ?? '(not verified yet)'}`,
          `Auth: ${profile.auth.kind === 'oauth' ? 'OAuth' : 'Token or keys from environment'}`,
          `Toolsets (${scope}): ${toolsets || '(server defaults)'}`,
          ...savedConnections(registry.profiles, profile.id),
          'Open /datadog to sign in or manage connections.',
        ].join('\n');
        return {
          content: [{ type: 'text' as const, text }],
          structuredContent: {
            state: 'status',
            profile: {
              profileId: profile.id,
              label: profileLabel(profile),
              domain: profile.domain,
              ...(profile.identity?.orgUuid ? { orgUuid: profile.identity.orgUuid } : {}),
              auth: profile.auth.kind,
              verified: connections.isVerified,
              toolsets,
              scope,
            },
            savedConnections: savedConnectionsData(registry.profiles, profile.id),
          },
          details: { state: 'status', profileId: profile.id },
        };
      } catch (error) {
        const message = errorMessage(error);
        const state =
          error instanceof SignInRequired
            ? 'sign-in-required'
            : error instanceof IdentityMismatch
              ? 'identity-mismatch'
              : 'error';
        return {
          content: [{ type: 'text' as const, text: message }],
          structuredContent: { state, savedConnections: [], error: message },
          isError: true,
          details: { state },
        };
      }
    },
  });
