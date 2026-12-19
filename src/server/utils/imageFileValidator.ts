/**
 * PRAIAPAY — Validador Estrito de Arquivos de Imagem
 * 
 * Validação em profundidade contra upload de arquivos maliciosos ou mascarados:
 * 1. Tamanho do buffer (máximo 5 MB por padrão).
 * 2. Tipo MIME declarado (JPEG, PNG, WebP).
 * 3. Assinatura binária real do arquivo (Magic Bytes).
 * 4. Rejeição de discrepâncias entre tipo declarado e assinatura real.
 */

export const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

export interface ImageValidationResult {
  isValid: boolean;
  detectedMime: string;
  sizeBytes: number;
  error?: string;
}

/**
 * Detecta o formato real do arquivo através dos "Magic Bytes" do início do buffer.
 */
export function detectImageMagicBytes(buffer: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (!buffer || buffer.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: RIFF [4 bytes tamanho] WEBP
  // bytes 0-3: 'RIFF' (0x52, 0x49, 0x46, 0x46)
  // bytes 8-11: 'WEBP' (0x57, 0x45, 0x42, 0x50)
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * Validação rigorosa de arquivo de imagem (Buffer + MIME declarado).
 */
export function validateImageFile(
  buffer: Buffer,
  declaredMimeType: string,
  maxSizeBytes = MAX_IMAGE_SIZE_BYTES
): ImageValidationResult {
  const sizeBytes = buffer ? buffer.length : 0;

  if (!buffer || sizeBytes === 0) {
    return {
      isValid: false,
      detectedMime: '',
      sizeBytes: 0,
      error: 'Arquivo de imagem vazio ou não fornecido.',
    };
  }

  if (sizeBytes > maxSizeBytes) {
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2);
    const maxMb = (maxSizeBytes / (1024 * 1024)).toFixed(0);
    return {
      isValid: false,
      detectedMime: '',
      sizeBytes,
      error: `Tamanho da imagem (${sizeMb} MB) excede o limite máximo permitido de ${maxMb} MB.`,
    };
  }

  const cleanDeclared = (declaredMimeType || '').trim().toLowerCase();
  const normalizedDeclared = cleanDeclared === 'image/jpg' ? 'image/jpeg' : cleanDeclared;

  const allowedMimes = ['image/jpeg', 'image/png', 'image/webp'];
  if (!allowedMimes.includes(normalizedDeclared)) {
    return {
      isValid: false,
      detectedMime: '',
      sizeBytes,
      error: `Formato de imagem "${declaredMimeType}" não suportado. Utilize JPEG, PNG ou WebP.`,
    };
  }

  const detectedMime = detectImageMagicBytes(buffer);
  if (!detectedMime) {
    return {
      isValid: false,
      detectedMime: '',
      sizeBytes,
      error: 'Assinatura binária do arquivo inválida ou formato de imagem não reconhecido.',
    };
  }

  if (detectedMime !== normalizedDeclared) {
    return {
      isValid: false,
      detectedMime,
      sizeBytes,
      error: `Discrepância de segurança: o arquivo foi declarado como "${declaredMimeType}", mas o conteúdo real é "${detectedMime}". Upload rejeitado por segurança.`,
    };
  }

  return {
    isValid: true,
    detectedMime,
    sizeBytes,
  };
}
