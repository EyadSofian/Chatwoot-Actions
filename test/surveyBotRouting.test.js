import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";

const SECRET = "session-secret-0123456789abcdefghijkl";

function readBody(req) {
  return new Promise(resolve => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => resolve(raw ? JSON.parse(raw) : {}));
  });
}

/**
 * One Chatwoot conversation served from memory, a fake Wakeelk Bridge whose answer each test sets,
 * and Fahd's webhook. Everything they receive is recorded.
 */
async function withServers(conversation, bridgeAnswer, run) {
  const seen = { bridge: [], fahd: [], chatwoot: [] };
  let labels = [...conversation.labels];
  const keys = ["CHATWOOT_BASE_URL", "CHATWOOT_ACCOUNT_ID", "CHATWOOT_API_TOKEN", "BOTPRESS_WEBHOOK_URL", "BOTPRESS_PAT",
    "BRIDGE_REQUIRE_LABEL", "BOT_INBOX_IDS", "SURVEY_BRIDGE_URL", "SURVEY_BRIDGE_KEY", "SURVEY_SESSION_SECRET",
    "SURVEY_BOT_LABEL", "SURVEY_BOT_INBOX_IDS", "SURVEY_HANDOFF_AGENT_ID", "SURVEY_AWAIT_TURN", "SURVEY_BRIDGE_RETRIES",
    "SURVEY_BRIDGE_POLL_SECONDS", "SURVEY_BRIDGE_WAIT_SECONDS", "SURVEY_BOT_EXTERNAL"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const chatwoot = createServer(async (req, res) => {
    const body = await readBody(req);
    const path = req.url.split("?")[0];
    seen.chatwoot.push({ method: req.method, path, body });
    res.setHeader("content-type", "application/json; charset=utf-8");
    const base = `/api/v1/accounts/1/conversations/${conversation.id}`;
    if (path === base && req.method === "GET") return res.end(JSON.stringify({ ...conversation, labels }));
    if (path === `${base}/labels` && req.method === "GET") return res.end(JSON.stringify({ payload: labels }));
    if (path === `${base}/labels` && req.method === "POST") {
      labels = body.labels;
      return res.end(JSON.stringify({ payload: labels }));
    }
    if (path === `${base}/messages` && req.method === "GET") return res.end(JSON.stringify({ payload: [] }));
    return res.end("{}");
  });
  const bridge = createServer(async (req, res) => {
    const body = await readBody(req);
    seen.bridge.push({ method: req.method, url: req.url, body, authorization: req.headers.authorization, idempotencyKey: req.headers["idempotency-key"] });
    const answer = bridgeAnswer(req, seen.bridge.length);
    res.statusCode = answer.status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(answer.body));
  });
  const fahd = createServer(async (req, res) => {
    seen.fahd.push(await readBody(req));
    res.end("{}");
  });
  for (const server of [chatwoot, bridge, fahd]) await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    Object.assign(process.env, {
      CHATWOOT_BASE_URL: `http://127.0.0.1:${chatwoot.address().port}`,
      CHATWOOT_ACCOUNT_ID: "1",
      CHATWOOT_API_TOKEN: "test-token",
      BOTPRESS_WEBHOOK_URL: `http://127.0.0.1:${fahd.address().port}/hook`,
      BOTPRESS_PAT: "botpress-pat",
      BRIDGE_REQUIRE_LABEL: "needs-bot",
      BOT_INBOX_IDS: "27",
      SURVEY_BRIDGE_URL: `http://127.0.0.1:${bridge.address().port}`,
      SURVEY_BRIDGE_KEY: "wk_bridge_test",
      SURVEY_SESSION_SECRET: SECRET,
      SURVEY_BOT_LABEL: "survey-bot",
      SURVEY_BOT_INBOX_IDS: "25",
      SURVEY_HANDOFF_AGENT_ID: "114",
      SURVEY_AWAIT_TURN: "1",
      SURVEY_BRIDGE_RETRIES: "0",
      SURVEY_BRIDGE_POLL_SECONDS: "5",
      SURVEY_BRIDGE_WAIT_SECONDS: "5",
    });
    const { forwardIncomingToBotpress } = await import(`../src/botpressBridge.js?survey=${Date.now()}-${Math.random()}`);
    const message = (id, content = "ممتاز") => ({
      id, message_type: "incoming", private: false, content,
      conversation: { id: conversation.id, inbox_id: conversation.inbox_id, labels: conversation.labels },
      sender: { id: 7, name: "أحمد سمير", phone_number: "+966555000001" }
    });
    await run({ forward: forwardIncomingToBotpress, message, seen, labels: () => labels });
  } finally {
    for (const server of [chatwoot, bridge, fahd]) server.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const reply = (text, turnId = "turn_1") => ({
  status: 200,
  body: { turnId, status: "completed", messages: [{ direction: "out", turnId, payload: { type: "text", text } }], events: [] },
});
const posted = seen => seen.chatwoot.filter(r => r.method === "POST" && r.path.endsWith("/messages"));

test("a survey message goes to the Bridge with a signed session, and the reply is posted in Chatwoot", async () => {
  const conversation = { id: 501, status: "open", inbox_id: 25, labels: ["survey-bot"], meta: { assignee: { id: 19 } } };
  await withServers(conversation, () => reply("تمام يا أحمد. مستوى الدورة بالنسبة لمستواك؟"), async ({ forward, message, seen }) => {
    const result = await forward(message("m-1"));
    assert.equal(result.target, "survey");
    assert.equal(seen.fahd.length, 0);
    const call = seen.bridge[0];
    assert.match(call.url, /^\/v1\/bridge\/conversations\/chatwoot-conv-501\/messages\?wait=5$/);
    assert.equal(call.authorization, "Bearer wk_bridge_test");
    assert.equal(call.idempotencyKey, "cw-msg-m-1");
    const signature = createHmac("sha256", SECRET).update("s1.501").digest("base64url").slice(0, 22);
    assert.equal(call.body.message.text, `<survey_session>s1.501.${signature}</survey_session>\nممتاز`);
    assert.equal(call.body.userId, "chatwoot-user-7");
    const out = posted(seen);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0].body, { content: "تمام يا أحمد. مستوى الدورة بالنسبة لمستواك؟", message_type: "outgoing", private: false, content_type: "text" });
  });
});

