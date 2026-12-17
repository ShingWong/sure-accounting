// SPDX-License-Identifier: MIT
// Shared native-<dialog> primitives built with sure-ui h() and zero HTML
// sinks. Used for destructive confirmation (replacing window.confirm) and
// modal form dialogs with dirty-guard, busy state, inline role=alert errors
// and focus restoration to the trigger.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderForm from "./generated/form.ts";
import { errorMessage, mountForm, notify } from "./helpers.ts";

export interface ConfirmDialogOptions {
  title: string;
  detail: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  requirePhrase?: string;
}

function restoreFocus(previous: HTMLElement | null): void {
  if (!previous) return;
  if (!previous.isConnected) return;
  try {
    previous.focus();
  } catch {
    // focus restore is best-effort
  }
}

function closeAndRemove(dialog: HTMLDialogElement): void {
  try {
    if (dialog.open) dialog.close();
  } catch {
    // already closed
  }
  dialog.remove();
}

interface ActiveModal {
  forceClose: () => void;
}

let activeModal: ActiveModal | null = null;
let activeConfirm: ActiveModal | null = null;

/** Force-close any open form/composer modal and pending confirm (navigation/logout). */
export function closeOpenFormDialogs(): void {
  const currentConfirm = activeConfirm;
  activeConfirm = null;
  currentConfirm?.forceClose();
  const current = activeModal;
  activeModal = null;
  current?.forceClose();
}

export interface ModalDialogControls {
  dialog: HTMLDialogElement;
  body: HTMLElement;
  setDirty: (dirty: boolean) => void;
  setBusy: (busy: boolean) => void;
  setError: (message: string) => void;
  close: () => void;
}

export interface ModalDialogOptions {
  title: string;
  subtitle?: string;
  className?: string;
  id?: string;
  onBuild: (controls: ModalDialogControls) => void;
}

/**
 * Generic native <dialog> modal with the same dirty-guard, busy state,
 * inline role=alert error box and focus restoration as openFormDialog. Used
 * for multi-line composers and table-based builders that need custom content
 * beyond a single generated form.
 */
export function openModalDialog(options: ModalDialogOptions): Promise<void> {
  return new Promise((resolve) => {
    closeOpenFormDialogs();
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = h("dialog", {
      id: options.id ?? "sa-form-dialog",
      class: `sure-dialog sa-form-dialog ${options.className ?? "sa-composer-dialog"}`,
      "aria-labelledby": "sa-form-dialog-title",
    }) as HTMLDialogElement;
    let closed = false;
    let dirty = false;
    let busy = false;
    let confirming = false;

    const finish = (): void => {
      if (closed) return;
      closed = true;
      if (activeModal?.forceClose === force) activeModal = null;
      closeAndRemove(dialog);
      restoreFocus(previous);
      resolve();
    };
    const force = (): void => finish();
    activeModal = { forceClose: force };

    const errorBox = h("div", { class: "sure-form__error sa-dialog__error", role: "alert" });
    errorBox.hidden = true;
    const contentHost = h("div", { class: "sa-dialog__form sa-dialog__content" });

    const requestClose = async (): Promise<void> => {
      if (closed || busy || confirming) return;
      if (dirty) {
        confirming = true;
        let discard = false;
        try {
          discard = await openConfirmDialog({
            title: "Discard unsaved changes?",
            detail: `Your changes to “${options.title}” have not been saved.`,
            confirmLabel: "Discard changes",
            cancelLabel: "Keep editing",
            danger: true,
          });
        } finally {
          confirming = false;
        }
        if (!discard || closed) return;
      }
      finish();
    };

    const closeButton = h(
      "button",
      {
        id: "sa-form-dialog-close",
        type: "button",
        class: "sure-dialog__close",
        "aria-label": "Close dialog",
        onclick: () => void requestClose(),
      },
      "×",
    );

    const bodyChildren: Array<Node | string | null> = [errorBox, contentHost];
    if (options.subtitle) {
      bodyChildren.unshift(h("p", { class: "sa-muted sa-dialog__subtitle" }, options.subtitle));
    }
    replaceChildren(
      dialog,
      h(
        "div",
        { class: "sure-dialog__header" },
        h("span", { id: "sa-form-dialog-title", class: "sure-dialog__title" }, options.title),
        closeButton,
      ),
      h("div", { class: "sure-dialog__body" }, ...bodyChildren),
    );

    const controls: ModalDialogControls = {
      dialog,
      body: contentHost,
      setDirty: (next) => {
        dirty = Boolean(next);
      },
      setBusy: (next) => {
        busy = Boolean(next);
        dialog.dataset.busy = busy ? "true" : "false";
        if (busy) dialog.setAttribute("aria-busy", "true");
        else dialog.removeAttribute("aria-busy");
      },
      setError: (message) => {
        errorBox.textContent = message;
        errorBox.hidden = message.length === 0;
      },
      close: () => finish(),
    };

    options.onBuild(controls);

    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      void requestClose();
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) void requestClose();
    });
    dialog.addEventListener("close", () => {
      if (!closed) finish();
    });

    document.body.appendChild(dialog);
    try {
      dialog.showModal();
    } catch {
      dialog.setAttribute("open", "");
    }
    const first =
      dialog.querySelector<HTMLElement>(".sure-dialog__body input, .sure-dialog__body select, .sure-dialog__body textarea, .sure-dialog__body button") ??
      dialog.querySelector<HTMLElement>("input, select, textarea, button");
    first?.focus();
  });
}

