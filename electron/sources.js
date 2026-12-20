'use strict';

/**
 * Capture source discovery that needs no FFmpeg probing:
 * - listWindows(): top-level windows with a visible title (Windows only).
 * Screens come from Electron's display list in main.js.
 * Plain Node (no Electron imports) so the parser can be unit-tested.
 */

const { spawnSync } = require('node:child_process');

// Shell windows that are never useful to capture.
const SKIP_TITLES = /^(program manager|windows input experience|microsoft text input application|default ime|search|start|zno|zyno)$/i;
const SKIP_APPS = /^(zyno|textinputhost|searchhost|startmenuexperiencehost|shellexperiencehost|applicationframehost|lockapp)$/i;

// One line of PowerShell 5.1 (built into Windows 10/11). Get-Process only
// reads data, so no execution policy trouble and no extra tools are needed.
const PS_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue';",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
  '$rows = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and -not [string]::IsNullOrWhiteSpace($_.MainWindowTitle) } | ForEach-Object {',
  '  [pscustomobject]@{ pid = $_.Id; app = $_.ProcessName; title = $_.MainWindowTitle; hwnd = $_.MainWindowHandle.ToInt64() }',
  '};',
  'ConvertTo-Json -InputObject @($rows) -Compress',
].join(' ');

/** Turn the PowerShell JSON rows into a clean, sorted window list. */
function parseWindowList(rows, { excludePid = 0 } = {}) {
  const list = Array.isArray(rows) ? rows : rows && typeof rows === 'object' ? [rows] : [];
  const seen = new Set();
  const out = [];
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const pid = Number(row.pid) || 0;
    if (excludePid && pid === excludePid) continue;
    const title = String(row.title || '').replace(/\s+/g, ' ').trim();
    const app = String(row.app || '').trim();
    if (!title || title.length > 300) continue;
    if (SKIP_TITLES.test(title) || SKIP_APPS.test(app)) continue;
    if (seen.has(title)) continue;
    seen.add(title);
    out.push({ id: title, title, app: app || 'App', pid });
    if (out.length >= 80) break;
  }
  out.sort((a, b) => a.app.localeCompare(b.app) || a.title.localeCompare(b.title));
  return out;
}

/**
 * List visible application windows. Returns { windows, error }.
 * Never throws: on any problem the list is empty and error says why.
 */
function listWindows({ excludePid = 0, timeout = 8000 } = {}) {
  if (process.platform !== 'win32') return { windows: [], error: null };
  let res;
  try {
    res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCRIPT],
      { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
    );
  } catch (err) {
    return { windows: [], error: String((err && err.message) || err) };
  }
  if (res.error) return { windows: [], error: String(res.error.message || res.error) };
  const text = String(res.stdout || '').trim();
  if (!text) {
    if (res.status === 0) return { windows: [], error: null };
    const detail = String(res.stderr || '').trim().split(/\r?\n/)[0];
    return { windows: [], error: detail ? detail.slice(0, 200) : 'PowerShell could not list open windows.' };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { windows: [], error: 'Could not read the window list.' };
  }
  return { windows: parseWindowList(data, { excludePid }), error: null };
}

module.exports = {
  parseWindowList,
  listWindows,
};
