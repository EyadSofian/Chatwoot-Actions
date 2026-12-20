// The survey agent on Wakeelk, reached through the Bridge API. The Customer Success hub labels a
// conversation survey-bot when it sends the WhatsApp survey template; while the label is on, each
// customer message goes to the agent here and the agent's reply is posted back into Chatwoot. If the
// agent does not answer, a person takes over (SURVEY_HANDOFF_AGENT_ID, Amr Tamer by default).
import { createHmac } from "node:crypto";
import { checkBotpressWriteEligibility } from "./botpressEligibility.js";
import { getPayload } from "./chatwootClient.js";

function config() {
  return {
    bridgeUrl: String(process.env.SURVEY_BRIDGE_URL || "").trim().replace(/\/+$/, ""),
    bridgeKey: String(process.env.SURVEY_BRIDGE_KEY || "").trim(),
    sessionSecret: String(process.env.SURVEY_SESSION_SECRET || "").trim(),
    label: String(process.env.SURVEY_BOT_LABEL ?? "survey-bot").trim(),
    inboxIds: String(process.env.SURVEY_BOT_INBOX_IDS || "").split(",").map(s => s.trim()).filter(Boolean),
    handoffAgentId: Number(process.env.SURVEY_HANDOFF_AGENT_ID || 114),
    waitSeconds: Math.min(Number(process.env.SURVEY_BRIDGE_WAIT_SECONDS || 55), 55),
    pollSeconds: Number(process.env.SURVEY_BRIDGE_POLL_SECONDS || 60),
    retries: Number(process.env.SURVEY_BRIDGE_RETRIES ?? 3),
  };
}

export function surveyBotEnabled() {
  const c = config();
  return Boolean(c.label && (surveyBotExternal() || (c.bridgeUrl && c.bridgeKey && c.sessionSecret)));
}

/** SURVEY_BOT_EXTERNAL=1: the hub answers survey conversations itself; this service only keeps out. */
export function surveyBotExternal() {
  return process.env.SURVEY_BOT_EXTERNAL === "1";
}

/** True for a message the survey agent owns: the label is on and the inbox is allowed. */
export function isSurveyConversation(labels, inboxId) {
  const c = config();
  if (!surveyBotEnabled() || !Array.isArray(labels) || !labels.includes(c.label)) return false;
  return !c.inboxIds.length || c.inboxIds.includes(String(inboxId));
}

/**
 * The token the agent passes back to the hub on every tool call. Signed with the secret both sides
 * hold, so the hub opens only the survey of this conversation. Same format as cs-hub's session.ts.
 */
export function signSession(secret, conversationId) {
  const body = `s1.${conversationId}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url").slice(0, 22)}`;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function textsOf(messages, turnId) {
  return (Array.isArray(messages) ? messages : [])
    .filter(m => m && m.direction !== "in" && (!turnId || !m.turnId || m.turnId === turnId))
    .map(m => {
      const p = m.payload || {};
      if (typeof p.text === "string" && p.text.trim()) return p.text.trim();
      if (p.type === "choice" && typeof p.text === "string") return p.text;
      return "";
    })
    .filter(Boolean);
}

async function bridgeFetch(c, path, init = {}) {
  return fetch(`${c.bridgeUrl}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.bridgeKey}`, ...(init.headers || {}) },
    signal: AbortSignal.timeout((c.waitSeconds + 10) * 1000),
  });
}

