import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const html = read('public/index.html');
const tokens = read('public/xiaoxu-tokens.css');
const workspace = read('public/xiaoxu-workspace.css');
const academic = read('public/xiaoxu-academic.css');
const bootstrap = read('public/xiaoxu-theme-bootstrap.js');
const ticktick = read('public/xiaoxu-ticktick-board.css');

const firstPaint = html.indexOf('/xiaoxu-theme-bootstrap.js');
const base = html.indexOf('/xiaoxu-base.css');
const palette = html.indexOf('/xiaoxu-tokens.css');
const components = html.indexOf('/xiaoxu-academic.css');
assert(firstPaint > 0 && firstPaint < base, 'Apply the saved theme before CSS loads');
assert(base < palette && palette < components, 'Tokens must load between base and components');
assert.equal(html.split('/xiaoxu-tokens.css').length - 1, 1);
assert(!workspace.includes('--xu-bg:'), 'Workspace must not redefine shared palette');
assert(!workspace.includes('--base:'), 'Workspace must not duplicate legacy aliases');
assert(tokens.includes(':root[data-theme="dark"]'), 'Dark theme token block missing');
assert(/--xu-brand:\s*#166534;/i.test(tokens) && /--xu-ring:\s*#86c69b[;}]/i.test(tokens),
  'Selected green accent must be used in light theme');
assert(/--xu-brand:\s*#4ade80;/i.test(tokens) && /--xu-soft:\s*#112a22;/i.test(tokens),
  'Selected green accent must remain legible in dark theme');
for (const name of ['--xu-danger:', '--xu-warn:', '--xu-success:']) {
  assert(tokens.includes(name), 'Missing semantic status token: ' + name);
}
assert(academic.includes('color:var(--xu-danger)'), 'Error component must use semantic color');
assert(/--tt-accent:\s*var\(--xu-brand/.test(ticktick), 'TickTick accent must consume the shared brand token');
assert(/\.xu-tt2-tone-done\s*\{[^}]*color:\s*var\(--tt-accent\)/s.test(ticktick),
  'TickTick completed-state text must follow the active light/dark brand token');
assert(/\.xu-tt2-tone-warn\s*\{[^}]*background:\s*var\(--xu-warn-soft\)[^}]*color:\s*var\(--xu-warn\)/s.test(ticktick),
  'TickTick warning status must use accessible light/dark semantic tokens');
assert(/\.xu-tt2-tone-danger\s*\{[^}]*background:\s*var\(--xu-danger-soft\)[^}]*color:\s*var\(--xu-danger\)/s.test(ticktick),
  'TickTick danger status must use accessible light/dark semantic tokens');
assert(/\.xu-tt2-error\s*\{[^}]*background:\s*var\(--xu-danger-soft\)[^}]*color:\s*var\(--xu-danger\)/s.test(ticktick),
  'TickTick error banner must use accessible light/dark danger tokens');
function tokenBlock(selector) {
  const match = tokens.match(selector);
  assert(match, 'Missing theme token block');
  return match[1];
}
function token(block, name) {
  const match = block.match(new RegExp(name + ':\\s*(#[0-9a-f]{6})', 'i'));
  assert(match, 'Missing color token: ' + name);
  return match[1];
}
function luminance(hex) {
  const channels = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}
function contrast(foreground, background) {
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}
const lightTokens = tokenBlock(/:root,\s*:root\[data-theme="light"\]\s*\{([^}]+)\}/i);
const darkTokens = tokenBlock(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/i);
for (const [theme, block] of [['light', lightTokens], ['dark', darkTokens]]) {
  for (const [foreground, background, label] of [
    ['--xu-brand', '--xu-soft', 'completed'],
    ['--xu-warn', '--xu-warn-soft', 'warning'],
    ['--xu-danger', '--xu-danger-soft', 'danger']
  ]) {
    const ratio = contrast(token(block, foreground), token(block, background));
    assert(ratio >= 4.5, theme + ' ' + label + ' status text contrast below WCAG AA: ' + ratio.toFixed(2));
  }
}

assert(html.includes("const theme=state.settings.theme==='dark'?'dark':'light';") &&
  html.includes('root.dataset.theme=theme;') &&
  html.includes("root.classList.toggle('theme-light',theme==='light');"),
  'Runtime theme changes must synchronize data-theme and legacy light class');

function boot(raw, blocked = false) {
  const classes = new Set();
  const root = {
    dataset: {},
    classList: { toggle(name, active) { if (active) classes.add(name); else classes.delete(name); } }
  };
  const storage = { getItem(key) {
    assert.equal(key, 'dorm-os-state-v1');
    if (blocked) throw new Error('Storage unavailable');
    return raw;
  }};
  runInNewContext(bootstrap, { document: { documentElement: root }, localStorage: storage });
  return { theme: root.dataset.theme, light: classes.has('theme-light') };
}

assert.deepEqual(boot(null), { theme: 'light', light: true });
assert.deepEqual(boot(JSON.stringify({version:1,settings:{theme:'light'}})), { theme:'light', light:true });
assert.deepEqual(boot(JSON.stringify({version:1,settings:{theme:'dark'}})), { theme:'dark', light:false });
assert.deepEqual(boot(JSON.stringify({version:2,settings:{theme:'dark'}})), { theme:'light', light:true });
assert.deepEqual(boot('{invalid'), { theme:'light', light:true });
assert.deepEqual(boot(null,true), { theme:'light', light:true });
// A palette change must not recreate the active page tree.
assert(html.includes('function applyTheme(){'), 'Dedicated theme applicator missing');
assert(html.includes('applyTheme();tick();'), 'Render must keep theme synchronized');
assert(html.includes("if(action==='theme-v8'){state.settings.theme=state.settings.theme==='light'?'dark':'light';persist();applyTheme();return;}"),
  'Toolbar theme switch should apply CSS without a full render');
assert(html.includes("else if(el.id==='themeSelect'){state.settings.theme=el.value==='light'?'light':'dark';persist();applyTheme();}"),
  'Settings theme selection should apply CSS without a full render');
console.log('P0 theme first paint, token ownership, legacy alias and storage fallback checks passed');
