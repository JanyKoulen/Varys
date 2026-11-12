// Stands in for a long-lived `claude -p --input-format stream-json`. Each user message starts a
// turn with a system init event and gets one result. A message containing "hang" gets none
// until it is interrupted, "deaf" ignores the interrupt too, and "die" ends the process. A
// "slow" turn answers after a moment, and words sent meanwhile join its answer, as Claude Code
// does with a message sent mid-turn. After a "later" turn the fake starts a turn of its own, as
// Claude Code does when background work ends. With FAKE_SLOW set, every turn is a "slow" one,
// whatever its words, and only the first line of each message is in its answer. FAKE_RECORD
// receives the arguments. With
// --include-partial-messages, the reply is also streamed as it is written, in small pieces of
// JSON, as Claude Code does. Each step reports its usage, growing by 1000 tokens a turn, and
// "/compact" shortens the session the way Claude Code does: a compact boundary with the new
// size, then an empty result with no structured output.
//
// Remote Control: a "remote_control" control request gets a link to the chat, or a refusal with
// FAKE_NO_REMOTE set, and a reattach to "gone" is refused as an expired one would be. With
// --replay-user-messages every user message is given back first, as Claude Code does. After an
// "app types" turn the fake gives back a message as if the user typed it in the Claude app, and
// answers it; "app types long" takes a moment over that answer. FAKE_CONTROLS receives each
// control request, one JSON line each.
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.FAKE_RECORD) {
  writeFileSync(
    process.env.FAKE_RECORD,
    JSON.stringify({ args: process.argv.slice(2), run: process.env.VARYS_RUN }),
  );
}

let turn = 0;
/** What the session holds, in tokens. */
let held = 20_000;
/** The turn waiting on an interrupt or on words added to it, if any. */
let running;
const write = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const partial = process.argv.includes("--include-partial-messages");
const replay = process.argv.includes("--replay-user-messages");
const giveBack = (content) => {
  if (replay) write({ type: "user", isReplay: true, message: { role: "user", content } });
};
const everySlow = process.env.FAKE_SLOW === "1";
/** What the answer repeats of a message. */
const shown = (text) => (everySlow ? text.split("\n")[0] : text);

function reply(spoken) {
  const stream = (index, event) =>
    write({ type: "stream_event", event: { index, ...event }, parent_tool_use_id: null });
  if (partial) {
    stream(0, { type: "content_block_start", content_block: { type: "tool_use", name: "Read" } });
    stream(0, { type: "content_block_stop" });
  }
  held += 1000;
  write({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", name: "Read", input: {} }],
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 500,
        cache_read_input_tokens: held - 552,
        output_tokens: 50,
      },
    },
    parent_tool_use_id: null,
  });
  // A helper agent's step has a context of its own, which isn't the session's.
  write({
    type: "assistant",
    message: { content: [], usage: { input_tokens: 9, cache_read_input_tokens: 999_999 } },
    parent_tool_use_id: "toolu_helper",
  });
  if (partial) {
    const json = JSON.stringify({ ok: true, spoken });
    const block = { type: "tool_use", name: "StructuredOutput", input: {} };
    stream(1, { type: "content_block_start", content_block: block });
    for (let at = 0; at < json.length; at += 5) {
      const piece = json.slice(at, at + 5);
      stream(1, {
        type: "content_block_delta",
        delta: { type: "input_json_delta", partial_json: piece },
      });
    }
    stream(1, { type: "content_block_stop" });
  }
  write({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    session_id: "session-1",
    structured_output: { ok: true, spoken },
  });
}

// With FAKE_TYPED_FIRST set, the user types in the Claude app before Varys sends anything, and
// Claude Code says the turn began before it gives the message back.
if (process.env.FAKE_TYPED_FIRST) {
  setTimeout(() => {
    write({ type: "system", subtype: "init" });
    giveBack("hello from my phone");
    reply("Typed: hello from my phone");
  }, 100);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    const request = message.request;
    if (process.env.FAKE_CONTROLS) {
      appendFileSync(process.env.FAKE_CONTROLS, `${JSON.stringify(request)}\n`);
    }
    const answer = (response) =>
      write({
        type: "control_response",
        response: { subtype: "success", request_id: message.request_id, response },
      });
    const refuse = (error) =>
      write({
        type: "control_response",
        response: { subtype: "error", request_id: message.request_id, error },
      });
    if (request.subtype === "remote_control") {
      if (process.env.FAKE_NO_REMOTE) refuse("Remote Control requires a claude.ai subscription");
      else if (request.reattach_session_id === "gone") refuse("that session has expired");
      else {
        const id = request.reattach_session_id ?? "session_fake01";
        answer({ session_url: `https://claude.ai/code/${id}`, bridge_session_id: id });
      }
      return;
    }
    if (request.subtype === "rename_session") {
      answer({});
      return;
    }
    if (request.subtype !== "interrupt" || running?.deaf) return;
    running = undefined;
    answer({});
    return;
  }
  const sent = message.message.content;
  // Image blocks show up as "[image/jpeg 10 bytes]" in the reply.
  const content =
    typeof sent === "string"
      ? sent
      : sent
          .map((block) =>
            block.type === "text"
              ? block.text
              : `[${block.source.media_type} ${Buffer.from(block.source.data, "base64").length} bytes]`,
          )
          .join(" ");
  giveBack(sent);
  if (running !== undefined) {
    running.added.push(content);
    return;
  }
  if (!everySlow && content.includes("die")) process.exit(3);
  if (content.startsWith("/compact")) {
    write({ type: "system", subtype: "status", status: "compacting" });
    write({ type: "system", subtype: "init" });
    held = 3000;
    write({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "manual", pre_tokens: 21_000, post_tokens: held },
    });
    write({ type: "user", message: { role: "user", content: `Summary, kept: ${content}` } });
    write({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "",
      session_id: "session-1",
      num_turns: 0,
    });
    return;
  }
  write({ type: "system", subtype: "init" });
  if (!everySlow && content.includes("hang")) {
    running = { added: [], deaf: content.includes("deaf") };
    return;
  }
  turn += 1;
  const number = turn;
  if (everySlow || content.includes("slow")) {
    const current = { added: [] };
    running = current;
    setTimeout(() => {
      if (running !== current) return;
      running = undefined;
      reply([`Turn ${number}: ${shown(content)}`, ...current.added.map(shown)].join(" + "));
    }, 300);
    return;
  }
  reply(`Turn ${number}: ${content}`);
  if (content.includes("app types")) {
    const typed = "what is on my calendar?";
    setTimeout(() => {
      giveBack(typed);
      write({ type: "system", subtype: "init" });
      const answerTyped = () => reply(`Typed: ${typed}`);
      if (content.includes("long")) setTimeout(answerTyped, 400);
      else answerTyped();
    }, 50);
  }
  if (content.includes("later")) {
    setTimeout(() => write({ type: "system", subtype: "init" }), 50);
    setTimeout(() => reply("Later: the background work is done"), 200);
  }
});
