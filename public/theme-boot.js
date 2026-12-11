// Applies the cached colour theme before the first paint, so a light theme
// does not flash dark while the app loads. Kept as an external file so it
// works with a strict `script-src 'self'` content security policy.
(function () {
  try {
    var theme = localStorage.getItem('agentdeck.theme');
    var root = document.documentElement;
    if (theme) root.dataset.theme = theme;
    if (theme === 'light' || theme === 'paper') {
      root.classList.remove('dark');
      root.classList.add('light');
      root.style.colorScheme = 'light';
    }
  } catch (e) {
    // storage unavailable: keep the default dark theme
  }
})();
