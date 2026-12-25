import type { LocalHarnessCheck } from "@hyperbot/contracts";
import { $, api } from "@hyperbot/local-app/view";

const signIn: Record<Extract<LocalHarnessCheck, { kind: "login" }>["status"], string> = {
  signed_in: "Signed in", signed_out: "Signed out", configured: "Configuration found",
  no_credentials: "No credentials found", unknown: "Not confirmed", timeout: "Check timed out", missing: "CLI not found",
};

const replyText = {
  ready: "Reply verified", failed: "No reply", unexpected: "Unexpected reply", timeout: "Timed out", missing: "CLI not found",
};

const loginHelp: Record<string, string> = {
  codex: "codex login", claude: "claude auth login", copilot: "copilot login", cursor: "cursor-agent login",
};

export function harnessChecks(form: HTMLFormElement, picker: HTMLSelectElement) {
  const panel = $("[data-harness-check]", form);
  const login = $("[data-login-result]", panel);
  const reply = $("[data-reply-result]", panel);
  const hint = $("[data-check-hint]", panel);
  const refresh = $<HTMLButtonElement>("[data-login-check]", panel);
  const test = $<HTMLButtonElement>("[data-reply-check]", panel);
  let generation = 0;

  function display(node: HTMLElement, text: string, tone = "") {
    node.textContent = text;
    node.dataset.tone = tone;
  }

  async function check(kind: LocalHarnessCheck["kind"]) {
    const id = picker.value;
    const current = ++generation;
    panel.hidden = picker.disabled || !id;
    if (panel.hidden) return;
    hint.hidden = true;
    refresh.disabled = test.disabled = true;
    if (kind === "login") {
      delete login.dataset.signIn;
      display(login, "Checking…");
      display(reply, "Not tested");
    } else display(reply, "Testing…");
    const result = await api<LocalHarnessCheck>("/api/local-harnesses/check", { id, kind }).catch(() => undefined);
    if (current !== generation || !form.isConnected) return;
    refresh.disabled = test.disabled = false;
    let message = "";
    if (!result || result.kind !== kind) {
      display(kind === "login" ? login : reply, "Check failed", "error");
      message = "Could not check the CLI. Refresh Chat and try again.";
    } else if (result.kind === "login") {
      const status = result.status;
      login.dataset.signIn = status;
      display(login, signIn[status], status === "signed_in" ? "ok" : ["signed_out", "missing"].includes(status) ? "error" : "");
      if (status === "signed_out") message = loginHelp[id]
        ? `Run ${loginHelp[id]} on the server, then recheck.` : "Sign in on the server, then recheck.";
      if (status === "missing") test.disabled = true;
      if (status === "configured" || status === "unknown" || status === "no_credentials")
        message = "Sign-in could not be verified. Test a reply to check access.";
    } else {
      const ready = result.status === "ready";
      const elapsed = result.elapsedMs < 1000 ? result.elapsedMs + " ms" : (result.elapsedMs / 1000).toFixed(1) + " s";
      display(reply, replyText[result.status] + (ready ? " · " + elapsed : ""), ready ? "ok" : "error");
      if (ready && login.dataset.signIn !== "signed_in") message = "The configured model replied without a confirmed CLI sign-in.";
      if (result.status === "missing") {
        test.disabled = true;
        message = "Restore the CLI on the server, then recheck.";
      }
      if (result.status === "timeout") message = "No complete reply in 30 seconds. Check the CLI and network on the server.";
      if (result.status === "unexpected") message = "The CLI responded but did not return the requested test text.";
      if (result.status === "failed") message = "Check CLI sign-in, model access and quota on the server.";
    }
    hint.hidden = !message;
    hint.textContent = message;
  }

  const update = () => { void check("login"); };
  picker.onchange = refresh.onclick = update;
  test.onclick = () => { void check("reply"); };
  return update;
}
