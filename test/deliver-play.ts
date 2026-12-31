// Plays one kk-deliver run: a builder that edits a worktree, and a reviewer.
import { commit, sh, write } from "./helpers.ts";
import { type AgentCall, api, built, pack, play, start } from "./workflow-engine.ts";

export const PR = "Open a pull request";
export const approved = { verdict: "approve", head: "", base: "origin/main", criteria: [{ id: "AC-1", holds: "yes", evidence: "a" }], findings: [], questions: [], dismissed: [], notChecked: [] };
export const blocking = { title: "Wrong sum", location: "a.py:1", trigger: "t", impact: "i", breaks: "AC-1", fix: "add", blocking: true };
export const BRIEF = "# D-1 Deliver\n\n- **Primary Repo(s):** `api`\n\n- **AC-1:** one\n";
export const model = { instanceId: "builder", model: "b" };
export const reviewer = { instanceId: "reader", model: "r" };
/** Plays the builder in `tree`: `edit` runs each time it is asked to work, `review` each time a reviewer is. */
export const deliver = async (tree: string, edit: (n: number, call: AgentCall) => void, review: (n: number) => object = () => approved, task = "D-1") => {
  write(pack, { "plans/D-1.md": BRIEF });
  let [edits, reviews] = [0, 0];
  play.agent = (call) => {
    if (call.name.includes("-review")) return review(++reviews);
    if (call.name.endsWith("-deliver")) {
      const head = commit(tree, "delivered");
      if (!call.brief.includes("open a pull request")) return { commit: head, pullRequest: null };
      sh(tree, "push", "-qf", "origin", "HEAD:refs/pull/1/head");
      return { commit: head, pullRequest: "https://example.test/pull/1" };
    }
    edit(++edits, call);
    return built(tree);
  };
  return start("kk-deliver", { repo: "api", task, folder: api, model, reviewer });
};
/** Each call, with who was started for it. */
export const who = () => play.calls.map((call) => [call.name, (call.model as typeof model | undefined)?.instanceId ?? "same thread"]);
export const steps = () => play.calls.map((call) => call.name);
