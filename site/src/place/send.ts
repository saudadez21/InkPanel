// Sends a location code back to the settings page of an InkPanel, which is served by the
// device itself. That page has no city search and cannot ask for the position over http.

/** The address after "#to=", if it belongs to a device on a home network. */
export function deviceAddress(hash: string) {
  const text = /^#to=(.+)$/.exec(hash)?.[1];
  if (!text || !URL.canParse(text)) return;
  const { protocol, hostname, origin } = new URL(text);
  const local = /^(10|127|192\.168|169\.254|172\.(1[6-9]|2\d|3[01]))\.[\d.]+$/.test(hostname) || /^[a-z\d-]+\.local$/.test(hostname);
  return protocol === "http:" && local ? origin : undefined;
}

/** What the settings page answers: "busy" has other edits, "wait" is in the middle of a request.
    "silent" means that it is still open but did not answer. */
export type Answer = "ok" | "busy" | "wait" | "closed" | "silent";

/** Hand the code to the page that opened this one. If it is gone, open it again with the code. */
export function sendPlace(device: string, code: string) {
  const opener: Window | null = window.opener;
  return new Promise<Answer>(done => {
    const heard = (event: MessageEvent) => {
      if (event.origin !== device || !/^INKLOC1 (ok|busy|wait|closed)$/.test(event.data)) return;
      removeEventListener("message", heard);
      clearTimeout(late);
      done(event.data.slice(8));
    };
    addEventListener("message", heard);
    const late = setTimeout(() => {
      removeEventListener("message", heard);
      // Phones pause pages in the background. Leaving here would lose the code if the hotspot is off.
      if (opener && !opener.closed) return done("silent");
      location.href = `${device}/#${encodeURIComponent(code)}`;
    }, opener && !opener.closed ? 1500 : 0);
    // The browser delivers this only if the other page really is at that address.
    opener?.postMessage(code, device);
  });
}
