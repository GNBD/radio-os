// NVS partition image writer — CLI wrapper.
//
// The image format lives in `src/soc/nvs-image.js` because `src/` is what the
// browser loads as an ES module (`index.html` → `src/main.js`): that file must
// stay free of Node built-ins and of Buffer.  This wrapper is the only place
// that touches the filesystem, and it is never imported by the emulator core.
//
//   node tools/nvs-image.mjs out.bin
//   const { provisionedSettingsImage } = await import('../src/soc/nvs-image.js');
import fs from 'node:fs';
import {
  provisionedSettingsImage, settingsBlob, STORAGE_NS,
} from '../src/soc/nvs-image.js';

// Re-export the whole format so existing tests can keep importing this path.
export * from '../src/soc/nvs-image.js';

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = process.argv[2] || 'settings-nvs.bin';
  const image = provisionedSettingsImage({ sectors: 32 });
  fs.writeFileSync(out, image);
  console.log(`wrote ${out} (${image.length} bytes): namespace "${STORAGE_NS}", `
    + `key "setup"=1, key "settings"=${settingsBlob().length} B blob`);
}