/** Sends one message and waits for the agent's reply. Returns { texts } or { error }. */
export async function askSurveyAgent({ conversationId, userId, name, phone, text, messageId }) {
  const c = config();
  const external = `chatwoot-conv-${conversationId}`;
  const session = signSession(c.sessionSecret, conversationId);
  const body = {
    userId: `chatwoot-user-${userId}`,
    user: { ...(name ? { name: String(name).slice(0, 200) } : {}), ...(phone ? { phone: String(phone).slice(0, 40) } : {}) },
    // The agent reads the token from the message: the deployed Bridge shows it nothing else.
    message: { type: "text", text: `<survey_session>${session}</survey_session>\n${text}`.slice(0, 16000) },
    externalMessageId: `cw-msg-${messageId}`,
    metadata: { chatwootConversationId: Number(conversationId) },
  };
  let lastError = "no answer";
  for (let attempt = 0; attempt <= c.retries; attempt += 1) {
    if (attempt) await sleep(Math.min(2000 * 2 ** (attempt - 1), 10000));
    let res;
    try {
      res = await bridgeFetch(c, `/v1/bridge/conversations/${encodeURIComponent(external)}/messages?wait=${c.waitSeconds}`, {
        method: "POST",
        headers: { "Idempotency-Key": `cw-msg-${messageId}` },
        body: JSON.stringify(body),
      });
    } catch (error) {
      lastError = `bridge unreachable: ${error.message}`;
      continue;
    }
    if (res.status >= 500 || res.status === 429) {
      lastError = `bridge answered ${res.status}`;
      continue;
    }
    const result = await res.json().catch(() => ({}));
    if (res.status >= 400) return { error: `bridge refused the message (${res.status}): ${result.title || result.detail || ""}`.trim() };
    if (res.status === 200) {
      if (result.status === "failed") return { error: "the agent's turn failed" };
      const texts = textsOf(result.messages, result.turnId);
      return texts.length ? { texts } : { error: "the agent sent no reply" };
    }
    // 202: the turn is still running after the wait; read the transcript until its reply shows up.
    const turnId = result.turnId;
    const deadline = Date.now() + c.pollSeconds * 1000;
    while (Date.now() < deadline) {
      await sleep(3000);
      try {
        // The transcript pages oldest first; walk it to the end for this turn's replies.
        const items = [];
        let cursor = null;
        for (let page = 0; page < 30; page += 1) {
          const query = `limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
          const body = await (await bridgeFetch(c, `/v1/bridge/conversations/${encodeURIComponent(external)}/messages?${query}`)).json();
          items.push(...(body.data || []));
          cursor = body.nextCursor;
          if (!cursor) break;
        }
        const texts = textsOf(items.filter(m => m.turnId === turnId), turnId);
        if (texts.length) return { texts };
      } catch {
        // keep polling until the deadline
      }
    }
    return { error: "the agent did not answer in time" };
  }
  return { error: lastError };
}

/** Hands the conversation to a person: private note, assignee, label off, open. */
export async function handOverSurvey(client, conversationId, reason) {
  const c = config();
  const steps = [];
  const run = async (name, fn) => {
    try {
      await fn();
      steps.push(name);
    } catch (error) {
      steps.push(`${name}:failed`);
      console.log("survey handoff", name, "failed:", error.message);
    }
  };
  await run("note", () => client.createMessage(conversationId, {
    content: `🤖 بوت الاستبيان مردّش على العميل (${reason}). المحادثة اتحولت للمتابعة.`,
    message_type: "outgoing",
    private: true,
  }));
  await run("labels", async () => {
    const labels = getPayload(await client.conversationLabels(conversationId)).map(l => (typeof l === "string" ? l : l?.title)).filter(Boolean);
    if (labels.includes(c.label)) await client.updateConversationLabels(conversationId, labels.filter(l => l !== c.label));
  });
  await run("open", () => client.toggleConversationStatus(conversationId, "open"));
  if (c.handoffAgentId) await run("assign", () => client.assignConversation(conversationId, { assignee_id: c.handoffAgentId }));
  return steps;
}

/**
 * The whole survey turn for one customer message. Runs in the background: the Chatwoot webhook is
 * answered at once, because the agent may take tens of seconds.
 */
export async function runSurveyTurn(client, { conversationId, userId, name, phone, text, messageId }) {
  const answer = await askSurveyAgent({ conversationId, userId, name, phone, text, messageId });
  if (answer.error) {
    const steps = await handOverSurvey(client, conversationId, answer.error);
    console.log("survey:", JSON.stringify({ conversationId, handedOver: true, reason: answer.error, steps }));
    return { ok: false, handedOver: true, reason: answer.error };
  }
  let conversation;
  try {
    const response = await client.conversationDetails(conversationId);
    conversation = response?.payload || response;
  } catch {
    return { ok: false, skipped: true, reason: "conversation_unverified" };
  }
  const eligibility = await checkBotpressWriteEligibility(client, conversationId, conversation);
  if (!eligibility.allowed) return { ok: true, skipped: true, reason: eligibility.reason };
  for (const content of answer.texts) {
    await client.createMessage(conversationId, { content, message_type: "outgoing", private: false, content_type: "text" });
  }
  console.log("survey:", JSON.stringify({ conversationId, sent: answer.texts.length }));
  return { ok: true, sent: answer.texts.length };
}
