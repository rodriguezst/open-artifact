/**
 * The Type API client: what a type server started by the daemon calls back
 * (`/api/open-artifact.type.*`, Bearer `OPEN_ARTIFACT_TYPE_TOKEN`).
 *
 * It reads `OPEN_ARTIFACT_DAEMON_URL` and `OPEN_ARTIFACT_TYPE_TOKEN`. A server without them
 * (started by hand, or remote) gets a client whose calls fail with
 * `no_daemon`; its pages simply cannot wake the agent.
 */

import {
  OpenArtifactError,
  SAMPLE_STREAM_CONTENT_TYPE,
  TYPE_API_ROUTES,
  readSse,
  type SampleLimits,
  type TypeApiArtifact,
  type TypeApiEvent,
  type TypeApiPresence,
  type TypeApiSampleLimitsQuery,
  type TypeApiSampleRequest,
  type TypeApiSampleToolRequest,
  type TypeApiTask,
  type TypeApiTouch,
  type TypeApiWakeRequest,
  type TypeApiWakeResult,
  type TypeServerEnv,
} from '@open-artifact/protocol';
import type {
  FrameMcpState,
  PageMcpListResult,
  PageMcpToolDescription,
  PageMcpToolResult,
  TypeApiMcpCallRequest,
  TypeApiMcpPageCallRequest,
  TypeApiMcpPageDescribeRequest,
  TypeApiMcpPageToolsRequest,
  TypeApiMcpToolsResponse,
} from '@open-artifact/protocol/page-mcp';

/** The `OPEN_ARTIFACT_*` variable names of {@link TypeServerEnv}. */
const ENV_KEYS = ['OPEN_ARTIFACT_PROTOCOL', 'OPEN_ARTIFACT_TYPE', 'OPEN_ARTIFACT_TYPE_DIR', 'OPEN_ARTIFACT_PORT', 'OPEN_ARTIFACT_SECRET', 'OPEN_ARTIFACT_DAEMON_URL', 'OPEN_ARTIFACT_TYPE_TOKEN', 'OPEN_ARTIFACT_STATE_DIR', 'OPEN_ARTIFACT_PUBLIC_URL_TEMPLATE'] as const;

/**
 * The `OPEN_ARTIFACT_*` variables the daemon passed, without empty ones. Every field is
 * missing when the server was started by hand.
 */
export function typeServerEnv(env: NodeJS.ProcessEnv = process.env): Partial<TypeServerEnv> {
  const out: Partial<TypeServerEnv> = {};
  for (const key of ENV_KEYS) {
    const value = env[key];
    if (value) out[key] = value;
  }
  return out;
}

/** A Type API route name. */
export type TypeApiRoute = (typeof TYPE_API_ROUTES)[keyof typeof TYPE_API_ROUTES];

/** Options of {@link TypeApi}. `null` means "none"; `undefined` reads the environment. */
export interface TypeApiOptions {
  /** Base URL of the daemon (default `OPEN_ARTIFACT_DAEMON_URL`). */
  url?: string | null;
  /** Bearer token of the Type API (default `OPEN_ARTIFACT_TYPE_TOKEN`). */
  token?: string | null;
  /** Per-request timeout, ms. Default 15 s. */
  timeoutMs?: number;
}

/** What {@link TypeApi.wake} hands to the owner's session. */
export type TypeApiWakeBody = Omit<TypeApiWakeRequest, 'id'>;

/**
 * The part of the Type API a type server calls back: what an embedder (a cloud host running the type server in its
 * own process) implements in place of a daemon.
 */
export type TypeApiLike = Pick<TypeApi, 'wake' | 'presence' | 'touch'> & Partial<Pick<TypeApi, 'quiet'>>;

/** A failed `type.mcp.call`: the connector's code, and whether trying again may help. */
export class TypeApiMcpError extends OpenArtifactError {
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable: boolean, status?: number) {
    super(code, message, status === undefined ? {} : { status });
    this.retryable = retryable;
  }
}

