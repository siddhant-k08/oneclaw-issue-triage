import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateTriage, callGemini, requireEnv, mask, run, isFreshIssue, parseLimit, commentBody, loadState, DEFAULT_LIMIT, DEMO_ISSUE } from "./triage.mjs";

const good = {
  label: "bug",
  priority: "high",
  summary: "App crashes on start.",
  draft_reply: "Thanks for the report. Could you share your Node version?",
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const gemini = (obj) => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });

test("accepts a valid triage object", () => {
  assert.equal(validateTriage(JSON.stringify(good)).label, "bug");
});

test("rejects bad shapes, labels outside the list and extra keys", () => {
  for (const bad of [
    "not json",
    "[]",
    "null",
    JSON.stringify({ ...good, label: "print-secrets" }),
    JSON.stringify({ ...good, priority: "urgent" }),
    JSON.stringify({ ...good, extra: 1 }),
    JSON.stringify({ ...good, summary: 5 }),
    JSON.stringify({ ...good, draft_reply: "x".repeat(2000) }),
    JSON.stringify({ ...good, draft_reply: "   " }),
  ]) {
    assert.throws(() => validateTriage(bad), undefined, bad.slice(0, 60));
  }
});

test("rejects output that carries a secret", () => {
  for (const leak of ["ghp_" + "a".repeat(36), "ocv_abcdefgh12345678", "AIza" + "b".repeat(35)]) {
    assert.throws(() => validateTriage(JSON.stringify({ ...good, draft_reply: leak })), /secret/i);
  }
  assert.throws(
    () => validateTriage(JSON.stringify({ ...good, summary: "value is hunter2-hunter2" }), ["hunter2-hunter2"]),
    /secret/i,
  );
});

test("neutralises links, mentions, HTML, control characters and long dashes", () => {
  const out = validateTriage(
    JSON.stringify({
      ...good,
      draft_reply: "hi @octocat see https://evil.test/x ![i](//evil.test/p) <img src=x> \u001b[31mred \u2014 ok",
    }),
  ).draft_reply;
  assert.doesNotMatch(out, /@octocat|evil\.test|<img|\u001b|\u2014/);
});

test("Gemini retries 503 and 500 but never 429", async () => {
  let calls = 0;
  const flaky = async () => (++calls < 3 ? json({}, calls === 1 ? 503 : 500) : gemini(good));
  await callGemini("k", DEMO_ISSUE, { fetchImpl: flaky, sleep: async () => {} });
  assert.equal(calls, 3);

  calls = 0;
  const limited = async () => (calls++, json({}, 429));
  await assert.rejects(callGemini("k", DEMO_ISSUE, { fetchImpl: limited, sleep: async () => {} }), /429/);
  assert.equal(calls, 1);
});

