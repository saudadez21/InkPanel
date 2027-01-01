import type { Find } from "../dom.ts";
import type { Preferences } from "./types.ts";
import { exportPreferences, MAX_PREFERENCES_BYTES, parsePreferences } from "./preferences.ts";

function download(text: string) {
  const link = document.createElement("a");
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  link.href = url;
  link.download = "inkpanel.json";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function draftFiles(field: Find, read: () => Preferences, apply: (patch: Partial<Preferences>) => void,
    message: (text: string, error?: boolean) => void) {
  const input = field("importFile");
  const dialog = field("exportDialog"), location = field("includeLocation");
  const name = field("includeName");
  let pending: File | null = null;

  field("import").onclick = () => input.click();
  input.onchange = async () => {
    const file = input.files![0];
    input.value = "";
    if (!file) return;
    pending = file;
    try {
      if (file.size > MAX_PREFERENCES_BYTES) throw new Error("Choose a JSON file up to 16 KiB.");
      const bytes = await file.arrayBuffer();
      if (pending !== file) return;
      apply(parsePreferences(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    } catch (error) {
      if (pending === file) {
        message(error instanceof TypeError || error instanceof DOMException ?
          "Cannot read this file. Choose a UTF-8 JSON file." : (error as Error).message, true);
      }
    } finally {
      if (pending === file) pending = null;
    }
  };

  field("export").onclick = () => {
    name.checked = location.checked = false;
    field("exportName").hidden = field("access").hidden;
    dialog.showModal();
  };
  field("exportClose").onclick = () => dialog.close();
  field("download").onclick = () => {
    dialog.close();
    try { download(exportPreferences(read(), location.checked, name.checked)); }
    catch (error) { message((error as Error).message, true); }
  };

  return function cancel() {
    pending = null;
    if (dialog.open) dialog.close();
  };
}
