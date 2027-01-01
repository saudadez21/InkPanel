// Runs before the page is drawn, so a chosen theme does not flash. ThemeButton.astro saves the choice.
try {
  const theme = localStorage.getItem("inkpanel-theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch {} // Storage can be blocked. The page then follows the computer.
