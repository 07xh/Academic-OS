/* Synchronous, first-paint theme setup; reads only the existing local UI preference. */
(() => {
  const root = document.documentElement;
  let theme = 'light'; // Keep the original default for a new installation.
  let accent = 'emerald';
  let material = 'clean';
  let density = 'comfortable';
  try {
    const raw = localStorage.getItem('dorm-os-state-v1');
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved?.version === 1 && saved.settings) {
        if (saved.settings.theme === 'dark') theme = 'dark';
        if (['emerald', 'blue', 'violet', 'amber', 'graphite'].includes(saved.settings.accent)) {
          accent = saved.settings.accent;
        }
        if (['glass', 'clean'].includes(saved.settings.material)) {
          material = saved.settings.material;
        }
        if (['comfortable', 'compact'].includes(saved.settings.density)) {
          density = saved.settings.density;
        }
      }
    }
  } catch {
    // Unavailable or invalid storage must never prevent the page from loading.
  }
  root.dataset.theme = theme;
  root.dataset.accent = accent;
  root.dataset.material = material;
  root.dataset.density = density;
  root.classList.toggle('theme-light', theme === 'light');
  const meta = typeof document.querySelector === 'function'
    ? document.querySelector('meta[name="theme-color"]')
    : null;
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0B1220' : '#F5F7FA');
})();
