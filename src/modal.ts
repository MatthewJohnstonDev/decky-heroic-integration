import { showModal } from "@decky/ui";
import type { ReactElement } from "react";

// Install and uninstall share one slot. Both can be requested from Steam, Quick
// Access and the full-screen library, and only one may run at a time.
let modal: ReturnType<typeof showModal> | undefined;

export function openDialog(
  title: string,
  render: (release: () => void) => ReactElement,
) {
  if (modal) return;
  function release() {
    if (modal === opened) modal = undefined;
  }
  const opened = showModal(render(release), undefined, {
    strTitle: title,
    bNeverPopOut: true,
    fnOnClose: release,
  });
  modal = opened;
  void opened.ClosedPromise?.then(release, release);
}

export function closeDialog() {
  const opened = modal;
  modal = undefined;
  opened?.Close();
}
