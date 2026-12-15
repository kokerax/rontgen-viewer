// Dentsply Sirona GALILEOS native volume packages (the "GWG..." CD folder
// that ships with its Windows-only GALILEOS Viewer). Verified layout:
//   <scan>_vol_0        gzip-compressed XML (<FBPParams>) with the volume
//                       size, voxel size and value range
//   <scan>_vol_0_NNN    one gzip-compressed axial slice per file, raw
//                       little-endian unsigned 16-bit pixels, VolSizeX x VolSizeY
//   *.gwg               encrypted project container (ignored)
// Slice numbering runs from the top of the head downwards. Decoding runs
// locally in the browser (DecompressionStream); nothing is uploaded.

const SLICE_NAME = /^(.+_vol_\d+)_(\d{3,4})$/;
const HEADER_NAME = /^(.+_vol_\d+)$/;

export function galileosSliceInfo(name){
  const m = SLICE_NAME.exec(name);
  return m ? {volume: m[1], index: Number(m[2])} : null;
}

export function isGalileosHeaderName(name){
  return HEADER_NAME.test(name) && !SLICE_NAME.test(name);
}

export function isGalileosName(name){
  return !!galileosSliceInfo(name) || isGalileosHeaderName(name);
}

// gzip member header: 1f 8b, deflate
export function sniffGzip(head){
  return head.length >= 3 && head[0] === 0x1f && head[1] === 0x8b && head[2] === 8;
}

async function gunzip(file){
  if (typeof DecompressionStream === 'undefined') throw new Error('galileos: no DecompressionStream');
  const bytes = await file.arrayBuffer();
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

function xmlNumber(xml, tag){
  const m = new RegExp(`<${tag}>\\s*([-+0-9.eE]+)\\s*</${tag}>`).exec(xml);
  return m ? Number(m[1]) : NaN;
}

// Reads and validates the volume description from the `<scan>_vol_N` file.
export async function readGalileosHeader(file){
  const xml = new TextDecoder('utf-8').decode(await gunzip(file));
  if (!xml.includes('<FBPParams>')) throw new Error('galileos: not a volume header');
  const info = {
    cols: xmlNumber(xml, 'VolSizeX'),
    rows: xmlNumber(xml, 'VolSizeY'),
    count: xmlNumber(xml, 'VolSizeZ'),
    spacing: [xmlNumber(xml, 'VoxelSizeX'), xmlNumber(xml, 'VoxelSizeY'), xmlNumber(xml, 'VoxelSizeZ')]
  };
  const sizesOk = [info.cols, info.rows, info.count].every(v => Number.isInteger(v) && v >= 40 && v <= 2048);
  const spacingOk = info.spacing.every(v => Number.isFinite(v) && v > 0.01 && v < 5);
  if (!sizesOk || !spacingOk) throw new Error('galileos: invalid volume header');
  return info;
}

export async function readGalileosFrame(file, info){
  const buffer = await gunzip(file);
  if (buffer.byteLength !== info.rows * info.cols * 2) throw new Error('galileos: unexpected slice size');
  return {pixels: new Uint16Array(buffer), rows: info.rows, cols: info.cols, spacing: info.spacing};
}
