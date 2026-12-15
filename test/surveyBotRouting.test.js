import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

// One Chatwoot conversation per test, served from memory, and two bots that record what they receive.
async function withServers(conversation, run) {
  const received = { fahd: [], survey: [] };
  const keys = ["CHATWOOT_BASE_URL", "CHATWOOT_ACCOUNT_ID", "CHATWOOT_API_TOKEN", "BOTPRESS_WEBHOOK_URL", "BOTPRESS_PAT",
    "BRIDGE_REQUIRE_LABEL", "BOT_INBOX_IDS", "SURVEY_BOT_WEBHOOK_URL", "SURVEY_BOT_LABEL", "SURVEY_BOT_INBOX_IDS"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const chatwoot = createServer((req, res) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    if (req.url === `/api/v1/accounts/1/conversations/${conversation.id}` && req.method === "GET") {
      res.end(JSON.stringify(conversation));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  const bot = name => createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      received[name].push({ body: JSON.parse(raw), authorization: req.headers.authorization ?? null });
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
  });
  const fahd = bot("fahd");
  const survey = bot("survey");
  for (const server of [chatwoot, fahd, survey]) await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    process.env.CHATWOOT_BASE_URL = `http://127.0.0.1:${chatwoot.address().port}`;
    process.env.CHATWOOT_ACCOUNT_ID = "1";
    process.env.CHATWOOT_API_TOKEN = "test-token";
    process.env.BOTPRESS_WEBHOOK_URL = `http://127.0.0.1:${fahd.address().port}/hook`;
    process.env.BOTPRESS_PAT = "botpress-pat";
    process.env.BRIDGE_REQUIRE_LABEL = "needs-bot";
    process.env.BOT_INBOX_IDS = "27";
    process.env.SURVEY_BOT_WEBHOOK_URL = `http://127.0.0.1:${survey.address().port}/router/pair/messages`;
    process.env.SURVEY_BOT_LABEL = "survey-bot";
    process.env.SURVEY_BOT_INBOX_IDS = "25";
    const { forwardIncomingToBotpress } = await import(`../src/botpressBridge.js?survey=${Date.now()}-${Math.random()}`);
    const message = (id, content = "ممتاز") => ({
      id, message_type: "incoming", private: false, content,
      conversation: { id: conversation.id, inbox_id: conversation.inbox_id, labels: conversation.labels },
      sender: { id: 7, name: "أحمد سمير", phone_number: "+966555000001" }
    });
    await run({ forward: forwardIncomingToBotpress, message, received });
  } finally {
    for (const server of [chatwoot, fahd, survey]) server.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("a survey-bot conversation goes to the survey agent, even with an agent assigned", async () => {
  const conversation = { id: 501, status: "open", inbox_id: 25, labels: ["survey-bot"], meta: { assignee: { id: 19 } } };
  await withServers(conversation, async ({ forward, message, received }) => {
    const result = await forward(message("m-1"));
    assert.equal(result.forwarded, true);
    assert.equal(result.target, "survey");
    assert.equal(received.survey.length, 1);
    assert.equal(received.fahd.length, 0);
    const sent = received.survey[0];
    assert.equal(sent.body.conversationId, "chatwoot-conv-501");
    assert.equal(sent.body.text, "ممتاز");
    assert.equal(sent.body.metadata.chatwootConversationId, 501);
    assert.equal(sent.authorization, null, "Fahd's Botpress PAT never goes to another bot");
  });
});

test("a resolved survey-bot conversation is not forwarded", async () => {
  const conversation = { id: 502, status: "resolved", inbox_id: 25, labels: ["survey-bot"], meta: {} };
  await withServers(conversation, async ({ forward, message, received }) => {
    const result = await forward(message("m-2"));
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "conversation_resolved");
    assert.equal(received.survey.length + received.fahd.length, 0);
  });
});

test("the survey label in another inbox does not reach the survey agent", async () => {
  const conversation = { id: 503, status: "open", inbox_id: 27, labels: ["survey-bot"], meta: {} };
  await withServers(conversation, async ({ forward, message, received }) => {
    const result = await forward(message("m-3"));
    assert.equal(received.survey.length, 0);
    assert.equal(result.skipped, true);
  });
});

test("without the survey label Fahd's path is unchanged", async () => {
  const conversation = { id: 504, status: "open", inbox_id: 27, labels: ["needs-bot"], meta: {} };
  await withServers(conversation, async ({ forward, message, received }) => {
    const result = await forward(message("m-4", "عايز أسأل عن كورس"));
    assert.equal(result.target, "fahd");
    assert.equal(received.fahd.length, 1);
    assert.equal(received.fahd[0].authorization, "Bearer botpress-pat");
    assert.equal(received.survey.length, 0);
  });
});
