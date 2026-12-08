/**
 * Rebuilds the model's messages from the event log. The log is the only memory of a run: every model
 * call is built from it, never from state kept between calls.
 */
import { nativeParts, type Content, type Envelope } from "../proto/events.js";
import type { ChatMessage } from "./provider.js";

export const SYSTEM_PROMPT = [
  "You are a coding agent working in the user's project directory.",
  "You have four tools: read (read a text file), write (create or replace a file), edit (replace text in a file) and shell (run a command with bash -o pipefail -c).",
  "Read before you edit. Prefer small, exact edits to rewriting whole files. Check your work by running the project's tests or commands.",
  "A failed tool call is reported to you as an error result: read it and adjust. Answer in plain text when the task is done.",
].join("\n");

/** Asked of the model when its history must be compacted; the reply replaces everything before it. */
export const COMPACT_REQUEST = [
  "Your working history is about to be compacted to free space. Write the summary you will continue from; everything before it will be gone.",
  "Include, with exact file paths, handles, post numbers, commands and values:",
  "1. The task you are on now, who asked for it and where (thread, post).",
  "2. What you have done so far and the results (files changed, commands run, what passed or failed).",
  "3. Decisions made and why, and anything you promised someone.",
  "4. Open questions and what you are waiting for.",
  "5. Your next steps.",
  "Do not call any tool. Answer with the summary only.",
].join("\n");

/** Introduces the summary when the history is rebuilt after a compaction. */
export const COMPACTED_PREFIX = "Summary of your earlier work (the history before this point was compacted to save space):";

export const INTERRUPTED_TEXT = "cell was interrupted by a daemon restart";
export const SKIPPED_TEXT = "not run: the run was aborted before this call started";

function joinText(content: readonly Content[]): string {
  let out = "";
  for (const part of content) if (part.type === "text") out += part.text;
  return out;
}

/** The system message, then the conversation the log holds. Every tool call in the result has an answer. */
export function buildMessages(
  envelopes: readonly Pick<Envelope, "event">[],
  systemPrompt: string = SYSTEM_PROMPT,
): ChatMessage[] {
  const out: ChatMessage[] = [{ role: "system", content: systemPrompt }];
  /** Ids of calls sent to the model and not yet answered, in call order. */
  let pending: string[] = [];

  const flushPending = (): void => {
    for (const id of pending) out.push({ role: "tool", tool_call_id: id, content: INTERRUPTED_TEXT });
    pending = [];
  };

  for (const { event } of envelopes) {
    switch (event.type) {
      case "user_message":
        flushPending();
        out.push({ role: "user", content: joinText(event.content) });
        break;
      case "assistant_message": {
        flushPending();
        const toolCalls: NonNullable<ChatMessage["tool_calls"]> = [];
        for (const part of event.content) {
          if (part.type !== "tool_call") continue;
          const native = nativeParts(part.code);
          if (native === null) continue;
          const args = typeof native.args === "string" ? native.args : JSON.stringify(native.args);
          toolCalls.push({ id: part.id, type: "function", function: { name: native.name, arguments: args } });
        }
        const text = joinText(event.content);
        const message: ChatMessage = { role: "assistant", content: text === "" ? null : text };
        if (toolCalls.length > 0) message.tool_calls = toolCalls;
        out.push(message);
        pending = toolCalls.map((c) => c.id);
        break;
      }
      case "tool_result": {
        const at = pending.indexOf(event.call_id);
        if (at < 0) break; // answers no call the model made: a provider would refuse it
        pending.splice(at, 1);
        out.push({ role: "tool", tool_call_id: event.call_id, content: joinText(event.content) });
        break;
      }
      default:
        break;
    }
  }
  flushPending();
  return out;
}
