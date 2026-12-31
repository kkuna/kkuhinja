// The part of T3 Code's workflow globals these files use, for the editor and `npm run typecheck`.
// T3 supplies the real ones. `effect` is a development dependency only: workflow files never import it.
import type * as EffectModule from "effect/Effect";
import type * as OptionModule from "effect/Option";
import type * as SchemaModule from "effect/Schema";

type Fx<A, E = never> = EffectModule.Effect<A, E>;
type Codec<A> = SchemaModule.Codec<A, any>;

interface AgentThread {
  readonly threadId: string;
  readonly environment?: string | undefined;
}
interface AgentOptions<A> {
  readonly brief: string;
  readonly returns?: Codec<A>;
  readonly project?: string;
  readonly thread?: AgentThread;
  readonly title?: string;
  readonly model?: { readonly instanceId: string; readonly model: string };
  readonly workspace?:
    | { readonly type: "root" }
    | { readonly type: "existing_worktree"; readonly worktreePath: string }
    | { readonly type: "worktree"; readonly baseRef: string; readonly startFromOrigin?: boolean };
  readonly timeout?: string;
  readonly quiet?: string;
}
interface StopRun {
  readonly _tag: "WorkflowStop";
}
interface Entry<A> {
  readonly get: Fx<OptionModule.Option<A>, Error>;
  readonly set: (value: A) => Fx<void, Error>;
  readonly delete: Fx<void, Error>;
}
interface Trigger<Payload> {
  readonly fires?: (value: Payload) => void;
}
interface Tick {
  readonly scheduledAt: string;
}

interface AgentCall {
  <A = string>(name: string, options: AgentOptions<A>): Fx<{ readonly value: A; readonly thread: AgentThread }>;
  /** Gives a failure back as data, where the plain call pauses the run. It has no thread when none was started. */
  try<A = string>(
    name: string,
    options: AgentOptions<A>,
  ): Fx<{ readonly outcome: "done"; readonly value: A; readonly thread: AgentThread } | { readonly outcome: "failed"; readonly reason: string; readonly thread?: AgentThread }>;
}

interface T3Api {
  workflow<P>(
    name: string,
    options: { readonly version: number; readonly payload: Codec<P>; readonly triggers?: readonly Trigger<P>[]; readonly concurrency?: number },
    body: (payload: P, run: { readonly id: string }) => Fx<unknown, StopRun>,
  ): unknown;
  step<A, E>(name: string, options: { readonly returns: Codec<A> }, code: Fx<A, E>): Fx<A>;
  readonly agent: AgentCall;
  ask<const Choices extends readonly string[]>(
    name: string,
    options: { readonly title: string; readonly choices: Choices; readonly data?: unknown; readonly timeout?: string },
  ): Fx<OptionModule.Option<{ readonly choice: Choices[number]; readonly reason?: string }>>;
  title(text: string): Fx<void>;
  stop(reason: string): Fx<never, StopRun>;
  skip(reason: string): Fx<never, StopRun>;
  daily(time: string, options?: { readonly weekdays?: readonly number[] }): Trigger<Tick>;
  readonly store: { entry<A>(key: string, schema: Codec<A>): Entry<A> };
  readonly Tick: Codec<Tick>;
}

declare global {
  const T3: T3Api;
  const Effect: typeof EffectModule;
  const Option: typeof OptionModule;
  const Schema: typeof SchemaModule;
}
