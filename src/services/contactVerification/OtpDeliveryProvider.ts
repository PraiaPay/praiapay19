/**
 * PRAIAPAY — Interface de Provedores de Envio OTP
 * 
 * Define o contrato comum para envio de códigos via SMS ou WhatsApp.
 * Os provedores recebem apenas os dados necessários para despacho,
 * sem reter credenciais na interface e sem acoplamento à UI.
 */

import { OtpChannel, SendOtpRequest } from './types';

export interface ProviderDeliveryPayload {
  destinationPhoneNumber: string;
  code: string;
  ttlMinutes: number;
  appName: string;
}

export interface ProviderDeliveryResult {
  delivered: boolean;
  externalMessageId?: string;
  providerName: string;
  errorMessage?: string;
}

export interface OtpDeliveryProvider {
  readonly channel: OtpChannel;
  readonly providerName: string;

  /**
   * Indica se o provedor está configurado e operacional no ambiente atual
   * através de variáveis de ambiente.
   */
  isAvailable(): boolean;

  /**
   * Executa a entrega do código OTP através da integração real do provedor.
   * Não deve ser chamado se o provedor não estiver configurado.
   */
  dispatchOtp(payload: ProviderDeliveryPayload): Promise<ProviderDeliveryResult>;
}
