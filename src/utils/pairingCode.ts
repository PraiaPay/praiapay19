export const PAIRING_CODE_PREFIX = 'PRK';
export const PAIRING_CODE_SUFFIX_LENGTH = 8;
export const PAIRING_CODE_MAX_LENGTH = PAIRING_CODE_PREFIX.length + 1 + PAIRING_CODE_SUFFIX_LENGTH; // 12 (PRK-XXXXXXXX)
export const PAIRING_CODE_REGEX = /^PRK-[A-Z0-9]{8}$/;

/**
 * Formata a digitação no campo de pareamento do celular do atendente no padrão único PRK-XXXXXXXX (12 caracteres):
 * - Converte para maiúsculas e aceita apenas letras (A-Z) e números (0-9).
 * - Insere o hífen automaticamente logo após digitar "PRK".
 * - Permite apagar com Backspace a partir de "PRK-" sem prender o cursor.
 * - Limita exatamente a 8 caracteres alfanuméricos após o hífen (total de 12 caracteres).
 */
export function formatPairingCodeInput(rawValue: string, previousValue = ''): string {
  const upperRaw = String(rawValue || '').toUpperCase();
  const prevUpper = String(previousValue || '').toUpperCase();
  const alnum = upperRaw.replace(/[^A-Z0-9]/g, '');

  if (!alnum) {
    return '';
  }

  // Permite apagar o hífen automático com Backspace quando o valor anterior era "PRK-"
  if (
    prevUpper === `${PAIRING_CODE_PREFIX}-` &&
    upperRaw === PAIRING_CODE_PREFIX
  ) {
    return PAIRING_CODE_PREFIX.slice(0, 2);
  }

  if (alnum.startsWith(PAIRING_CODE_PREFIX)) {
    const suffix = alnum.slice(
      PAIRING_CODE_PREFIX.length,
      PAIRING_CODE_PREFIX.length + PAIRING_CODE_SUFFIX_LENGTH
    );
    return `${PAIRING_CODE_PREFIX}-${suffix}`;
  }

  // Enquanto o atendente ainda está digitando "P", "PR" ou corrigindo o prefixo
  return alnum.slice(0, PAIRING_CODE_PREFIX.length + PAIRING_CODE_SUFFIX_LENGTH);
}

/**
 * Formata conteúdo colado no campo de pareamento:
 * - Se o texto colado contiver "PRK" (com ou sem hífen, espaços ou texto ao redor),
 *   extrai e formata no padrão único PRK-XXXXXXXX (12 caracteres).
 * - Caso contrário (ex.: colou apenas os 8 caracteres após "PRK-"), mescla na posição
 *   atual do campo e aplica a máscara padrão.
 */
export function formatPastedPairingCode(
  pastedText: string,
  currentValue = '',
  selectionStart: number | null = null,
  selectionEnd: number | null = null
): string {
  const upperPasted = String(pastedText || '').toUpperCase();
  const prkMatch = upperPasted.match(/PRK[^A-Z0-9]*([A-Z0-9\s-]*)/);
  if (prkMatch) {
    const candidateAlnum = `${PAIRING_CODE_PREFIX}${prkMatch[1].replace(/[^A-Z0-9]/g, '')}`;
    return formatPairingCodeInput(candidateAlnum, '');
  }

  const start = selectionStart !== null && selectionStart >= 0 ? selectionStart : currentValue.length;
  const end = selectionEnd !== null && selectionEnd >= start ? selectionEnd : start;
  const merged = currentValue.slice(0, start) + upperPasted + currentValue.slice(end);
  return formatPairingCodeInput(merged, '');
}

/**
 * Normaliza código para validação e envio ao backend:
 * - Converte "PRK4107D37A" ou " prk-4107d37a " para "PRK-4107D37A".
 * - Preserva outros códigos já prefixados com "PRK-" (ex.: fixtures de testes de expiração).
 */
export function normalizePairingCode(rawCode: string): string {
  const trimmedUpper = String(rawCode || '').trim().toUpperCase();
  if (!trimmedUpper) return '';

  const alnum = trimmedUpper.replace(/[^A-Z0-9]/g, '');
  if (alnum.startsWith(PAIRING_CODE_PREFIX)) {
    const suffix = alnum.slice(PAIRING_CODE_PREFIX.length);
    if (
      suffix.length === PAIRING_CODE_SUFFIX_LENGTH &&
      trimmedUpper.replace(/[-\s]/g, '') === alnum
    ) {
      return `${PAIRING_CODE_PREFIX}-${suffix}`;
    }
  }

  return trimmedUpper;
}

export function isValidPairingCode(rawCode: string): boolean {
  return PAIRING_CODE_REGEX.test(normalizePairingCode(rawCode));
}
