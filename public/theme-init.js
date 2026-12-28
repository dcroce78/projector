// Applies the saved theme before the page paints (no flash of the default colors).
// A plain file, not bundled, because the page's security policy blocks inline scripts.
try {
  var t = localStorage.getItem('projector_theme');
  if (t && t !== 'classic') document.documentElement.dataset.theme = t;
} catch (e) { /* storage blocked: keep the default */ }
