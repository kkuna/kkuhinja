// Runs an agent, and has another model take over when its subscription runs out.
import { usedUp } from "./usage.ts";

const { step, agent } = T3;

export interface Who {
  readonly instanceId: string;
  readonly model: string;
}
type Thread = { readonly threadId: string };
/** Null stands for the project's default model. */
export type Models = readonly (Who | null)[];

const same = (a: Who | null, b: Who | null): boolean => a?.instanceId === b?.instanceId && a?.model === b?.model;

/** Who may do the work, in order. */
export const modelsOf = (first: Who | undefined, fallback: readonly Who[] = []): Models =>
  [first ?? null, ...fallback].filter((who, index, all) => all.findIndex((other) => same(other, who)) === index);

/**
 * Who may review what `builder` built: the named reviewer, then the others, the builder's own model
 * last, since another one sees other things.
 */
export const reviewersOf = (reviewer: Who | undefined, models: Models, builder: Who | null): Models => {
  const others = [...models.filter((who) => !same(who, builder)), ...models.filter((who) => same(who, builder))];
  return reviewer ? [reviewer, ...others.filter((who) => !same(who, reviewer))] : others;
};

/** Those whose subscription is not known to be used up, and why the others are left out. */
export const available = (name: string, models: Models) =>
  Effect.gen(function* () {
    const instances = models.flatMap((who) => (who ? [who.instanceId] : []));
    const out = yield* step(
      name,
      { returns: Schema.Array(Schema.Struct({ instance: Schema.String, why: Schema.String })) },
      Effect.promise(() => usedUp(instances)),
    );
    return { models: models.filter((who) => !out.some((entry) => entry.instance === who?.instanceId)), why: out.map((entry) => entry.why) };
  });

/** How the providers word it. T3 passes their message on as the reason. */
const LIMIT = /usage limit|rate limit|quota|hit your limit|limit reached|out of credits|insufficient credits/i;

/** Whether a failure came from the subscription and not from the work. */
const ranOut = (name: string, who: Who | null, reason: string) =>
  LIMIT.test(reason) ? Effect.succeed(true) : Effect.map(available(name, [who]), (left) => left.models.length === 0);

/**
 * Starts an agent with the first of `models` that has something left, and goes on to the next one
 * when it runs out. Any other failure, or nobody left, pauses the run, so that a person can resume it.
 */
export const start = Effect.fn(function* <A>(name: string, models: Models, options: (who: { readonly model?: Who }) => Parameters<typeof agent<A>>[1]) {
  const left = models.length > 1 ? (yield* available(`${name}-limits`, models)).models : models;
  const order = left.length > 0 ? left : models;
  let who: Who | null = order[0] ?? null;
  for (const [index, next] of order.entries()) {
    who = next;
    const at = index === 0 ? name : `${name}-model-${index + 1}`;
    const tried = yield* agent.try<A>(at, options(who ? { model: who } : {}));
    if (tried.outcome === "done") return { value: tried.value, thread: tried.thread, who };
    if (!(yield* ranOut(`${at}-limit`, who, tried.reason))) break;
  }
  const done = yield* agent<A>(`${name}-again`, options(who ? { model: who } : {}));
  return { value: done.value, thread: done.thread, who };
});

/** Goes on in a thread. When its model has run out, `handover` starts another one on the same work. */
export const goOn = Effect.fn(function* <A>(
  name: string,
  from: { readonly thread: Thread; readonly who: Who | null },
  models: Models,
  options: Parameters<typeof agent<A>>[1],
  handover: (who: { readonly model?: Who }) => Parameters<typeof agent<A>>[1],
) {
  const { thread, who } = from;
  const tried = yield* agent.try<A>(name, { ...options, thread });
  if (tried.outcome === "done") return { value: tried.value, thread: tried.thread, who };
  const others = models.filter((other) => !same(other, who));
  if (others.length > 0 && (yield* ranOut(`${name}-limit`, who, tried.reason))) return yield* start(`${name}-handover`, others, handover);
  const done = yield* agent<A>(`${name}-again`, { ...options, thread });
  return { value: done.value, thread: done.thread, who };
});
