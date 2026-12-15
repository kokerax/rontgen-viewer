// RAR (v4/v5) reader for CD/DVD tomography packages sent as .rar
// (e.g. Lucion/CDViewer exports). Decompression runs locally in WebAssembly
// (node-unrar-js, vendored); nothing is uploaded. Viewer programs, DLLs and
// installers inside the package are skipped by name before decompression.

import {createExtractorFromData} from './vendor/unrar/unrar.min.js?v=2.0.2';

let wasmPromise = null;
function loadWasm(){
  wasmPromise ||= fetch(new URL('./vendor/unrar/unrar.wasm', import.meta.url))
    .then(r => { if (!r.ok) throw new Error('rar: wasm load failed'); return r.arrayBuffer(); });
  return wasmPromise;
}

export function isRarFile(file){
  return /\.rar$/i.test(file.name) || file.type === 'application/vnd.rar' ||
    file.type === 'application/x-rar-compressed' || file.type === 'application/x-rar';
}

// Windows viewer payloads and other companions that are never images.
const SKIP = /\.(?:exe|dll|msi|ocx|cab|chm|hlp|ini|inf|xml|html?|txt|pdf|ico|bmp|png|gif|jpe?g|mde|mdb|manifest|cat|lng|zip|rar|7z|sys|bat|cmd|js|css|qm|gwg)$/i;

// Returns File objects (with `relativePath`) for every entry that looks like
// an image (DICOM or NNT). `options.skipName(name)` and `options.sniff(head)`
// follow the zip reader's contract.
export async function extractRar(rar, onProgress, options = {}){
  const [wasmBinary, data] = await Promise.all([loadWasm(), rar.arrayBuffer()]);
  let extractor;
  try {
    extractor = await createExtractorFromData({wasmBinary, data});
  } catch (err) {
    throw new Error(/password|encrypt/i.test(err?.reason || err?.message || '') ? 'rar: encrypted' : 'rar: ' + (err?.reason || err?.message || err));
  }
  const headers = [...extractor.getFileList().fileHeaders].filter(h => !h.flags.directory);
  if (headers.some(h => h.flags.encrypted)) throw new Error('rar: encrypted');
  const nntViewer = headers.some(h => /(?:^|[\\/])nntviewer\.exe$/i.test(h.name) || /\.a\d{3,4}$/i.test(h.name));
  const galileos = headers.some(h => /\.gwg$/i.test(h.name) || /_vol_\d+_\d{3,4}$/.test(h.name));
  options.onArchiveInfo?.({nntViewer, galileos});
  const wanted = new Set(headers.filter(h => {
    const base = h.name.replaceAll('\\', '/').split('/').pop();
    return !SKIP.test(base) && !(options.skipName && options.skipName(base));
  }).map(h => h.name));
  const total = wanted.size;
  const out = [];
  let i = 0;
  const {files} = extractor.extract({files: h => wanted.has(h.name)});
  for (const entry of files) {
    i++;
    if (onProgress && (i % 20 === 0 || i === total)) onProgress(i, total, {depth: 0});
    const bytes = entry.extraction;
    if (!bytes) continue;
    const path = entry.fileHeader.name.replaceAll('\\', '/');
    if (options.sniff && !options.sniff(bytes.subarray(0, 132), path.slice(path.lastIndexOf('/') + 1))) continue;
    const file = new File([bytes], path.slice(path.lastIndexOf('/') + 1));
    try { Object.defineProperty(file, 'relativePath', {value: path}); } catch (err) { /* read-only */ }
    out.push(file);
  }
  return out;
}