/**
 * Modal confirmation. Resolves true only on explicit confirm; Escape,
 * backdrop click and Cancel resolve false. Destructive actions focus Cancel
 * by default and optional requirePhrase gates the confirm button.
 */
export function openConfirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const priorConfirm = activeConfirm;
    activeConfirm = null;
    priorConfirm?.forceClose();
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const danger = Boolean(options.danger);
    const dialog = h("dialog", {
      id: "sa-confirm-dialog",
      class: "sure-dialog sa-confirm-dialog",
      "aria-labelledby": "sa-confirm-dialog-title",
    }) as HTMLDialogElement;
    let settled = false;

    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      if (activeConfirm?.forceClose === forceClose) activeConfirm = null;
      closeAndRemove(dialog);
      restoreFocus(previous);
      resolve(value);
    };
    const forceClose = (): void => finish(false);
    activeConfirm = { forceClose };

    const cancelButton = h(
      "button",
      { id: "sa-confirm-cancel", type: "button", class: "btn-secondary" },
      options.cancelLabel ?? "Cancel",
    );
    cancelButton.addEventListener("click", () => finish(false));

    const confirmButton = h(
      "button",
      {
        id: "sa-confirm-confirm",
        type: "button",
        class: `btn-primary${danger ? " sa-btn--danger" : ""}`,
      },
      options.confirmLabel,
    );
    confirmButton.addEventListener("click", () => {
      if (confirmButton.disabled) return;
      finish(true);
    });

    let phraseInput: HTMLInputElement | null = null;
    const bodyChildren: Array<Node | string | null> = [
      h("p", { id: "sa-confirm-dialog-detail", class: "sa-dialog__detail" }, options.detail),
    ];
    if (options.requirePhrase) {
      const phrase = options.requirePhrase;
      phraseInput = h("input", {
        id: "sa-confirm-phrase",
        type: "text",
        autocomplete: "off",
        "aria-describedby": "sa-confirm-phrase-help",
      }) as HTMLInputElement;
      confirmButton.disabled = true;
      phraseInput.addEventListener("input", () => {
        confirmButton.disabled = (phraseInput?.value ?? "") !== phrase;
      });
      bodyChildren.push(
        h(
          "label",
          { class: "sa-dialog__phrase", for: "sa-confirm-phrase" },
          "Type the confirmation phrase to continue",
        ),
        phraseInput,
        h("p", { id: "sa-confirm-phrase-help", class: "sa-muted" }, `Required phrase: ${phrase}`),
      );
    }

    replaceChildren(
      dialog,
      h(
        "div",
        { class: "sure-dialog__header" },
        h("span", { id: "sa-confirm-dialog-title", class: "sure-dialog__title" }, options.title),
      ),
      h("div", { class: "sure-dialog__body" }, ...bodyChildren),
      h("div", { class: "sa-dialog__actions" }, cancelButton, confirmButton),
    );

    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(false);
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) finish(false);
    });
    dialog.addEventListener("close", () => {
      if (!settled) finish(false);
    });

    document.body.appendChild(dialog);
    try {
      dialog.showModal();
    } catch {
      dialog.setAttribute("open", "");
    }
    if (danger || phraseInput) {
      (danger ? cancelButton : (phraseInput ?? cancelButton)).focus();
    } else {
      confirmButton.focus();
    }
  });
}

