/**
 * PRAIAPAY — Adaptador Estrutural de Provedor de SMS
 * 
 * Configurado via variável de ambiente (VITE_SMS_PROVIDER ou SMS_PROVIDER).
 * 
 * Regras Estritas de Segurança e Arquitetura:
 * 1. Provedor Preparado vs Envio Real:
 *    Este adaptador define a arquitetura e contrato para SMS (Twilio, Zenvia, AWS SNS, Infobip).
 *    Sem uma conexão real com o gateway autenticado no backend, ele NÃO simula envio e NÃO
 *    retorna 'delivered: true' falsamente.
 * 2. Segredo e Credenciais:
 *    Chaves privadas, tokens e senhas NUNCA devem ter o prefixo VITE_ nem estar no frontend.
 *    Apenas o nome do provedor selecionado (ex: "twilio", "zenvia") pode ser indicado.
 */

import { OtpDeliveryProvider, ProviderDeliveryPayload, ProviderDeliveryResult } from './OtpDeliveryProvider';
import {
  BRAZIL_SMS_ALPHANUMERIC_SENDER_SUPPORTED,
  buildSmsOtpMessage,
  formatPraiaPaySms,
} from './messageBranding';

export class SmsOtpProvider implements OtpDeliveryProvider {
  readonly channel = 'sms' as const;
  readonly providerName: string;
  readonly isStructuralAdapter = true;
  /** No Brasil, operadoras/Anatel e gateways como Twilio não suportam Sender ID alfanumérico (`PraiaPay`). */
  readonly alphanumericSenderIdSupportedInBrazil = BRAZIL_SMS_ALPHANUMERIC_SENDER_SUPPORTED;

  constructor() {
    // Lê configuração de ambiente de forma segura tanto no browser (Vite) quanto em Node.js
    const envProvider =
      typeof import.meta !== 'undefined' && import.meta.env
        ? (import.meta.env.VITE_SMS_PROVIDER as string | undefined)
        : typeof process !== 'undefined' && process.env
        ? process.env.VITE_SMS_PROVIDER || process.env.SMS_PROVIDER
        : undefined;

    this.providerName = (envProvider && envProvider.trim() !== '' && envProvider.trim().toLowerCase() !== 'none')
      ? envProvider.trim()
      : 'Não Configurado';

    // Auditoria de segurança: alerta caso detecte tentativas de colocar chaves privadas no frontend
    this.auditClientEnvSecurity();
  }

  /**
   * Formata o texto de OTP garantindo o prefixo obrigatório `PraiaPay:` no conteúdo do SMS
   * (substituto compatível ao Sender ID alfanumérico indisponível no Brasil).
   */
  formatOtpMessage(payload: ProviderDeliveryPayload): string {
    return buildSmsOtpMessage({
      code: payload.code,
      ttlMinutes: payload.ttlMinutes,
    });
  }

  /**
   * Garante o prefixo `PraiaPay:` em qualquer mensagem SMS preparada para envio futuro.
   */
  formatMessage(body: string): string {
    return formatPraiaPaySms(body);
  }

  private auditClientEnvSecurity() {
    if (typeof import.meta !== 'undefined' && import.meta.env) {
      for (const key of Object.keys(import.meta.env)) {
        if (key.startsWith('VITE_SMS_') && (key.includes('KEY') || key.includes('SECRET') || key.includes('TOKEN') || key.includes('PASS'))) {
          console.error(`[Segurança PraiaPay] VIOLAÇÃO CRÍTICA: Credencial de SMS exposta em variável de frontend (${key}). Segredos devem residir exclusivamente no backend seguro.`);
        }
      }
    }
  }

  isAvailable(): boolean {
    return this.providerName !== 'Não Configurado';
  }

  async dispatchOtp(payload: ProviderDeliveryPayload): Promise<ProviderDeliveryResult> {
    // Mantém a mensagem padronizada pronta para quando um gateway real for conectado
    void this.formatOtpMessage(payload);

    if (!this.isAvailable()) {
      return {
        delivered: false,
        providerName: this.providerName,
        errorMessage: 'PraiaPay: Provedor de SMS não configurado no ambiente. O envio real está suspenso.',
      };
    }

    // Regra estrita: O adaptador é uma estrutura preparada.
    // Sem backend real e credenciais de gateway integradas, não simula envio falso.
    return {
      delivered: false,
      providerName: this.providerName,
      errorMessage: `PraiaPay: O provedor de SMS (${this.providerName}) é uma estrutura preparada, mas o gateway real ainda não está integrado no backend. Envios simulados não são permitidos por segurança.`,
    };
  }
}
