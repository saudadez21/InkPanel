export const commonZones: Record<string, string> = {
  "America/New_York": "New York (Eastern)",
  "America/Chicago": "Chicago (Central)",
  "America/Denver": "Denver (Mountain)",
  "America/Los_Angeles": "Los Angeles (Pacific)",
  "America/Phoenix": "Phoenix (Arizona)",
  "America/Anchorage": "Anchorage (Alaska)",
  "America/Adak": "Adak (Aleutians)",
  "Pacific/Honolulu": "Honolulu (Hawaii)",
  "Asia/Shanghai": "Shanghai",
  "Asia/Tokyo": "Tokyo",
  "UTC": "UTC",
};

const city = (id: string) => id.slice(id.indexOf("/") + 1).replaceAll("_", " ").replaceAll("/", ", ");

/** List common zones, then every zone the browser knows by region. */
export function zonePicker(select: HTMLSelectElement) {
  const groups = new Map<string, HTMLOptGroupElement>();
  function add(region: string, id: string, name = city(id)) {
    let group = groups.get(region);
    if (!group) {
      group = document.createElement("optgroup");
      group.label = region;
      groups.set(region, group);
      select.append(group);
    }
    group.append(new Option(name, id));
  }
  const local = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (local && !Object.hasOwn(commonZones, local)) add("Common", local);
  for (const [id, name] of Object.entries(commonZones)) add("Common", id, name);
  for (const id of Intl.supportedValuesOf?.("timeZone") ?? []) {
    if (id.includes("/")) add(id.split("/")[0], id);
  }
  return {
    get value() { return select.value; },
    set value(id: string) {
      select.value = id;
      // The device can use an older name, or a zone this browser lacks.
      if (select.value !== id) {
        add("Common", id);
        select.value = id;
      }
    },
  };
}
