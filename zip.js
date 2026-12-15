// Minimal zip reader working on File slices, so multi-gigabyte archives
// (WeTransfer CBCT exports) open without loading the whole archive into
// memory. Stored entries become lazy File views of the archive; deflated
// entries are inflated with the browser's DecompressionStream.

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

export function isZipFile(file){
  return /\.zip$/i.test(file.name) || file.type === 'application/zip' ||
    file.type === 'application/x-zip-compressed';
}

async function readBytes(blob, start, end){
  return new DataView(await blob.slice(start, end).arrayBuffer());
}

function u64(view, off){
  return view.getUint32(off, true) + view.getUint32(off + 4, true) * 0x100000000;
}

async function findCentralDirectory(zip){
  const tailLen = Math.min(zip.size, 65535 + 22 + 20);
  const tailStart = zip.size - tailLen;
  const tail = await readBytes(zip, tailStart, zip.size);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: end of central directory not found');
  let count = tail.getUint16(eocd + 10, true);
  let size = tail.getUint32(eocd + 12, true);
  let offset = tail.getUint32(eocd + 16, true);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || tail.getUint32(loc, true) !== ZIP64_LOCATOR_SIG) {
      throw new Error('zip: zip64 locator not found');
    }
    const z64Offset = u64(tail, loc + 8);
    const z64 = await readBytes(zip, z64Offset, z64Offset + 56);
    if (z64.getUint32(0, true) !== ZIP64_EOCD_SIG) throw new Error('zip: bad zip64 record');
    count = u64(z64, 32);
    size = u64(z64, 40);
    offset = u64(z64, 48);
  }
  return {count, size, offset};
}

function parseEntries(cd, count){
  const utf8 = new TextDecoder('utf-8');
  const entries = [];
  let p = 0;
  for (let n = 0; n < count && p + 46 <= cd.byteLength; n++) {
    if (cd.getUint32(p, true) !== CD_SIG) throw new Error('zip: bad central directory');
    const flags = cd.getUint16(p + 8, true);
    const method = cd.getUint16(p + 10, true);
    let compSize = cd.getUint32(p + 20, true);
    let size = cd.getUint32(p + 24, true);
    const nameLen = cd.getUint16(p + 28, true);
    const extraLen = cd.getUint16(p + 30, true);
    const commentLen = cd.getUint16(p + 32, true);
    let localOffset = cd.getUint32(p + 42, true);
    const name = utf8.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));
    // zip64 extra field carries the values that overflowed 32 bits
    let e = p + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = cd.getUint16(e, true);
      const len = cd.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) { size = u64(cd, q); q += 8; }
        if (compSize === 0xffffffff) { compSize = u64(cd, q); q += 8; }
        if (localOffset === 0xffffffff) { localOffset = u64(cd, q); }
      }
      e += 4 + len;
    }
    entries.push({name, flags, method, compSize, size, localOffset});
    p = extraEnd + commentLen;
  }
  return entries;
}

