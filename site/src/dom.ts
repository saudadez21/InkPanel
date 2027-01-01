/** An element that a script finds by its id. The compiler cannot tell which kind it is, so
    this allows what form fields, dialogs, links and canvases can do. */
export type Field = HTMLInputElement & HTMLSelectElement & HTMLDetailsElement & HTMLDialogElement &
  HTMLAnchorElement & HTMLCanvasElement;

export type Find = (id: string) => Field;

export const el: Find = id => document.getElementById(id) as Field;
