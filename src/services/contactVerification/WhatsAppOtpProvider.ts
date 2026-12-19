/**
 * PRAIAPAY — Adaptador Estrutural de Provedor de WhatsApp
 * 
 * Configurado via variável de ambiente (VITE_WHATSAPP_PROVIDER ou WHATSAPP_PROVIDER).
 * 
 * Regras Estritas de Segurança e Arquitetura:
 * 1. Provedor Preparado vs Envio Real:
 *    Este adaptador define a arquitetura para WhatsApp (Meta Cloud API, Z-API, Gupshup, Twilio).
 *    Sem uma conexão real com o gateway autenticado no backend, ele NÃO simula envio e NÃO
 *    retorna 'delivered: true' falsamente.
 * 2. Segredo e Credenciais:
 *    Access tokens da Meta e secrets NUNCA devem ter o prefixo VITE_ nem estar no frontend.
 *    Apenas o nome do provedor selecionado pode ser indicado no frontend.
 */

import { OtpDeliveryProvider, ProviderDeliveryPayload, ProviderDeliveryResult } from './OtpDeliveryProvider';

export class WhatsAppOtpProvider implements OtpDeliveryProvider {
  readonly channel = 'whatsapp' as const;
  readonly providerName: string;
  readonly isStructuralAdapter = true;

  constructor() {
    const envProvider =
      typeof import.meta !== 'undefined' && import.meta.env
        ? (import.meta.env.VITE_WHATSAPP_PROVIDER as string | undefined)
        : typeof process !== 'undefined' && process.env
        ? process.env.VITE_WHATSAPP_PROVIDER || process.env.WHATSAPP_PROVIDER
        : undefined;

    this.providerName = (envProvider && envProvider.trim() !== '' && envProvider.trim().toLowerCase() !== 'none')
      ? envProvider.trim()
      : 'Não Configurado';

    this.auditClientEnvSecurity();
  }

  private auditClientEnvSecurity() {
    if (typeof import.meta !== 'undefined' && import.meta.env) {
      for (const key of Object.keys(import.meta.env)) {
        if (key.startsWith('VITE_WHATSAPP_') && (key.includes('KEY') || key.includes('SECRET') || key.includes('TOKEN') || key.includes('PASS'))) {
          console.error(`[Segurança PraiaPay] VIOLAÇÃO CRÍTICA: Credencial de WhatsApp exposta em variável de frontend (${key}). Segredos devem residir exclusivamente no backend seguro.`);
        }
      }
    }
  }

  isAvailable(): boolean {
    return this.providerName !== 'Não Configurado';
  }

  async dispatchOtp(payload: ProviderDeliveryPayload): Promise<ProviderDeliveryResult> {
    if (!this.isAvailable()) {
      return {
        delivered: false,
        providerName: this.providerName,
        errorMessage: 'Provedor de WhatsApp não configurado no ambiente. O envio real está suspenso.',
      };
    }

    // Regra estrita: O adaptador é uma estrutura preparada.
    // Sem backend real e credenciais de gateway integradas, não simula envio falso.
    return {
      delivered: false,
      providerName: this.providerName,
      errorMessage: `O provedor de WhatsApp (${this.providerName}) é uma estrutura preparada, mas o gateway real ainda não está integrado no backend. Envios simulados não são permitidos por segurança.`,
    };
  }
}
