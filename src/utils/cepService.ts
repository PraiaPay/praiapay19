/**
 * PRAIAPAY — Serviço de Consulta de CEP (ViaCEP API Public)
 * 
 * Fornece consulta automática e máscara de CEP para quiosques de praia,
 * preenchendo automaticamente logradouro, bairro, cidade e estado,
 * permitindo edição manual e oferecendo tratamento para falha/indisponibilidade do serviço.
 */

export interface ViaCepData {
  cep?: string;
  logradouro?: string;
  complemento?: string;
  bairro?: string;
  localidade?: string;
  uf?: string;
  erro?: boolean | string;
}

export interface KioskAddressFields {
  cep?: string;
  street?: string;
  number?: string;
  neighborhood?: string;
  complement?: string;
  referencePoint?: string;
  city?: string;
  state?: string;
  beach?: string;
  address?: string;
}

/**
 * Aplica máscara de CEP no formato 00000-000
 */
export function formatCEP(val: string): string {
  const digits = val.replace(/\D/g, '').slice(0, 8);
  if (digits.length <= 5) return digits;
  return `${digits.slice(0, 5)}-${digits.slice(5)}`;
}

/**
 * Remove caracteres não numéricos do CEP
 */
export function sanitizeCEP(val: string): string {
  return val.replace(/\D/g, '').slice(0, 8);
}

/**
 * Formata o endereço completo e organizado sem duplicações
 */
export function formatFullAddress(kiosk: KioskAddressFields): string {
  const parts: string[] = [];
  if (kiosk.street?.trim()) {
    let streetPart = kiosk.street.trim();
    if (kiosk.number?.trim()) {
      streetPart += `, ${kiosk.number.trim()}`;
    }
    if (kiosk.complement?.trim()) {
      streetPart += ` (${kiosk.complement.trim()})`;
    }
    parts.push(streetPart);
  }
  if (kiosk.neighborhood?.trim()) {
    parts.push(kiosk.neighborhood.trim());
  }
  if (kiosk.city?.trim() && kiosk.state?.trim()) {
    parts.push(`${kiosk.city.trim()} - ${kiosk.state.trim()}`);
  } else if (kiosk.city?.trim()) {
    parts.push(kiosk.city.trim());
  } else if (kiosk.state?.trim()) {
    parts.push(kiosk.state.trim());
  }

  if (parts.length > 0) {
    return parts.join(', ');
  }

  // Fallback para o campo legado address ou praia
  return kiosk.address?.trim() || kiosk.beach?.trim() || '';
}

/**
 * Consulta pública ao serviço ViaCEP sem bibliotecas adicionais
 */
export async function fetchViaCep(cep: string): Promise<{
  success: boolean;
  data?: ViaCepData;
  error?: string;
  isUnavailable?: boolean;
}> {
  const sanitized = sanitizeCEP(cep);
  if (sanitized.length !== 8) {
    return { success: false, error: 'CEP deve conter 8 dígitos numéricos.' };
  }

  try {
    const response = await fetch(`https://viacep.com.br/ws/${sanitized}/json/`);
    if (!response.ok) {
      return {
        success: false,
        error: 'Serviço ViaCEP indisponível no momento. Preencha os dados de endereço manualmente.',
        isUnavailable: true,
      };
    }
    const data: ViaCepData = await response.json();
    if (data.erro === true || data.erro === 'true') {
      return {
        success: false,
        error: 'CEP não localizado. Preencha os dados de endereço manualmente.',
      };
    }
    return { success: true, data };
  } catch {
    return {
      success: false,
      error: 'Serviço ViaCEP indisponível no momento. Preencha os dados de endereço manualmente.',
      isUnavailable: true,
    };
  }
}