test("an incoming numeric WhatsApp reply reaches the survey agent but outgoing and private messages do not", async () => {
  const conversation = { id: 511, status: "open", inbox_id: 25, labels: ["survey-bot"] };
  await withServers(conversation, () => reply("الاسم الكامل بالعربي؟"), async ({ forward, message, seen }) => {
    assert.equal((await forward({ ...message("out"), message_type: 1 })).reason, "not_incoming");
    assert.equal((await forward({ ...message("note"), message_type: 0, private: true })).reason, "private_note");
    assert.equal((await forward({ ...message("yes", "نعم"), message_type: 0 })).target, "survey");
    assert.equal(seen.bridge.length, 1);
    assert.match(seen.bridge[0].body.message.text, /\nنعم$/);
  });
});

test("when the agent does not answer, the conversation goes to Amr Tamer with a note, open, without the label", async () => {
  const conversation = { id: 502, status: "open", inbox_id: 25, labels: ["survey-bot", "pmp"], meta: {} };
  await withServers(conversation, () => ({ status: 503, body: {} }), async ({ forward, message, seen, labels }) => {
    await forward(message("m-2"));
    const note = posted(seen)[0];
    assert.equal(note.body.private, true);
    assert.match(note.body.content, /بوت الاستبيان مردّش/);
    assert.deepEqual(labels(), ["pmp"]);
    assert.ok(seen.chatwoot.some(r => r.path.endsWith("/toggle_status") && r.body.status === "open"));
    assert.ok(seen.chatwoot.some(r => r.path.endsWith("/assignments") && r.body.assignee_id === 114));
  });
});

test("a turn still running after the wait is read from the transcript", async () => {
  const conversation = { id: 503, status: "open", inbox_id: 25, labels: ["survey-bot"], meta: {} };
  const answer = (req) => req.method === "POST"
    ? { status: 202, body: { turnId: "turn_9", status: "queued" } }
    : { status: 200, body: { data: [{ direction: "in", turnId: "turn_9", payload: { type: "text", text: "x" } }, { direction: "out", turnId: "turn_9", payload: { type: "text", text: "السؤال الجاي" } }], nextCursor: null } };
  await withServers(conversation, answer, async ({ forward, message, seen }) => {
    await forward(message("m-3"));
    assert.deepEqual(posted(seen).map(m => m.body.content), ["السؤال الجاي"]);
  });
});

test("a resolved survey conversation is not sent to the agent", async () => {
  const conversation = { id: 504, status: "resolved", inbox_id: 25, labels: ["survey-bot"], meta: {} };
  await withServers(conversation, () => reply("x"), async ({ forward, message, seen }) => {
    const result = await forward(message("m-4"));
    assert.equal(result.reason, "conversation_resolved");
    assert.equal(seen.bridge.length, 0);
  });
});

test("the survey label in another inbox does not reach the agent", async () => {
  const conversation = { id: 505, status: "open", inbox_id: 27, labels: ["survey-bot"], meta: {} };
  await withServers(conversation, () => reply("x"), async ({ forward, message, seen }) => {
    await forward(message("m-5"));
    assert.equal(seen.bridge.length, 0);
  });
});

test("without the survey label Fahd's path is unchanged", async () => {
  const conversation = { id: 506, status: "open", inbox_id: 27, labels: ["needs-bot"], meta: {} };
  await withServers(conversation, () => reply("x"), async ({ forward, message, seen }) => {
    const result = await forward(message("m-6", "عايز أسأل عن كورس"));
    assert.equal(result.target, "fahd");
    assert.equal(seen.fahd.length, 1);
    assert.equal(seen.bridge.length, 0);
  });
});

test("when the hub owns survey chats, neither the agent nor Fahd touches them", async () => {
  const conversation = { id: 507, status: "open", inbox_id: 25, labels: ["survey-bot", "needs-bot"], meta: {} };
  await withServers(conversation, () => reply("x"), async ({ forward, message, seen }) => {
    process.env.SURVEY_BOT_EXTERNAL = "1";
    process.env.SURVEY_BOT_INBOX_IDS = "25,27";
    const result = await forward(message("m-7", "4"));
    assert.equal(result.reason, "survey_external");
    assert.equal(seen.bridge.length, 0);
    assert.equal(seen.fahd.length, 0);
    assert.equal(posted(seen).length, 0);
  });
});
