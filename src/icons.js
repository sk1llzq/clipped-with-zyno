// Tiny inline icon set. Flat strokes, no external icon font.

const ICONS = {
  film: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7.5 4v16M16.5 4v16M3 9h4.5M3 15h4.5M16.5 9H21M16.5 15H21"/>',
  sliders: '<path d="M4 6h8.5M17.5 6H20M4 12h3M12 12h8M4 18h7.5M17 18h3"/><circle cx="15" cy="6" r="2.3"/><circle cx="9.5" cy="12" r="2.3"/><circle cx="14.5" cy="18" r="2.3"/>',
  folder: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.1l2 2.3h7.9A2.5 2.5 0 0 1 21 9.8v7.7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/>',
  play: '<path d="M8 5.3v13.4L19.5 12z" fill="currentColor" stroke="none"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none"/>',
  scissors: '<circle cx="6" cy="6.5" r="2.5"/><circle cx="6" cy="17.5" r="2.5"/><path d="M8.2 8.1 20 18M8.2 15.9 20 6"/>',
  speaker: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M15.5 9.2a4 4 0 0 1 0 5.6M18.2 6.6a7.8 7.8 0 0 1 0 10.8"/>',
  'speaker-off': '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/>',
  'mic-off': '<path d="M9 9.5V6a3 3 0 0 1 5.7-1.3M15 11v1a3 3 0 0 1-5 2.2"/><path d="M5.5 11a6.5 6.5 0 0 0 10.3 5.2M18.5 11a6.5 6.5 0 0 1-.4 2.2M12 17.5V21M8.5 21h7M4 4l16 16"/>',
  monitor: '<rect x="3" y="4.5" width="18" height="12.5" rx="2.2"/><path d="M8.5 20.5h7M12 17v3.5"/>',
  'monitor-off': '<path d="M8 4.5h9.5A2.5 2.5 0 0 1 20 7v7.5c0 .7-.3 1.3-.8 1.8M16.2 17H5.5A2.5 2.5 0 0 1 3 14.5V7c0-.6.2-1.1.5-1.5"/><path d="M8.5 20.5h7M12 17v3.5M3.5 3.5l17 17"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  trash: '<path d="M4 7h16M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2M6.5 7l.8 12a2 2 0 0 0 2 1.8h5.4a2 2 0 0 0 2-1.8l.8-12M10 11v5.5M14 11v5.5"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.3v.2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.7v.2"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.4-3.6L4 9M4 5v4h4M4 13a8 8 0 0 0 14.4 3.6L20 15M20 19v-4h-4"/>',
  spinner: '<path d="M12 3a9 9 0 1 0 9 9" />',
  bolt: '<path d="M13 3 5 13.5h5.5L10 21l8-10.5h-5.5z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 2"/>',
  volume: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M15.5 9.2a4 4 0 0 1 0 5.6"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  window: '<rect x="3" y="4.5" width="18" height="15" rx="2.2"/><path d="M3 8.8h18M6.2 6.7h.01M8.8 6.7h.01"/>',
  hash: '<path d="M9.5 4 8 20M16 4l-1.5 16M5 9h15M4 15h15"/>',
  vault: '<rect x="3.5" y="3.5" width="17" height="17" rx="2.6"/><circle cx="12" cy="12" r="4"/><path d="M12 8v8M8 12h8"/>',
};

export function icon(name, size = 18, strokeWidth = 1.8) {
  const body = ICONS[name] || ICONS.info;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
}

export function hydrateIcons(root = document) {
  for (const el of root.querySelectorAll('[data-icon]')) {
    const name = el.dataset.icon;
    const size = Number(el.dataset.iconSize) || 18;
    if (el.dataset.iconReady === name) continue;
    el.innerHTML = icon(name, size);
    el.dataset.iconReady = name;
  }
}

export function setIcon(el, name) {
  if (!el) return;
  const size = Number(el.dataset.iconSize) || 18;
  if (el.dataset.iconReady === name) return;
  el.innerHTML = icon(name, size);
  el.dataset.icon = name;
  el.dataset.iconReady = name;
}
