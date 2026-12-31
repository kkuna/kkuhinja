// Runs an agent, and has another model take over when its subscription runs out.
import { t3, usedUp } from "./usage.ts";

const { step, agent, ask, stop } = T3;

export interface Who {
  readonly instanceId: string;
  readonly model: string;
}
type Thread = { readonly threadId: string };
/** Null stands for the project's default model. */
export type Models = readonly (Who | null)[];
type Options<A> = Parameters<typeof agent<A>>[1];

const same = (a: Who | null, b: Who | null): boolean => a?.instanceId === b?.instanceId && a?.model === b?.model;
const among = (all: Models, who: Who | null): boolean => all.some((other) => same(other, who));
export const namesOf = (all: Models): string => all.map((who) => who?.model ?? "the project's default model").join(", ");

/** Who may do the work, in order. */
export const modelsOf = (first: Who | undefined, fallback: readonly Who[] = []): Models =>
  [first ?? null, ...fallback].filter((who, index, all) => all.findIndex((other) => same(other, who)) === index);

/**
 * Who may review what `builders` built: the named reviewer, then the others. Whoever had a hand in
 * the work comes last, even when named, since another model sees other things.
 */
export const reviewersOf = (reviewer: Who | undefined, models: Models, builders: Models): Models => {
  const all = reviewer ? [reviewer, ...models.filter((who) => !same(who, reviewer))] : models;
  return [...all.filter((who) => !among(builders, who)), ...all.filter((who) => among(builders, who))];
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

/** How T3 begins the reason when a turn failed by itself. A person's stop or a timeout reads otherwise. */
const FAILED = /^the agent(?:'s turn was cut short| could not be started):/;
/** Then the agent may still be at work, so nobody else may touch its files. */
const STILL_RUNNING = /could not be stopped/;
/** How the providers word a used-up subscription. */
const LIMIT =
  /\b(?:hit|reached) your (?![^\n\u00B7]*\bcontext\b)[^\n\u00B7]*\blimit\b|\b(?:usage|rate|session|weekly|hour)[ _-]?limit|\btoo[ _]many[ _]requests\b|\busage exceeded\b|(?<![a-z]|disk[ _])quota(?![a-z])|\bfree messages\b|\bout of (?:extra |your )?(?:usage|credits)\b|\binsufficient credits\b/i;

/** Whether a failure came from the subscription and not from the work. */
const ranOut = (name: string, who: Who | null, reason: string) => {
  if (!FAILED.test(reason) || STILL_RUNNING.test(reason)) return Effect.succeed(false);
  return LIMIT.test(reason) ? Effect.succeed(true) : Effect.map(available(name, [who]), (left) => left.models.length === 0);
};

/** The worktree a thread works in, null when it never got one. A failure to read it pauses the run: the work in it must not be passed over. */
export const placeOf = (name: string, thread: Thread) =>
  step(
    name,
    { returns: Schema.NullOr(Schema.String) },
    Effect.tryPromise({
      try: async () => {
        const found = (await t3(["thread", "show", thread.threadId, "--json"]))?.thread;
        if (!found) throw new Error(`could not read thread ${thread.threadId}`);
        return (found.worktreePath ?? null) as string | null;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );

const AGAIN = "Try again";
const LEAVE = "Leave it";
const GO_ON = "You were cut off before you were done. Look at what is there already, finish what you were asked to do, and return the result.";

/** What the next model is started with. `left` is the last thread that worked on it, if one did. */
type TakeOver<A> = (who: { readonly model?: Who }, left: Thread | null, name: string) => ReturnType<typeof Effect.succeed<Options<A>>>;
export interface More {
  /** The worktree the work is in, where that is known. */
  readonly place?: string;
  /** Says why the work may not go on any more, else null. Asked after a person's answer, which can come days later. */
  readonly refuse?: (name: string) => ReturnType<typeof Effect.succeed<string | null>>;
}
const modelOf = (who: Who | null): { readonly model?: Who } => (who ? { model: who } : {});

/**
 * Runs an agent until it is done. When its subscription runs out the next model takes over. After
 * any other failure, or with nobody left, a person says whether to go on: the agent may have been
 * stopped on purpose. It then goes on in its own thread, never beside it.
 */
const run = Effect.fn(function* <A>(name: string, models: Models, first: Who | null, begin: Options<A>, takeOver: TakeOver<A>, more: More = {}) {
  let who = first;
  let options = begin;
  let own: Thread | null = begin.thread ?? null;
  let last = own;
  let others = models.filter((other) => !same(other, who));
  const by: (Who | null)[] = [];
  for (let attempt = 1; ; attempt++) {
    const at = attempt === 1 ? name : `${name}-${attempt}`;
    const tried = yield* agent.try<A>(at, options);
    if (tried.thread) {
      own = last = tried.thread;
      if (!among(by, who)) by.push(who);
    }
    if (tried.outcome === "done") return { value: tried.value, thread: tried.thread, who, by: by as Models };
    if (others.length > 0 && (yield* ranOut(`${at}-limit`, who, tried.reason))) {
      const next = (yield* available(`${at}-others`, others)).models[0];
      if (next !== undefined) {
        who = next;
        others = others.filter((other) => !same(other, next));
        options = yield* takeOver(modelOf(who), last, at);
        own = null;
        continue;
      }
    }
    const where = `${more.place ? `, in ${more.place}` : ""}${last ? `, in thread ${last.threadId}` : ""}`;
    const answer = yield* ask(`${at}-failed`, {
      title: `An agent stopped before it was done (${at}). Try again?`,
      choices: [AGAIN, LEAVE],
      data: { why: tried.reason, model: namesOf([who]), thread: last?.threadId ?? null, worktree: more.place ?? null },
      timeout: "7 days",
    });
    if (Option.isNone(answer) || answer.value.choice === LEAVE) return yield* stop(`${at} was not done${where}: ${tried.reason}`);
    const refused = more.refuse ? yield* more.refuse(at) : null;
    if (refused !== null) return yield* stop(`${at} was not done${where}: ${refused}`);
    // By now a subscription may have been renewed.
    others = models.filter((other) => !same(other, who));
    const said = answer.value.reason ? `\n\nThe person who asked for this says: ${answer.value.reason}` : "";
    if (!own) options = { ...options, brief: `${options.brief}${said}` };
    else {
      const { returns, timeout, quiet } = options;
      // A thread that was being continued may not have got its message.
      const brief = begin.thread && own.threadId === begin.thread.threadId ? `${GO_ON}\n\n${begin.brief}` : GO_ON;
      options = { brief: `${brief}${said}`, thread: own, ...(returns ? { returns } : {}), ...(timeout ? { timeout } : {}), ...(quiet ? { quiet } : {}) };
    }
  }
});

/** Starts an agent with the first of `models` that has something left. Without `takeOver`, the next one starts afresh. */
export const start = Effect.fn(function* <A>(name: string, models: Models, options: (who: { readonly model?: Who }) => Options<A>, takeOver?: TakeOver<A>) {
  const left = models.length > 1 ? (yield* available(`${name}-limits`, models)).models : models;
  const who = left[0] ?? models[0] ?? null;
  return yield* run<A>(name, models, who, options(modelOf(who)), takeOver ?? ((next) => Effect.succeed(options(next))));
});

/** Goes on in a thread. When its model has run out, `handover` starts another one on the same work. */
export const goOn = <A>(
  name: string,
  from: { readonly thread: Thread; readonly who: Who | null },
  models: Models,
  options: Options<A>,
  handover: (who: { readonly model?: Who }) => Options<A>,
  more?: More,
) => run<A>(name, models, from.who, { ...options, thread: from.thread }, (who) => Effect.succeed(handover(who)), more);
