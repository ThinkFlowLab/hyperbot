import { channelAdapters, detectProgressLocale, friendlyToolActivity, redactProgressText, type ChannelAdapter, type ChannelPairing } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";
import type { HyperbotClient } from "@hyperbot/sdk";
import { Link } from "./receipts.js";
import { createHash, timingSafeEqual } from "node:crypto";

export type Update = { id: string; peer: string } & (
  | { text: string }
  | { decision: "approve" | "deny" | "answer"; token: string; answer?: string }
  | { decision: "choose"; token: string; choice: number }
);

export async function verifyUpdate(request: Request, secret: string): Promise<Update | undefined> {
  const given = Buffer.from(request.headers.get("x-telegram-bot-api-secret-token") ?? "");
  if (request.method !== "POST" || !/^[a-zA-Z0-9_-]{24,256}$/.test(secret)
    || given.length !== secret.length || !timingSafeEqual(given, Buffer.from(secret))) return;
  if (!request.body || request.body.locked) return;
  const reader = request.body.getReader();
  let update;
  try {
    const bytes = new Uint8Array(65536);
    let used = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (used + value.length > bytes.length) {
        await reader.cancel();
        return;
      }
      bytes.set(value, used);
      used += value.length;
    }
    update = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)));
  } catch { return; }
  finally { reader.releaseLock(); }
  const callback = update?.callback_query;
  const message = callback ? callback.message : update?.message;
  const sender = callback ? callback.from : message?.from;
  if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0 || !Number.isSafeInteger(sender?.id)
    || sender.id <= 0 || sender.is_bot !== false || message?.chat?.type !== "private" || message.chat.id !== sender.id) return;
  const base = { peer: String(sender.id), id: String(update.update_id) };
  if (callback) {
    const match = typeof callback.data === "string" && /^(approve|deny):([a-f0-9]{32})$/.exec(callback.data);
    if (match) return { ...base, decision: match[1] === "approve" ? "approve" : "deny", token: match[2] };
    const choose = typeof callback.data === "string" && /^choose:([a-f0-9]{32}):([0-9])$/.exec(callback.data);
    if (choose) return { ...base, decision: "choose", token: choose[1], choice: Number(choose[2]) };
    return;
  }
  if (typeof message.text !== "string" || !message.text.trim() || !Number.isSafeInteger(message.date)
    || Math.abs(Date.now() / 1000 - message.date) > 300) return;
  const answer = /^\/answer ([a-f0-9]{32}) ([\s\S]{1,2000})$/.exec(message.text);
  if (answer) return { ...base, decision: "answer", token: answer[1], answer: answer[2] };
  if (!message.text.startsWith("/answer")) return { ...base, text: message.text };
}

export type Delivery =
  | { text: string; approve?: string; choices?: { token: string; options: string[] } }
  | { name: string; file: Blob };

export function formatTelegramPrompt(action: {
  kind: string;
  toolName: string;
  parameters: Record<string, unknown>;
}, token: string): Delivery {
  if (action.kind === "clarification") {
    const question = typeof action.parameters.question === "string" && action.parameters.question.trim()
      ? redactProgressText(action.parameters.question.trim())
      : "Please reply with your choice:";
    const locale = detectProgressLocale(question);
    const options = Array.isArray(action.parameters.options)
      ? action.parameters.options.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 5)
      : [];
    const allowOther = action.parameters.allowOther !== false;
    if (options.length >= 2) {
      const hint = allowOther
        ? (locale === "zh" ? `\n\n点击下方选项，或回复 /answer ${token} <自定义内容>` : `\n\nTap an option below, or reply /answer ${token} <custom answer>`)
        : "";
      return { text: question + hint, choices: { token, options } };
    }
    const hint = locale === "zh" ? `\n\n回复：/answer ${token} <你的回答>` : `\n\nReply: /answer ${token} <response>`;
    return { text: question + hint };
  }
  const summaryParts: string[] = [];
  for (const [field, raw] of Object.entries(action.parameters)) {
    if (typeof raw === "string" && raw.trim()) {
      summaryParts.push(`${field}: ${redactProgressText(raw).slice(0, 140)}`);
    } else if (typeof raw === "number" || typeof raw === "boolean") {
      summaryParts.push(`${field}: ${String(raw)}`);
    }
    if (summaryParts.length >= 4) break;
  }
  const locale = detectProgressLocale(summaryParts.join(" "));
  const activity = friendlyToolActivity(action.toolName, locale);
  const header = locale === "zh" ? `需要你确认：${activity}` : `Approval needed: ${activity}`;
  const text = summaryParts.length ? `${header}\n${summaryParts.map(p => "• " + p).join("\n")}` : header;
  return { text, approve: token };
}

