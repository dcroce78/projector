// Color themes. Each theme is a block of CSS variables in public/themes.css; this list is what the
// theme menu offers. To add one: add its block there and a line here (id must match data-theme).
export const THEMES = [
  { id: 'classic', label: 'Classic', swatch: ['#0b2545', '#f3f5f8'] },
  { id: 'dark', label: 'Dark', swatch: ['#0a101a', '#2f6fd6'] },
  { id: 'forest', label: 'Forest', swatch: ['#14532d', '#eaf4ed'] },
  { id: 'plum', label: 'Plum', swatch: ['#3b1d5a', '#f1ecf8'] },
  { id: 'graphite', label: 'Graphite', swatch: ['#1f2329', '#eceef2'] },
] as const;
export type ThemeId = (typeof THEMES)[number]['id'];

const KEY = 'projector_theme';
export const currentTheme = (): ThemeId => (localStorage.getItem(KEY) as ThemeId) || 'classic';

export function applyTheme(id: ThemeId) {
  if (id === 'classic') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = id;
  localStorage.setItem(KEY, id);
}

// A theme color for places CSS can't reach (SVG attributes, gradients drawn in script).
export const themeColor = (name: string, fallback: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

// The palette button in the top bar: a small menu of swatches. onChange redraws the page so
// script-drawn charts pick up the new colors.
export function mountThemeMenu(host: HTMLElement, onChange: () => void) {
  const draw = () => {
    const cur = currentTheme();
    host.innerHTML = `<details class="thememenu">
      <summary class="btn ghost" aria-label="Color theme" title="Color theme"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.8-.8 1.8-1.8 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-1 .8-1.8 1.8-1.8H17a4 4 0 0 0 4-4c0-4.4-4-8-9-8z"/><circle cx="7.5" cy="11" r="1.2"/><circle cx="10.5" cy="7.2" r="1.2"/><circle cx="15" cy="7.5" r="1.2"/></svg></summary>
      <div class="theme-panel" role="group" aria-label="Color theme">${THEMES.map((t) => `<button class="theme-opt${t.id === cur ? ' on' : ''}" data-theme-id="${t.id}" aria-pressed="${t.id === cur}">
        <span class="theme-sw" style="background:linear-gradient(135deg, ${t.swatch[0]} 50%, ${t.swatch[1]} 50%)"></span>${t.label}</button>`).join('')}</div></details>`;
    host.querySelectorAll<HTMLButtonElement>('[data-theme-id]').forEach((b) => (b.onclick = () => {
      applyTheme(b.dataset.themeId as ThemeId);
      draw();
      onChange();
    }));
  };
  draw();
  // Close when clicking elsewhere.
  document.addEventListener('click', (e) => { const d = host.querySelector('details'); if (d?.open && !d.contains(e.target as Node)) d.open = false; });
}
