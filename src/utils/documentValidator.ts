/**
 * Utilitários de Validação e Formatação de CPF e CNPJ
 * Implementa validação algorítmica real (Módulo 11 dos dígitos verificadores)
 * em conformidade com as regras da Receita Federal do Brasil.
 */

export function cleanDocument(value: string): string {
  return value.replace(/\D/g, '');
}

/**
 * Valida se um CPF é matematicamente válido segundo o algoritmo Módulo 11.
 */
export function validateCPF(cpf: string): boolean {
  const digits = cleanDocument(cpf);

  // CPF deve ter exatamente 11 dígitos
  if (digits.length !== 11) {
    return false;
  }

  // Rejeita sequências conhecidas de dígitos iguais (ex: 000.000.000-00, 111.111.111-11, etc.)
  if (/^(\d)\1{10}$/.test(digits)) {
    return false;
  }

  // Cálculo do 1º dígito verificador
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += parseInt(digits.charAt(i), 10) * (10 - i);
  }
  let rev = 11 - (sum % 11);
  const firstDigit = rev >= 10 ? 0 : rev;

  if (firstDigit !== parseInt(digits.charAt(9), 10)) {
    return false;
  }

  // Cálculo do 2º dígito verificador
  sum = 0;
  for (let i = 0; i < 10; i++) {
    sum += parseInt(digits.charAt(i), 10) * (11 - i);
  }
  rev = 11 - (sum % 11);
  const secondDigit = rev >= 10 ? 0 : rev;

  if (secondDigit !== parseInt(digits.charAt(10), 10)) {
    return false;
  }

  return true;
}

/**
 * Valida se um CNPJ é matematicamente válido segundo o algoritmo Módulo 11.
 */
export function validateCNPJ(cnpj: string): boolean {
  const digits = cleanDocument(cnpj);

  // CNPJ deve ter exatamente 14 dígitos
  if (digits.length !== 14) {
    return false;
  }

  // Rejeita sequências conhecidas de dígitos iguais
  if (/^(\d)\1{13}$/.test(digits)) {
    return false;
  }

  // Cálculo do 1º dígito verificador
  const weights1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += parseInt(digits.charAt(i), 10) * weights1[i];
  }
  let rest = sum % 11;
  const firstDigit = rest < 2 ? 0 : 11 - rest;

  if (firstDigit !== parseInt(digits.charAt(12), 10)) {
    return false;
  }

  // Cálculo do 2º dígito verificador
  const weights2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  sum = 0;
  for (let i = 0; i < 13; i++) {
    sum += parseInt(digits.charAt(i), 10) * weights2[i];
  }
  rest = sum % 11;
  const secondDigit = rest < 2 ? 0 : 11 - rest;

  if (secondDigit !== parseInt(digits.charAt(13), 10)) {
    return false;
  }

  return true;
}

/**
 * Aplica máscara de CPF: 000.000.000-00
 */
export function formatCPF(value: string): string {
  const digits = cleanDocument(value).slice(0, 11);
  if (digits.length <= 3) return digits;
  if (digits.length <= 6) return `${digits.slice(0, 3)}.${digits.slice(3)}`;
  if (digits.length <= 9) return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6)}`;
  return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9, 11)}`;
}

/**
 * Aplica máscara de CNPJ: 00.000.000/0000-00
 */
export function formatCNPJ(value: string): string {
  const digits = cleanDocument(value).slice(0, 14);
  if (digits.length <= 2) return digits;
  if (digits.length <= 5) return `${digits.slice(0, 2)}.${digits.slice(2)}`;
  if (digits.length <= 8) return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5)}`;
  if (digits.length <= 12) return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8)}`;
  return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12, 14)}`;
}

/**
 * Validação unificada que retorna estado booleano e mensagem de erro explicativa.
 */
export function validateDocument(
  doc: string,
  type: 'CPF' | 'CNPJ'
): { isValid: boolean; errorMessage?: string } {
  const digits = cleanDocument(doc);
  if (!digits) {
    return { isValid: false, errorMessage: `Por favor, informe o ${type}.` };
  }

  if (type === 'CPF') {
    if (digits.length !== 11) {
      return { isValid: false, errorMessage: 'O CPF deve conter exatamente 11 dígitos numéricos.' };
    }
    const valid = validateCPF(digits);
    return {
      isValid: valid,
      errorMessage: valid ? undefined : 'CPF inválido. Verifique os dígitos digitados.',
    };
  }

  if (digits.length !== 14) {
    return { isValid: false, errorMessage: 'O CNPJ deve conter exatamente 14 dígitos numéricos.' };
  }
  const valid = validateCNPJ(digits);
  return {
    isValid: valid,
    errorMessage: valid ? undefined : 'CNPJ inválido. Verifique os dígitos digitados.',
  };
}
