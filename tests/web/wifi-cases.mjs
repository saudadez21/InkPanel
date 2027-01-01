// Start on secured Home, edit Guest, then return home or enter a third SSID.
export const wifiCases = [
  { target: "Home", guestOpen: false },
  { target: "Study", guestOpen: false },
  { target: "Home", guestOpen: true },
  { target: "Study", guestOpen: true },
];