export interface FormDialogOptions {
  title: string;
  subtitle?: string;
  spec: Record<string, unknown>;
  initial?: Record<string, string>;
  submitLabel?: string;
  onSubmit: (values: Record<string, string>) => Promise<void> | void;
}

/**
 * Modal form dialog wrapping mountForm/renderForm. Keeps the dialog open on
 * error with an inline role=alert message, marks busy while submitting and
 * guards Escape/backdrop/close with a discard confirmation when dirty.
 * Resolves when the dialog closes.
 */
export function openFormDialog(options: FormDialogOptions): Promise<void> {
  return new Promise((resolve) => {
    closeOpenFormDialogs();
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = h("dialog", {
      id: "sa-form-dialog",
      class: "sure-dialog sa-form-dialog",
      "aria-labelledby": "sa-form-dialog-title",
      "data-form-id": String((options.spec as { id?: unknown })?.id ?? ""),
    }) as HTMLDialogElement;
    let closed = false;
    let dirty = false;
    let busy = false;
    let confirming = false;

    const finish = (): void => {
      if (closed) return;
      closed = true;
      if (activeModal?.forceClose === force) activeModal = null;
      closeAndRemove(dialog);
      restoreFocus(previous);
      resolve();
    };
    const force = (): void => finish();
    activeModal = { forceClose: force };

    const errorBox = h("div", { class: "sure-form__error sa-dialog__error", role: "alert" });
    errorBox.hidden = true;
    const formHost = h("div", { class: "sa-dialog__form" });

    const requestClose = async (): Promise<void> => {
      if (closed || busy || confirming) return;
      if (dirty) {
        confirming = true;
        let discard = false;
        try {
          discard = await openConfirmDialog({
            title: "Discard unsaved changes?",
            detail: `Your changes to “${options.title}” have not been saved.`,
            confirmLabel: "Discard changes",
            cancelLabel: "Keep editing",
            danger: true,
          });
        } finally {
          confirming = false;
        }
        if (!discard || closed) return;
      }
      finish();
    };

    const closeButton = h(
      "button",
      {
        id: "sa-form-dialog-close",
        type: "button",
        class: "sure-dialog__close",
        "aria-label": "Close dialog",
        onclick: () => void requestClose(),
      },
      "×",
    );

    const bodyChildren: Array<Node | string | null> = [errorBox, formHost];
    if (options.subtitle) {
      bodyChildren.unshift(h("p", { class: "sa-muted sa-dialog__subtitle" }, options.subtitle));
    }

    replaceChildren(
      dialog,
      h(
        "div",
        { class: "sure-dialog__header" },
        h("span", { id: "sa-form-dialog-title", class: "sure-dialog__title" }, options.title),
        closeButton,
      ),
      h("div", { class: "sure-dialog__body" }, ...bodyChildren),
    );

    mountForm(formHost, renderForm, options.spec, {
      initial: options.initial ?? {},
      ...(options.submitLabel ? { submitLabel: options.submitLabel } : {}),
      onChange: () => {
        dirty = true;
      },
      onCancel: () => {
        void requestClose();
      },
      onSubmit: async (values) => {
        if (busy || closed) return;
        busy = true;
        dirty = false;
        errorBox.hidden = true;
        errorBox.textContent = "";
        dialog.dataset.busy = "true";
        dialog.setAttribute("aria-busy", "true");
        try {
          await options.onSubmit(values);
          busy = false;
          finish();
        } catch (error) {
          const message = errorMessage(error);
          dirty = true;
          errorBox.textContent = message;
          errorBox.hidden = false;
          notify("error", message);
        } finally {
          busy = false;
          dialog.dataset.busy = "false";
          dialog.removeAttribute("aria-busy");
        }
      },
    });

    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      void requestClose();
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) void requestClose();
    });
    dialog.addEventListener("close", () => {
      if (!closed) finish();
    });

    document.body.appendChild(dialog);
    try {
      dialog.showModal();
    } catch {
      dialog.setAttribute("open", "");
    }
    const first =
      dialog.querySelector<HTMLElement>(".sure-dialog__body input, .sure-dialog__body select, .sure-dialog__body textarea, .sure-dialog__body button") ??
      dialog.querySelector<HTMLElement>("input, select, textarea, button");
    first?.focus();
  });
}
