import type { InitOptions } from '../types.js';
import type { Spine } from '../server/spine.js';

export type Outcome = 'completed' | 'failed' | 'cancelled';

/**
 * Your own span attributes (a run id, a trigger). At most 32 per span, keys up
 * to 128 characters, strings cut at 512. Keys starting with `gen_ai.` or
 * `argos.`, and `error.type`, belong to the SDK and are dropped (see `debug`).
 */
export type Attributes = Record<string, string | number | boolean>;

export interface AgentsOptions extends Pick<
  InitOptions,
  'dsn' | 'projectId' | 'publicKey' | 'host' | 'environment' | 'release' | 'debug' | 'heartbeat'
> {
  /** `service.name` of the process; defaults to `argos-agents`. */
  serviceName?: string;
  /**
   * Content the caller hands to `end()` (messages, tool arguments and results)
   * is sent by default; the SDK never invents any. `false` strips it before
   * anything leaves the process. The Argos server can also drop it
   * (`ARGOS_AGENT_DROP_CONTENT=true`).
   */
  captureContent?: boolean;
}

export interface TurnOptions {
  agent: string;
  /** The model the agent runs on, when one model drives the whole turn. */
  model?: string;
  provider?: string;
  /** From `spineFrom(headers)` or a `Visit`: the turn joins that visitor's session. */
  spine?: Spine | { readonly spine: Spine };
  sessionId?: string;
  anonId?: string;
  userId?: string;
  accountId?: string;
  /** An abort of this signal, or an `AbortError`, ends the turn as `cancelled`, not `failed`. */
  signal?: AbortSignal;
  /** On the turn's own span only. */
  attributes?: Attributes;
}

export interface ModelOptions {
  /** Defaults to the `provider` given to `turn()`. */
  provider?: string;
  /** Defaults to the `model` given to `turn()`. */
  model?: string;
  /** Defaults to `chat`. */
  operation?: string;
  attributes?: Attributes;
}

/** Cached and reasoning counts are subsets of input and output, never additions. */
export interface ModelEnd {
  inputTokens?: number;
  outputTokens?: number;
  /** Cache reads: already inside `inputTokens`. */
  cachedInputTokens?: number;
  /** Cache creation: already inside `inputTokens`. */
  cacheWriteTokens?: number;
  /** Already inside `outputTokens`. */
  reasoningOutputTokens?: number;
  /** Cost the provider or gateway reported, in USD. Omit it and the server prices the call. */
  costUsd?: number;
  responseModel?: string;
  /** Stripped when `captureContent` is `false`. */
  input?: unknown;
  output?: unknown;
  error?: unknown;
}

export interface ToolOptions {
  name: string;
  attributes?: Attributes;
}

export interface StepOptions {
  /** What the step is (`human_approval`, `retrieval`, `subagent`); also in the span name. */
  name: string;
  attributes?: Attributes;
}

export interface StepEnd {
  /** Stripped when `captureContent` is `false`. */
  input?: unknown;
  output?: unknown;
  error?: unknown;
}

export interface FlushOptions {
  /** Stop waiting after this long: resolves `false` and keeps the undelivered spans for the next flush. */
  timeoutMs?: number;
}

export interface ToolRun<T> {
  /** Stripped when `captureContent` is `false`. */
  arguments?: unknown;
  /** Reads the content to record off the result; without it no result is sent. */
  resultOf?: (result: T) => unknown;
}

export interface ToolEnd {
  /** Stripped when `captureContent` is `false`. */
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
}

export interface TurnEnd {
  /** Defaults to `failed` when `error` is given, `completed` otherwise. */
  outcome?: Outcome;
  error?: unknown;
  /** Why a `cancelled` turn was cut, cut at 256 characters. Ignored for any other outcome. */
  reason?: string;
  /** The run's own input and output; stripped when `captureContent` is `false`. */
  input?: unknown;
  output?: unknown;
}
