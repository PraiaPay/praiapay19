import QRCode from 'qrcode';

export interface PrintableQrBadgeInput {
  kioskName: string;
  kioskBeach?: string;
  kioskCity?: string;
  umbrellaNumber: number;
  qrVersion: number;
  qrDataUrl: string;
}

export interface ZipFileEntryInput {
  name: string;
  data: Uint8Array;
}

export interface ParsedZipEntry {
  name: string;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Uint8Array;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_MAGIC.length) return false;
  return PNG_MAGIC.every((b, idx) => bytes[idx] === b);
}

export function slugifyKioskName(name: string): string {
  const normalized = (name || 'quiosque')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized || 'quiosque';
}

export function buildQrPngFilename(
  kioskName: string,
  umbrellaNumber: number,
  qrVersion: number
): string {
  const slug = slugifyKioskName(kioskName);
  const numStr = String(umbrellaNumber).padStart(3, '0');
  return `qr-${slug}-guarda-sol-${numStr}-v${qrVersion}.png`;
}

export function buildQrZipFilename(kioskName: string): string {
  const slug = slugifyKioskName(kioskName);
  return `qrcodes-${slug}.zip`;
}

export function buildUmbrellaQrScanUrl(origin: string | undefined, token: string): string {
  const fallbackOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://praiapay.app';
  const cleanOrigin = (origin || fallbackOrigin).replace(/\/$/, '');
  return `${cleanOrigin}/?app=cliente&qr=${encodeURIComponent(token)}`;
}

export async function generateQrCodePngDataUrl(scanUrl: string, widthPx = 512): Promise<string> {
  return QRCode.toDataURL(scanUrl, {
    width: widthPx,
    margin: 2,
    errorCorrectionLevel: 'H',
    color: {
      dark: '#020617',
      light: '#FFFFFF',
    },
  });
}

export function dataUrlToUint8Array(dataUrl: string): Uint8Array {
  const commaIdx = dataUrl.indexOf(',');
  const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;

  if (typeof atob === 'function') {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  return Uint8Array.from(Buffer.from(base64, 'base64'));
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = src;
  });
}

/**
 * Gera PNG de alta legibilidade da plaqueta com nome do quiosque e número do guarda-sol.
 * Em ambientes sem HTML5 Canvas (testes headless), retorna o próprio PNG do QR Code.
 */
export async function renderPrintableBadgePngDataUrl(
  input: PrintableQrBadgeInput
): Promise<string> {
  if (typeof document === 'undefined') {
    return input.qrDataUrl;
  }

  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return input.qrDataUrl;

    const W = 720;
    const H = 940;
    canvas.width = W;
    canvas.height = H;

    // Fundo branco de alto contraste
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, W, H);

    // Moldura externa sólida
    ctx.strokeStyle = '#0F172A';
    ctx.lineWidth = 14;
    ctx.strokeRect(24, 24, W - 48, H - 48);

    // Faixa superior
    ctx.fillStyle = '#0F172A';
    ctx.fillRect(24, 24, W - 48, 128);

    ctx.fillStyle = '#38BDF8';
    ctx.font = 'bold 24px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('PRAIAPAY · AUTOATENDIMENTO', W / 2, 74);

    ctx.fillStyle = '#FFFFFF';
    ctx.font = 'bold 34px sans-serif';
    const cleanKioskName = (input.kioskName || 'Quiosque').slice(0, 32).toUpperCase();
    ctx.fillText(cleanKioskName, W / 2, 122);

    // Localização
    const locationLine = [input.kioskBeach, input.kioskCity].filter(Boolean).join(' · ');
    if (locationLine) {
      ctx.fillStyle = '#334155';
      ctx.font = '600 22px sans-serif';
      ctx.fillText(locationLine.slice(0, 44), W / 2, 194);
    }

    // Imagem do QR Code
    const qrImg = await loadImageElement(input.qrDataUrl);
    const qrSize = 480;
    const qrX = (W - qrSize) / 2;
    const qrY = 225;
    ctx.strokeStyle = '#0F172A';
    ctx.lineWidth = 4;
    ctx.strokeRect(qrX - 12, qrY - 12, qrSize + 24, qrSize + 24);
    ctx.drawImage(qrImg, qrX, qrY, qrSize, qrSize);

    // Identificação do Guarda-Sol
    ctx.fillStyle = '#020617';
    ctx.font = '900 58px monospace';
    ctx.fillText(`GUARDA-SOL #${input.umbrellaNumber}`, W / 2, 792);

    ctx.fillStyle = '#475569';
    ctx.font = 'bold 22px sans-serif';
    ctx.fillText('Aponte a câmera do celular para abrir a comanda', W / 2, 842);

    ctx.fillStyle = '#64748B';
    ctx.font = 'bold 18px monospace';
    ctx.fillText(`VERSÃO QR v${input.qrVersion}`, W / 2, 884);

    return canvas.toDataURL('image/png');
  } catch {
    return input.qrDataUrl;
  }
}

