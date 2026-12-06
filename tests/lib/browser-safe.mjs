// Browser-safety check for the `src/` tree.
//
// `index.html` loads `src/main.js` as `<script type="module">` in a real
// browser.  If any module reachable from there imports a Node built-in
// (`node:fs`, `fs`, `path`, `crypto`, …) or uses `Buffer`, the whole page dies
// at load time with no visible error — the emulator simply never starts (that
// is exactly what happened when `src/soc/esp32s3.js` imported
// ../../tools/nvs-image.mjs, whose CLI wrapper imports node:fs).
//
// This module walks the import graph of src/ and reports every violation, so a
// test can fail on the spot instead of the user finding a blank page.
import fs from 'node:fs';
import path from 'node:path';

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http',
  'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'timers',
  'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads',
  'zlib',
]);

/**
 * Walk every .js file under `srcDir`, parse its import/export-from specifiers
 * and return the violations plus the reachable module count.
 */
export function checkBrowserSafe(srcDir = 'src', rootDir = '.') {
  const violations = [];
  const seen = new Set();
  const queue = [path.join(srcDir, 'main.js')];

  const resolve = (fromFile, spec) => {
    if (spec.startsWith('.')) {
      const p = path.resolve(path.dirname(fromFile), spec);
      return fs.existsSync(p) ? p : null;
    }
    return null;
  };

  const builtinOf = (spec) => {
    if (spec.startsWith('node:')) return spec.slice(5).split('/')[0];
    const base = spec.split('/')[0];
    return NODE_BUILTINS.has(base) ? base : null;
  };

  while (queue.length) {
    const file = queue.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const re = /(?:^|\n)\s*(?:import|export)\b[^;]*?from\s*['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(text))) {
      const spec = m[1];
      const builtin = builtinOf(spec);
      if (builtin) {
        violations.push({ file, spec, why: `imports Node built-in "${spec}"` });
        continue;
      }
      if (spec.startsWith('.')) {
        const target = resolve(file, spec);
        if (!target) {
          violations.push({ file, spec, why: `imports "${spec}" which does not exist` });
        } else if (!target.startsWith(path.resolve(srcDir))) {
          // Reaching outside src/ is how node:fs leaked in through tools/.
          violations.push({ file, spec, why: `imports outside src/ ("${spec}")` });
          queue.push(target); // keep walking: report what it drags in
        } else {
          queue.push(target);
        }
      } else {
        violations.push({ file, spec, why: `bare import "${spec}" is not resolvable in a browser` });
      }
    }
    // `require()` and `Buffer` have no browser meaning either.
    if (/\brequire\s*\(/.test(text)) violations.push({ file, why: 'uses require()' });
    if (/\bBuffer\.(alloc|from|isBuffer)\b/.test(text)) violations.push({ file, why: 'uses Buffer' });
  }
  return { violations, modules: [...seen] };
}