/** The Type API client. */
export class TypeApi {
  /** Base URL of the daemon without a trailing slash, or `null` when standalone. */
  readonly url: string | null;
  /** Bearer token, or `null` when standalone. */
  readonly token: string | null;
  /** Per-request timeout, ms. */
  readonly timeoutMs: number;

  /** Reads the daemon address and token from `options`, else from the environment. */
  constructor(options: TypeApiOptions = {}) {
    const url = options.url === undefined ? process.env.OPEN_ARTIFACT_DAEMON_URL : options.url;
    const token = options.token === undefined ? process.env.OPEN_ARTIFACT_TYPE_TOKEN : options.token;
    this.url = url ? url.replace(/\/+$/, '') : null;
    this.token = token || null;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  /** True when the server was started by a daemon and can call it. */
  get available(): boolean {
    return !!(this.url && this.token);
  }

  /**
   * Calls `open-artifact.type.<name>`: `GET` with `query`, or `POST` with `body`.
   * Throws an {@link OpenArtifactError} (`no_daemon`, `daemon_failed`, or the daemon's
   * own code) on failure.
   */
  async call<T>(name: TypeApiRoute, init: { query?: Record<string, string | number>; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
    if (!this.available) {
      throw new OpenArtifactError('no_daemon', 'This server was not started by an Open Artifact daemon (no OPEN_ARTIFACT_DAEMON_URL / OPEN_ARTIFACT_TYPE_TOKEN).');
    }
    const url = new URL(`${this.url}/api/open-artifact.type.${name}`);
    for (const [key, value] of Object.entries(init.query ?? {})) url.searchParams.set(key, String(value));
    const post = init.body !== undefined;
    let response: Response;
    try {
      response = await fetch(url, {
        method: post ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${this.token}`, ...(post ? { 'content-type': 'application/json' } : {}) },
        ...(post ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(init.timeoutMs ?? this.timeoutMs),
      });
    } catch (error) {
      throw new OpenArtifactError('daemon_failed', `The Open Artifact daemon did not answer (${error instanceof Error ? error.message : String(error)}).`);
    }
    const out = (await response.json().catch(() => ({}))) as { code?: unknown; message?: unknown; fix?: unknown };
    if (!response.ok) {
      throw new OpenArtifactError(
        typeof out.code === 'string' ? out.code : 'daemon_failed',
        typeof out.message === 'string' ? out.message : `open-artifact.type.${name}: HTTP ${response.status}`,
        typeof out.fix === 'string' ? { fix: out.fix } : {},
      );
    }
    return out as T;
  }

  /** The daemon's record of an artifact. */
  artifact(id: string): Promise<TypeApiArtifact> {
    return this.call<TypeApiArtifact>(TYPE_API_ROUTES.artifact, { query: { id } });
  }

  /** Hands comment threads and page requests to the owner's session. */
  wake(id: string, { threads, requests, stage }: TypeApiWakeBody = {}): Promise<TypeApiWakeResult> {
    const body: TypeApiWakeRequest = { id, ...(threads ? { threads } : {}), ...(requests ? { requests } : {}), ...(stage ? { stage: true } : {}) };
    return this.call<TypeApiWakeResult>(TYPE_API_ROUTES.wake, { body });
  }

  /** Reports that the agent's work on the artifact stopped: nothing was written to it for a while. */
  quiet(id: string): Promise<unknown> {
    return this.call(TYPE_API_ROUTES.quiet, { body: { id } });
  }

  /** Whether an agent is there to receive, and whether it is busy. */
  presence(id: string): Promise<TypeApiPresence> {
    return this.call<TypeApiPresence>(TYPE_API_ROUTES.presence, { query: { id } });
  }

  /** Reports a write: `author` is a viewer name, `guest:<name>` or `agent`. */
  touch(id: string, { author, paths, title }: Omit<TypeApiTouch, 'id'>): Promise<unknown> {
    const body: TypeApiTouch = { id, author, paths, ...(title ? { title } : {}) };
    return this.call(TYPE_API_ROUTES.touch, { body });
  }

  /** Reports that the owner's view context of an artifact changed (`at`: when, ISO); the daemon tells adapters. */
  context(id: string, at: string): Promise<unknown> {
    return this.call(TYPE_API_ROUTES.context, { body: { id, at } });
  }

  /** Reports progress or the end of a long action. */
  task(task: string, report: Omit<TypeApiTask, 'task'> = {}): Promise<unknown> {
    const body: TypeApiTask = { task, ...report };
    return this.call(TYPE_API_ROUTES.task, { body });
  }

  /**
   * Starts one `sample` call (`open-artifact.type.sample`): resolves with the answer's NDJSON body (one
   * `SampleStreamEvent` per line, open until `done` or `error`) once the daemon answered 200. No timeout of its own:
   * the daemon ends an over-long call; aborting `signal` cancels it. Throws an {@link OpenArtifactError} when the call
   * could not be started (`no_daemon`, `daemon_failed`, or the daemon's own code).
   */
  async sampleStream(body: TypeApiSampleRequest, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    if (!this.available) throw new OpenArtifactError('no_daemon', 'This server was not started by an Open Artifact daemon.');
    let response: Response;
    try {
      response = await fetch(`${this.url}/api/open-artifact.type.${TYPE_API_ROUTES.sample}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', accept: SAMPLE_STREAM_CONTENT_TYPE },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      throw new OpenArtifactError('daemon_failed', `The Open Artifact daemon did not answer (${error instanceof Error ? error.message : String(error)}).`);
    }
    if (!response.ok || !response.body) {
      const out = (await response.json().catch(() => ({}))) as { code?: unknown; message?: unknown };
      throw new OpenArtifactError(
        typeof out.code === 'string' ? out.code : 'daemon_failed',
        typeof out.message === 'string' ? out.message : `open-artifact.type.${TYPE_API_ROUTES.sample}: HTTP ${response.status}`,
      );
    }
    const reader = response.body.getReader();
    return (async function* chunks(): AsyncGenerator<Uint8Array> {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          yield value;
        }
      } finally {
        // Ended early (the relay stopped after the last event, or the inner shell went away): drop the rest.
        reader.cancel().catch(() => {});
      }
    })();
  }

  /** Hands back one round's tool results of a running `sample` call. */
  sampleTool(body: TypeApiSampleToolRequest): Promise<unknown> {
    return this.call(TYPE_API_ROUTES.sampleTool, { body });
  }

  /** A view's `sample` limits. */
  sampleLimits(query: TypeApiSampleLimitsQuery): Promise<SampleLimits> {
    return this.call<SampleLimits>(TYPE_API_ROUTES.sampleLimits, { query: { ...query } });
  }

  /** The daemon's connectors and their tools (all, or `server`), for this type's own editor. */
  mcpTools(server?: string): Promise<TypeApiMcpToolsResponse> {
    return this.call<TypeApiMcpToolsResponse>(TYPE_API_ROUTES.mcpTools, { ...(server === undefined ? {} : { query: { server } }), timeoutMs: 60_000 });
  }

  /**
   * One tool call of this type's own editor on the daemon's connectors. Rejects with an {@link OpenArtifactError}
   * ({@link TypeApiMcpError}) whose `code` is the connector's (`server_not_connected`, `needs_reauth`,
   * `upstream_error`, ...). Aborting `signal` cancels it on the connector.
   */
  async mcpCall(body: TypeApiMcpCallRequest, signal?: AbortSignal): Promise<PageMcpToolResult> {
    if (!this.available) throw new OpenArtifactError('no_daemon', 'This server was not started by an Open Artifact daemon.');
    let response: Response;
    try {
      response = await fetch(`${this.url}/api/open-artifact.type.${TYPE_API_ROUTES.mcpCall}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new OpenArtifactError('daemon_failed', `The Open Artifact daemon did not answer (${error instanceof Error ? error.message : String(error)}).`);
    }
    const out = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      throw new TypeApiMcpError(
        typeof out.code === 'string' ? out.code : 'daemon_failed',
        typeof out.message === 'string' ? out.message : `open-artifact.type.${TYPE_API_ROUTES.mcpCall}: HTTP ${response.status}`,
        out.retryable === true,
        response.status,
      );
    }
    return out as unknown as PageMcpToolResult;
  }

  /**
   * A page's `mcp` call, as the daemon answers it: NDJSON `McpStreamEvent`s (page-mcp.ts) until `done` or `error`.
   * Aborting `signal` cancels the call.
   */
  async mcpPageStream(body: TypeApiMcpPageCallRequest, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
    if (!this.available) throw new OpenArtifactError('no_daemon', 'This server was not started by an Open Artifact daemon.');
    let response: Response;
    try {
      response = await fetch(`${this.url}/api/open-artifact.type.${TYPE_API_ROUTES.mcpPageCall}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', accept: SAMPLE_STREAM_CONTENT_TYPE },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      throw new OpenArtifactError('daemon_failed', `The Open Artifact daemon did not answer (${error instanceof Error ? error.message : String(error)}).`);
    }
    if (!response.ok || !response.body) {
      const out = (await response.json().catch(() => ({}))) as { code?: unknown; message?: unknown };
      throw new OpenArtifactError(typeof out.code === 'string' ? out.code : 'daemon_failed', typeof out.message === 'string' ? out.message : `open-artifact.type.${TYPE_API_ROUTES.mcpPageCall}: HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    return (async function* chunks(): AsyncGenerator<Uint8Array> {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          yield value;
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    })();
  }

  /** A page's `mcp.listTools`: its declared connectors and tools, as much as the person allowed it to see. */
  mcpPageTools(body: TypeApiMcpPageToolsRequest): Promise<PageMcpListResult> {
    return this.call<PageMcpListResult>(TYPE_API_ROUTES.mcpPageTools, { body, timeoutMs: 60_000 });
  }

  /** A page's `mcp.describeTool`. */
  mcpPageDescribe(body: TypeApiMcpPageDescribeRequest): Promise<PageMcpToolDescription> {
    return this.call<PageMcpToolDescription>(TYPE_API_ROUTES.mcpPageDescribe, { body, timeoutMs: 60_000 });
  }

  /** Whether each declared connector of a page is allowed (`permissions.state("mcp:<server>")`), never asking. */
  mcpPageState(id: string, view: string): Promise<FrameMcpState> {
    return this.call<FrameMcpState>(TYPE_API_ROUTES.mcpPageState, { query: { id, view } });
  }

  /** Whether the person's grants already cover artifact `id`'s `sample` calls (no consent dialog would open). */
  sampleState(id: string): Promise<{ state: 'granted' | 'denied' | 'none' }> {
    return this.call(TYPE_API_ROUTES.sampleState, { query: { id } });
  }

  /**
   * Follows presence and artifact events of some artifacts (server-sent
   * events). Calls `onEvent` for each one and reconnects after a drop until
   * the returned function is called. Does nothing when standalone.
   */
  events(ids: string[], onEvent: (event: TypeApiEvent) => void): () => void {
    let stopped = false;
    let controller: AbortController | null = null;
    const run = async (): Promise<void> => {
      while (!stopped) {
        controller = new AbortController();
        try {
          const url = `${this.url}/api/open-artifact.type.${TYPE_API_ROUTES.events}?ids=${encodeURIComponent(ids.join(','))}`;
          const response = await fetch(url, { headers: { authorization: `Bearer ${this.token}` }, signal: controller.signal });
          if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
          for await (const { data } of readSse(response.body)) {
            if (!data) continue;
            try {
              onEvent(JSON.parse(data) as TypeApiEvent);
            } catch {
              // A listener's error is its own.
            }
          }
        } catch {
          // Dropped or refused: try again.
        }
        if (!stopped) await new Promise<void>((done) => setTimeout(done, 2000).unref());
      }
    };
    if (this.available) void run();
    return () => {
      stopped = true;
      controller?.abort();
    };
  }
}