// Reads the first `n` inflated bytes of a deflated entry.
async function inflateHead(raw, n){
  const reader = raw.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const out = new Uint8Array(n);
  let got = 0;
  try {
    while (got < n) {
      const {value, done} = await reader.read();
      if (done) break;
      const take = Math.min(value.length, n - got);
      out.set(value.subarray(0, take), got);
      got += take;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return out.subarray(0, got);
}

// A single forward reader retains only its current output chunk. Reading
// backwards restarts decompression; it never creates the complete inflated file.
function inflatedRanges(raw, size){
  let reader = null, chunk = null, chunkStart = 0, position = 0;
  let queue = Promise.resolve();
  async function read(start, end){
    start = Math.max(0, Math.min(size, start));
    end = Math.max(start, Math.min(size, end));
    if (!reader || start < chunkStart) {
      if (reader) await reader.cancel().catch(() => {});
      reader = raw.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      chunk = null; chunkStart = position = 0;
    }
    const output = new Uint8Array(end - start);
    let copied = 0;
    while (copied < output.length) {
      if (!chunk || start + copied >= chunkStart + chunk.length) {
        const next = await reader.read();
        if (next.done) throw new Error('zip: truncated inflated entry');
        chunk = next.value;
        chunkStart = position;
        position += chunk.length;
        continue;
      }
      const offset = start + copied - chunkStart;
      const take = Math.min(chunk.length - offset, output.length - copied);
      output.set(chunk.subarray(offset, offset + take), copied);
      copied += take;
    }
    return output.buffer;
  }
  return (start, end) => {
    const result = queue.then(() => read(start, end));
    queue = result.catch(() => {});
    return result;
  };
}

// File-like decompressed archive view. Its slices and streams read bounded
// ranges, so a ZIP inside a deflated ZIP does not become a giant ArrayBuffer.
function rangeView(readRange, size, name, start = 0){
  return {
    name, size,
    arrayBuffer: () => readRange(start, start + size),
    slice(from = 0, to = size) {
      from = from < 0 ? Math.max(0, size + from) : Math.min(size, from);
      to = to < 0 ? Math.max(0, size + to) : Math.min(size, to);
      return rangeView(readRange, Math.max(0, to - from), name, start + from);
    },
    stream() {
      let offset = 0;
      return new ReadableStream({
        async pull(controller) {
          if (offset >= size) { controller.close(); return; }
          const end = Math.min(size, offset + 65536);
          const bytes = await readRange(start + offset, start + end);
          offset = end;
          controller.enqueue(new Uint8Array(bytes));
        }
      });
    }
  };
}

// These are bundled Windows applications, not the patient's image archives.
const VIEWER_ZIP = /(?:^|[\\/])(?:CDViewer(?:32|64)?|SimpleViewerOrg|SimpleViewerLite)\.zip$/i;

// Returns archive entries with `relativePath` (archive path). Large deflated
// archives use file-like lazy entries so only one image is inflated at a time.
// `options.skipName(name)` drops entries by name; `options.sniff(head)`
// sees the first 132 bytes of a compressed entry and decides whether it
// is worth inflating (vendor volumes can be close to a gigabyte).
export async function extractZip(zip, onProgress, options = {}){
  return extractZipLayer(zip, onProgress, options, 0, '', {entries: 0, nestedBytes: 0});
}

async function extractZipLayer(zip, onProgress, options, depth, prefix, budget){
  if (depth > 4) throw new Error('zip: nested archive limit');
  const {count, size, offset} = await findCentralDirectory(zip);
  budget.entries += count;
  if (budget.entries > 25000 || size > 16 * 1024 * 1024) throw new Error('zip: nested archive limit');
  const cd = await readBytes(zip, offset, offset + size);
  const entries = parseEntries(cd, count).filter(en =>
    !/[\\/]$/.test(en.name) && !/(^|[\\/])__MACOSX[\\/]/.test(en.name));
  const nntViewer = entries.some(en => /(?:^|[\\/])nntviewer\.exe$/i.test(en.name) ||
    /\.a\d{3,4}$/i.test(en.name));
  const galileos = entries.some(en => /\.gwg$/i.test(en.name) || /_vol_\d+_\d{3,4}$/.test(en.name));
  options.onArchiveInfo?.({nntViewer, galileos});
  const inflated = entries.reduce((sum, en) => sum +
    (en.method === 8 && !(options.skipName && options.skipName(en.name.split('/').pop())) ? en.size : 0), 0);
  const lazyDeflate = nntViewer || galileos || inflated > (options.maxInflatedBytes || 128 * 1024 * 1024);
  const stored = entries.reduce((sum, en) => sum +
    (en.method === 0 && !(options.skipName && options.skipName(en.name.split('/').pop())) ? en.size : 0), 0);
  const lazyStored = nntViewer || galileos || stored > (options.maxInflatedBytes || 128 * 1024 * 1024);

  const out = [];
  for (let i = 0; i < entries.length; i++) {
    const en = entries[i];
    if (onProgress && (i % 20 === 0 || i === entries.length - 1)) onProgress(i + 1, entries.length, {depth});
    const path = en.name.replaceAll('\\', '/');
    const base = path.slice(path.lastIndexOf('/') + 1);
    const nested = /\.zip$/i.test(base);
    if (nested && VIEWER_ZIP.test(path)) continue;
    if (!nested && options.skipName && options.skipName(base)) continue;
    if (en.flags & 1) throw new Error('zip: encrypted');
    const local = await readBytes(zip, en.localOffset, en.localOffset + 30);
    if (local.getUint32(0, true) !== LOCAL_SIG) throw new Error('zip: bad local header');
    const dataStart = en.localOffset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
    const raw = zip.slice(dataStart, dataStart + en.compSize);
    if (nested) {
      budget.nestedBytes += en.size;
      if (budget.nestedBytes > 8 * 1024 * 1024 * 1024) throw new Error('zip: nested archive limit');
      let archive;
      if (en.method === 0) {
        // CT.zip is often stored verbatim in a CD package. Keep only offsets
        // into the original file; never copy this entire archive into RAM.
        archive = {name: base, size: en.size,
          slice: (start = 0, end = en.size) => zip.slice(dataStart + start, dataStart + end)};
      } else if (en.method === 8) {
        if (typeof DecompressionStream === 'undefined') throw new Error('zip: no DecompressionStream');
        archive = rangeView(inflatedRanges(raw, en.size), en.size, base);
      } else continue;
      const images = await extractZipLayer(archive, onProgress, options, depth + 1, prefix + path + '/', budget);
      for (const image of images) out.push(image);
      continue;
    }
    const relativePath = prefix + path;
    let blob;
    if (en.method === 0) {
      if (options.sniff && !options.sniff(new Uint8Array(await raw.slice(0, 132).arrayBuffer()), base)) continue;
      if (lazyStored) {
        // On mobile WebKit, wrapping every slice in a File can retain the
        // entire multi-gigabyte archive. Keep only archive offsets instead.
        out.push({
          name: base, size: en.size, relativePath,
          streamSource: zip, streamIndex: dataStart,
          arrayBuffer: () => zip.slice(dataStart, dataStart + en.size).arrayBuffer(),
          slice(start = 0, end = en.size) {
            return zip.slice(dataStart + start, dataStart + end);
          }
        });
        continue;
      }
      blob = raw;
    } else if (en.method === 8) {
      if (typeof DecompressionStream === 'undefined') throw new Error('zip: no DecompressionStream');
      const head = await inflateHead(raw, 132);
      if (options.sniff && !options.sniff(head, base)) continue;
      // Vendor archives also contain giant .vol/.pak companions. Sniff first;
      // retained DICOM entries can then be read by range under the buffer limit.
      if (lazyDeflate) {
        // A file-like view: inflate only the entry currently being scanned.
        // Keeping hundreds of inflated Blobs alive can terminate mobile Safari.
        const readRange = inflatedRanges(raw, en.size);
        const inflate = () => {
          if (options.maxInflatedBytes && en.size > options.maxInflatedBytes) {
            throw new Error('dicom: mobile memory limit');
          }
          return new Response(raw.stream().pipeThrough(
            new DecompressionStream('deflate-raw'))).arrayBuffer();
        };
        out.push({
          name: base, size: en.size, relativePath,
          streamSource: zip, streamIndex: dataStart,
          arrayBuffer: inflate,
          slice(start = 0, end = en.size) {
            if (start === 0 && end <= head.length) return new Blob([head.subarray(0, end)]);
            return {arrayBuffer: () => readRange(start, end)};
          }
        });
        continue;
      }
      blob = await new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
    } else {
      // unsupported compression (e.g. deflate64, bzip2): skip the entry
      continue;
    }
    // A stored entry in a compressed nested archive may be a range view,
    // rather than a native Blob. Materialize only this small image here.
    const file = new File([blob instanceof Blob ? blob : await blob.arrayBuffer()], base);
    try { Object.defineProperty(file, 'relativePath', {value: relativePath}); } catch (err) { /* read-only */ }
    out.push(file);
  }
  return out;
}