export async function send(token: string, peer: string, delivery: Delivery, signal: AbortSignal, transport = fetch) {
  const form = new FormData();
  form.set("chat_id", peer);
  if ("file" in delivery) form.set("document", delivery.file, delivery.name);
  else {
    form.set("text", delivery.text);
    if (delivery.approve) form.set("reply_markup", JSON.stringify({ inline_keyboard: [[
      { text: "Approve", callback_data: "approve:" + delivery.approve },
      { text: "Deny", callback_data: "deny:" + delivery.approve },
    ]] }));
    else if (delivery.choices?.options.length) form.set("reply_markup", JSON.stringify({
      inline_keyboard: delivery.choices.options.map((label, idx) => [{
        text: label.slice(0, 64),
        callback_data: `choose:${delivery.choices!.token}:${idx}`,
      }]),
    }));
  }
  try {
    if (!/^[0-9]+:[A-Za-z0-9_-]+$/.test(token)) throw new Error();
    const method = "file" in delivery ? "sendDocument" : "sendMessage";
    const response = await transport("https://api.telegram.org/bot" + token + "/" + method, {
      method: "POST", redirect: "error", body: form, signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    if (!response.ok) await response.body?.cancel();
    else if ((await response.json() as { ok?: boolean }).ok === true) return;
  } catch { /* Transport errors may contain the Bot token. */ }
  throw new Error("Telegram delivery unavailable");
}

export function telegramChannel(options: {
  file: string; client: HyperbotClient; pairing: ChannelPairing; botToken: string; webhookSecret: string;
  transport?: typeof fetch; pollMs?: number;
  mount?: (adapter: ChannelAdapter) => () => void;
}): HyperbotPlugin {
  const { file, client, botToken, webhookSecret, transport, pollMs = 5000 } = options;
  const pairing = { ...options.pairing };
  if (!/^[a-zA-Z0-9_-]{24,256}$/.test(webhookSecret) || !/^[0-9]+:[A-Za-z0-9_-]+$/.test(botToken)
    || !Number.isSafeInteger(pollMs) || pollMs < 1000 || pollMs > 3600000) throw new Error("Invalid Telegram channel");
  const id = "telegram-" + createHash("sha256").update(pairing.id).digest("hex").slice(0, 32);
  return { id, version: "1", contributes: [channelAdapters], activate(host) {
    const link = new Link(file, { ...pairing, client },
      (delivery, signal) => send(botToken, pairing.peer, delivery, signal, transport));
    let pending = Promise.resolve();
    function serial<T>(work: () => Promise<T>): Promise<T> {
      const current = pending.then(work);
      pending = current.then(() => {}, () => {});
      return current;
    }
    const adapter: ChannelAdapter = {
      id,
      revoke: id => link.revoke(id),
      async receive(request) {
        const update = await verifyUpdate(request, webhookSecret).catch(() => undefined);
        if (!update) return "rejected";
        return serial(() => link.accept(update));
      },
      flush: () => serial(() => link.flush()),
    };
    host.contribute(channelAdapters, adapter);
    let running = false;
    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      try { await adapter.flush(); } catch { /* The next poll resumes from the durable receipt. */ }
      finally { running = false; }
    }, pollMs);
    timer.unref();
    host.onDispose(async () => { clearInterval(timer); link.stop(); await pending; link.close(); });
    const unmount = options.mount?.(adapter);
    if (unmount) host.onDispose(unmount);
  } };
}
