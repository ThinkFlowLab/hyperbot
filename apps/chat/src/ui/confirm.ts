import { $, controls, h } from "@hyperbot/local-app/view";

export interface ConfirmOptions {
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
}

export function confirmDialog({ title, body, confirmLabel, cancelLabel = "Cancel", danger = false }: ConfirmOptions): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const element = $("#confirm-dialog", document) as HTMLDialogElement;
    const dialog = controls(title, '<div class="sheet-body message-confirm"><p>' + h(body) + "</p>"
      + '<div class="actions"><button type="button" data-cancel>' + h(cancelLabel) + "</button>"
      + '<button type="button" data-confirm class="' + (danger ? "danger" : "primary") + '">' + h(confirmLabel) + "</button>"
      + "</div></div>", element);
    let result = false;
    const onBackdrop = (event: MouseEvent) => { if (event.target === dialog) dialog.close(); };
    dialog.addEventListener("click", onBackdrop);
    dialog.querySelector("[data-confirm]")!.addEventListener("click", () => { result = true; dialog.close(); });
    dialog.querySelector("[data-cancel]")!.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      dialog.removeEventListener("click", onBackdrop);
      resolve(result);
    }, { once: true });
    dialog.querySelector<HTMLButtonElement>("[data-cancel]")!.focus();
  });
}