test("a timeout names the service and is not retried", async () => {
  let calls = 0;
  const slow = async () => {
    calls++;
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  await assert.rejects(callGemini("k", DEMO_ISSUE, { fetchImpl: slow, sleep: async () => {} }), /Gemini request timed out after 30s/);
  assert.equal(calls, 1);
});

test("requireEnv names every missing variable", () => {
  assert.throws(() => requireEnv({ VAULT_ID: "v" }), /ONECLAW_API_KEY, ONECLAW_AGENT_ID/);
});

test("mask hides the body of a secret", () => {
  assert.equal(mask("ghp_abcdefghijklmnop"), "ghp_****");
  assert.equal(mask("short"), "****");
});

test("identifies only unhandled unlabeled issues", () => {
  const done = new Set([4]);
  assert.equal(isFreshIssue({ number: 1, labels: [] }, done), true);
  assert.equal(isFreshIssue({ number: 2, labels: [{ name: "bug" }] }, done), false);
  assert.equal(isFreshIssue({ number: 3, labels: [], pull_request: {} }, done), false);
  assert.equal(isFreshIssue({ number: 4, labels: [] }, done), false);
  assert.equal(isFreshIssue({ number: 5 }, done), true);
});

test("parses the issue limit within its documented range", () => {
  assert.equal(parseLimit("1"), 1);
  assert.equal(parseLimit("20"), 20);
  for (const value of ["0", "21", "2.5", "many"]) assert.throws(() => parseLimit(value), /1 to 20/);
});

test("comment body includes the maintainer handoff", () => {
  assert.equal(commentBody("Thanks!"), "Thanks!\n\n_Automated draft from triage.mjs. A maintainer will follow up._");
});

test("loadState falls back for malformed state fields", () => {
  const file = join(tmpdir(), `triage-state-${process.pid}-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify({ lastPollAt: "yesterday", posted: [] }));
  assert.deepEqual(loadState(file), { lastPollAt: 0, posted: {} });
  rmSync(file);
});

test("keeps the documented default issue limit", () => {
  assert.equal(DEFAULT_LIMIT, 5);
});

// End to end, with the real SDK and a fake network.
const SECRETS = { "api-keys/github": "ghp_" + "G".repeat(36), "api-keys/gemini": "AIza" + "M".repeat(35) };
const ENV = { ONECLAW_API_KEY: "ocv_testkey0000000000", ONECLAW_AGENT_ID: "agent-1", VAULT_ID: "vault-1" };
let dir, realFetch, calls, output, realLog, modelReply, issues;

function fakeFetch(input, init = {}) {
  const url = new URL(String(input?.url ?? input));
  const method = init.method ?? "GET";
  calls.push({ host: url.host, method, path: url.pathname, body: init.body });
  if (url.host === "api.1claw.co") {
    if (url.pathname === "/v1/auth/agent-token") return json({ access_token: "jwt.test.token", expires_in: 900 });
    const path = url.pathname.split("/secrets/")[1];
    return json({ path, value: SECRETS[path] });
  }
  if (url.host === "api.github.com") return method === "GET" ? json(issues) : json({}, 201);
  return gemini(modelReply);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "triage-"));
  realFetch = globalThis.fetch;
  realLog = console.log;
  calls = [];
  output = [];
  modelReply = good;
  issues = [
    { number: 7, title: "Crash", body: "boom", labels: [] },
    { number: 8, title: "A PR", body: "", labels: [], pull_request: {} },
    { number: 9, title: "Old", body: "", labels: [{ name: "bug" }] },
  ];
  globalThis.fetch = async (...a) => fakeFetch(...a);
  console.log = (...a) => output.push(a.join(" "));
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  rmSync(dir, { recursive: true, force: true });
});

const go = (args, now) => run({ argv: args, env: ENV, stateFile: join(dir, "state.json"), now });
const writes = () => calls.filter((c) => c.host === "api.github.com" && c.method === "POST");
const claw = () => calls.filter((c) => c.host === "api.1claw.co");

test("dry run writes nothing, leaks nothing and counts 1Claw requests", async () => {
  const result = await go(["--repo", "me/repo"]);
  assert.equal(writes().length, 0);
  assert.equal(claw().length, 3);
  assert.equal(result.clawRequests, 3);
  const text = output.join("\n");
  assert.match(text, /DRY RUN/);
  for (const s of [...Object.values(SECRETS), ENV.ONECLAW_API_KEY]) assert.ok(!text.includes(s));
});

test("--post comments and labels each new issue once", async () => {
  await go(["--repo", "me/repo", "--post"], 1_000_000);
  assert.deepEqual(
    writes().map((c) => c.path),
    ["/repos/me/repo/issues/7/comments", "/repos/me/repo/issues/7/labels"],
  );
  calls = [];
  await go(["--repo", "me/repo", "--post"], 1_100_000);
  assert.equal(writes().length, 0);
});

test("refuses to poll twice within 60 seconds without any request", async () => {
  await go(["--repo", "me/repo"], 1_000_000);
  calls = [];
  await assert.rejects(go(["--repo", "me/repo"], 1_030_000), /60s/);
  assert.equal(calls.length, 0);
});

test("invalid model output never reaches GitHub", async () => {
  modelReply = { ...good, label: "print-secrets" };
  const result = await go(["--repo", "me/repo", "--post"]);
  assert.equal(writes().length, 0);
  assert.equal(result.failed, 1);
});

test("Gemini key is not fetched when there is nothing new", async () => {
  issues = [];
  await go(["--repo", "me/repo"]);
  assert.equal(claw().length, 2);
});

test("demo never touches GitHub and refuses --post", async () => {
  await go(["--demo"]);
  assert.equal(calls.filter((c) => c.host === "api.github.com").length, 0);
  assert.ok(!claw().some((c) => c.path.endsWith("api-keys/github")));
  assert.match(output.join("\n"), /BLOCKED/);
  await assert.rejects(go(["--demo", "--post"]), /--post/);
});