function getDosDateTime(date = new Date()): { time: number; dateVal: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const time = (hours << 11) | (minutes << 5) | seconds;
  const dateVal = ((year - 1980) << 9) | (month << 5) | day;
  return { time, dateVal };
}

/**
 * Empacota arquivos PNG já comprimidos em um arquivo ZIP padrão PKZIP (método STORE).
 * Retorna um Uint8Array válido e verificável por qualquer utilitário ZIP padrão.
 */
export function buildZipArchive(files: ZipFileEntryInput[]): Uint8Array {
  const encoder = new TextEncoder();
  const { time, dateVal } = getDosDateTime();

  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const data = file.data;
    const crc = computeCrc32(data);

    // Local file header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // Compression method: 0 (STORE)
    lv.setUint16(10, time, true);
    lv.setUint16(12, dateVal, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true); // Compressed size
    lv.setUint32(22, data.length, true); // Uncompressed size
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // Extra field length
    localHeader.set(nameBytes, 30);

    localChunks.push(localHeader, data);

    // Central directory header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central file header signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // Compression method: 0 (STORE)
    cv.setUint16(12, time, true);
    cv.setUint16(14, dateVal, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // Extra length
    cv.setUint16(32, 0, true); // Comment length
    cv.setUint16(34, 0, true); // Disk number start
    cv.setUint16(36, 0, true); // Internal attributes
    cv.setUint32(38, 0, true); // External attributes
    cv.setUint32(42, offset, true); // Relative offset of local header
    centralHeader.set(nameBytes, 46);

    centralChunks.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralSize = centralChunks.reduce((acc, c) => acc + c.length, 0);

  // End of central directory record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // EOCD signature
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLength = offset + centralSize + eocd.length;
  const result = new Uint8Array(totalLength);
  let cursor = 0;

  for (const chunk of localChunks) {
    result.set(chunk, cursor);
    cursor += chunk.length;
  }
  for (const chunk of centralChunks) {
    result.set(chunk, cursor);
    cursor += chunk.length;
  }
  result.set(eocd, cursor);

  return result;
}

/**
 * Parser utilitário (usado em validação/testes) para ler arquivos STORE de um ZIP.
 */
export function parseZipArchiveEntries(zipBytes: Uint8Array): ParsedZipEntry[] {
  const decoder = new TextDecoder();
  const dv = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const entries: ParsedZipEntry[] = [];
  let cursor = 0;

  while (cursor + 30 <= zipBytes.length) {
    const sig = dv.getUint32(cursor, true);
    if (sig !== 0x04034b50) break;

    const crc32 = dv.getUint32(cursor + 14, true);
    const compressedSize = dv.getUint32(cursor + 18, true);
    const uncompressedSize = dv.getUint32(cursor + 22, true);
    const nameLen = dv.getUint16(cursor + 26, true);
    const extraLen = dv.getUint16(cursor + 28, true);

    const nameStart = cursor + 30;
    const nameEnd = nameStart + nameLen;
    const dataStart = nameEnd + extraLen;
    const dataEnd = dataStart + compressedSize;

    const name = decoder.decode(zipBytes.subarray(nameStart, nameEnd));
    const data = zipBytes.slice(dataStart, dataEnd);

    entries.push({
      name,
      crc32,
      compressedSize,
      uncompressedSize,
      data,
    });

    cursor = dataEnd;
  }

  return entries;
}

export function triggerUint8ArrayDownload(
  bytes: Uint8Array,
  filename: string,
  mimeType: string
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}
