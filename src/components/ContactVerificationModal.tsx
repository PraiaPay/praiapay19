/**
 * PRAIAPAY — Modal de Verificação de Contatos (Telefone / E-mail)
 * 
 * Experiência do usuário com identidade visual nativa do PraiaPay:
 * 1. Exibe o telefone ou e-mail a ser validado.
 * 2. Permite escolher entre SMS e WhatsApp (apenas se configurados).
 * 3. Se nenhum provedor estiver configurado, exibe aviso claro de que o envio
 *    ainda não está disponível e NÃO simula entrega falsa.
 * 4. Permite digitar o código de 6 dígitos com contagem regressiva de 5 minutos.
 * 5. Reenvio com intervalo de segurança (cooldown de 60s).
 * 6. Confirmação de sucesso ou mensagem de erro explicativa.
 */

import React, { useState, useEffect } from 'react';
import {
  ShieldCheck,
  Smartphone,
  MessageSquare,
  Mail,
  AlertTriangle,
  CheckCircle2,
  Clock,
  RotateCcw,
  X,
  Lock,
  ArrowRight,
  ShieldAlert,
  Send,
} from 'lucide-react';
import {
  verificationApiClient,
} from '../services/contactVerification/apiClient';
import {
  OtpChannel,
  VerificationProofToken,
  VerificationTargetType,
} from '../services/contactVerification';

export interface ContactVerificationModalProps {
  isOpen: boolean;
  onClose: () => void;
  targetType: VerificationTargetType;
  targetId: string;
  initialPhone?: string;
  initialEmail?: string;
  verificationType: 'phone' | 'email';
  onVerificationSuccess: (
    contactType: 'phone' | 'email',
    verifiedValue: string,
    proofToken?: VerificationProofToken
  ) => void;
}

export const ContactVerificationModal: React.FC<ContactVerificationModalProps> = ({
  isOpen,
  onClose,
  targetType,
  targetId,
  initialPhone = '',
  initialEmail = '',
  verificationType,
  onVerificationSuccess,
}) => {
  const [phone, setPhone] = useState(initialPhone);
  const [email, setEmail] = useState(initialEmail);
  const [selectedChannel, setSelectedChannel] = useState<OtpChannel>('whatsapp');
  const [step, setStep] = useState<'request' | 'enter_code' | 'success'>('request');
  const [code, setCode] = useState('');
  const [verificationId, setVerificationId] = useState('');
  const [destinationMasked, setDestinationMasked] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [secondsRemaining, setSecondsRemaining] = useState(300);
  const [cooldownRemaining, setCooldownRemaining] = useState(0);

  const [availableChannels, setAvailableChannels] = useState<OtpChannel[]>([]);
  const [isEmailConfigured, setIsEmailConfigured] = useState<boolean>(false);
  const [isDevHomologation, setIsDevHomologation] = useState<boolean>(false);
  const [devTestCode, setDevTestCode] = useState<string | null>(null);
  const [isSimulatedMode, setIsSimulatedMode] = useState<boolean>(false);

  useEffect(() => {
    let isMounted = true;
    if (isOpen) {
      setPhone(initialPhone);
      setEmail(initialEmail);
      setStep('request');
      setCode('');
      setDevTestCode(null);
      setIsSimulatedMode(false);
      setErrorMessage(null);

      // Consulta os canais ativos no servidor backend
      verificationApiClient.getAvailableChannels().then((res) => {
        if (isMounted) {
          setAvailableChannels(res.availableOtpChannels);
          setIsEmailConfigured(res.isEmailAvailable);
          setIsDevHomologation(Boolean(res.isDevHomologationMode));
          if (res.availableOtpChannels.length > 0 && !res.availableOtpChannels.includes(selectedChannel)) {
            setSelectedChannel(res.availableOtpChannels[0]);
          }
        }
      });
    }
    return () => {
      isMounted = false;
    };
  }, [isOpen, initialPhone, initialEmail]);

  // Timer de expiração do código (5 minutos)
  useEffect(() => {
    if (step !== 'enter_code' || secondsRemaining <= 0) return;
    const timer = setInterval(() => {
      setSecondsRemaining((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [step, secondsRemaining]);

  // Timer de cooldown de reenvio (60s)
  useEffect(() => {
    if (cooldownRemaining <= 0) return;
    const cooldownTimer = setInterval(() => {
      setCooldownRemaining((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(cooldownTimer);
  }, [cooldownRemaining]);

  if (!isOpen) return null;

  const handlePhoneInputChange = (val: string) => {
    const digits = val.replace(/\D/g, '').slice(0, 11);
    let formatted = digits;
    if (digits.length > 2) {
      formatted = `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
    }
    if (digits.length > 7) {
      formatted = `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
    }
    setPhone(formatted);
  };

  const handleRequestCode = async () => {
    setErrorMessage(null);
    setIsLoading(true);

    if (verificationType === 'phone') {
      const res = await verificationApiClient.sendOtp({
        targetType,
        targetId,
        phoneNumber: phone,
        channel: selectedChannel,
      });

      setIsLoading(false);

      if (!res.success) {
        setErrorMessage(res.errorMessage || 'Falha ao solicitar código.');
        return;
      }

      setVerificationId(res.verificationId);
      setDestinationMasked(res.destinationMasked);
      setSecondsRemaining(res.expiresInSeconds);
      setCooldownRemaining(res.resendAvailableInSeconds);
      setDevTestCode(res.devTestCode || null);
      setIsSimulatedMode(Boolean(res.isSimulated || res.devTestCode));
      setStep('enter_code');
    } else {
      const res = await verificationApiClient.sendEmailVerification({
        targetType,
        targetId,
        email,
      });

      setIsLoading(false);

      if (!res.success) {
        setErrorMessage(res.errorMessage || 'Falha ao enviar e-mail.');
        return;
      }

      setVerificationId(res.verificationId);
      setDestinationMasked(res.destinationMasked);
      setSecondsRemaining(res.expiresInSeconds);
      setCooldownRemaining(res.resendAvailableInSeconds);
      setDevTestCode(res.devTestCode || null);
      setIsSimulatedMode(Boolean(res.isSimulated || res.devTestCode));
      setStep('enter_code');
    }
  };

  const handleVerifyCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (code.trim().length !== 6) {
      setErrorMessage('Informe o código completo de 6 dígitos.');
      return;
    }

    setErrorMessage(null);
    setIsLoading(true);

    if (verificationType === 'phone') {
      const res = await verificationApiClient.verifyOtp({
        targetType,
        targetId,
        verificationId,
        code: code.trim(),
      });

      setIsLoading(false);

      if (!res.success || !res.verified) {
        setErrorMessage(res.errorMessage || 'Código inválido ou expirado.');
        return;
      }

      const proofToken: VerificationProofToken | undefined = res.serverToken ? {
        version: res.serverToken.version,
        targetType: res.serverToken.targetType,
        targetId: res.serverToken.targetId,
        contactType: res.serverToken.contactType,
        contactMasked: res.serverToken.contactMasked,
        contactHash: res.serverToken.contactHash,
        verifiedAt: res.serverToken.verifiedAt,
        expiresAt: res.serverToken.expiresAt,
        signature: res.serverToken.serverSignature,
        serverSignature: res.serverToken.serverSignature,
        isServerVerified: true,
      } : (res.proofToken as VerificationProofToken | undefined);

      setStep('success');
      setTimeout(() => {
        onVerificationSuccess('phone', phone, proofToken);
        onClose();
      }, 1500);
    } else {
      const res = await verificationApiClient.verifyEmailCode({
        targetType,
        targetId,
        verificationId,
        code: code.trim(),
      });

      setIsLoading(false);

      if (!res.success || !res.verified) {
        setErrorMessage(res.errorMessage || 'Código de e-mail inválido.');
        return;
      }

      const proofToken: VerificationProofToken | undefined = res.serverToken ? {
        version: res.serverToken.version,
        targetType: res.serverToken.targetType,
        targetId: res.serverToken.targetId,
        contactType: res.serverToken.contactType,
        contactMasked: res.serverToken.contactMasked,
        contactHash: res.serverToken.contactHash,
        verifiedAt: res.serverToken.verifiedAt,
        expiresAt: res.serverToken.expiresAt,
        signature: res.serverToken.serverSignature,
        serverSignature: res.serverToken.serverSignature,
        isServerVerified: true,
      } : (res.proofToken as VerificationProofToken | undefined);

      setStep('success');
      setTimeout(() => {
        onVerificationSuccess('email', email, proofToken);
        onClose();
      }, 1500);
    }
  };

  const formatTime = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  const isPhoneProviderConfigured = availableChannels.length > 0;
  const isTargetProviderAvailable =
    isDevHomologation || (verificationType === 'phone' ? isPhoneProviderConfigured : isEmailConfigured);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs animate-fade-in">
      <div className="bg-white rounded-3xl max-w-sm w-full p-5 shadow-2xl border border-slate-200 relative flex flex-col space-y-4">
        {/* Cabeçalho */}
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-2xl bg-sky-100 text-sky-700 flex items-center justify-center font-bold shrink-0">
              {verificationType === 'phone' ? (
                <Smartphone className="w-5 h-5" />
              ) : (
                <Mail className="w-5 h-5" />
              )}
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900 leading-tight">
                {verificationType === 'phone' ? 'Verificação de Telefone' : 'Verificação de E-mail'}
              </h3>
              <p className="text-[11px] text-slate-500">
                {targetType === 'cliente'
                  ? 'Segurança da sua conta de praia'
                  : 'Validação do responsável pelo quiosque'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center text-slate-500 transition-colors"
            aria-label="Fechar"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* =================================================================== */}
        {/* ETAPA 1: SOLICITAR CÓDIGO (ESCOLHA SMS OU WHATSAPP)                 */}
        {/* =================================================================== */}
        {step === 'request' && (
          <div className="space-y-3.5">
            {verificationType === 'phone' ? (
              <>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Número de Celular com DDD:
                  </label>
                  <input
                    type="tel"
                    value={phone}
                    onChange={(e) => handlePhoneInputChange(e.target.value)}
                    placeholder="(11) 98765-4321"
                    className="w-full px-3.5 py-2.5 text-sm font-mono font-bold bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                  />
                </div>

                {/* Seleção do Canal: SMS vs WhatsApp */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">
                    Canal de Envio do Código:
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedChannel('whatsapp')}
                      disabled={!availableChannels.includes('whatsapp')}
                      className={`p-3 rounded-2xl border text-left flex flex-col justify-between transition-all cursor-pointer ${
                        selectedChannel === 'whatsapp' && availableChannels.includes('whatsapp')
                          ? 'border-emerald-500 bg-emerald-50/70 text-emerald-950 ring-2 ring-emerald-500/20'
                          : !availableChannels.includes('whatsapp')
                          ? 'border-slate-200 bg-slate-50 text-slate-400 opacity-60 cursor-not-allowed'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <MessageSquare className="w-4 h-4 text-emerald-600" />
                        {availableChannels.includes('whatsapp') ? (
                          <span className="text-[9px] font-bold text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded-md">
                            Ativo
                          </span>
                        ) : (
                          <span className="text-[9px] font-medium text-slate-500">
                            Indisponível
                          </span>
                        )}
                      </div>
                      <div className="mt-1.5">
                        <span className="text-xs font-bold block">WhatsApp</span>
                        <span className="text-[10px] text-slate-500">Código instantâneo</span>
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => setSelectedChannel('sms')}
                      disabled={!availableChannels.includes('sms')}
                      className={`p-3 rounded-2xl border text-left flex flex-col justify-between transition-all cursor-pointer ${
                        selectedChannel === 'sms' && availableChannels.includes('sms')
                          ? 'border-sky-500 bg-sky-50/70 text-sky-950 ring-2 ring-sky-500/20'
                          : !availableChannels.includes('sms')
                          ? 'border-slate-200 bg-slate-50 text-slate-400 opacity-60 cursor-not-allowed'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <Smartphone className="w-4 h-4 text-sky-600" />
                        {availableChannels.includes('sms') ? (
                          <span className="text-[9px] font-bold text-sky-700 bg-sky-100 px-1.5 py-0.5 rounded-md">
                            Ativo
                          </span>
                        ) : (
                          <span className="text-[9px] font-medium text-slate-500">
                            Indisponível
                          </span>
                        )}
                      </div>
                      <div className="mt-1.5">
                        <span className="text-xs font-bold block">SMS</span>
                        <span className="text-[10px] text-slate-500">Mensagem de texto</span>
                      </div>
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Endereço de E-mail:
                </label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="seu.email@exemplo.com.br"
                  className="w-full px-3.5 py-2.5 text-sm bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                />
              </div>
            )}

            {/* Aviso quando NENHUM provedor está configurado (Regra Obrigatória do Prompt) */}
            {!isTargetProviderAvailable && (
              <div className="p-3 bg-amber-50 rounded-2xl border border-amber-200 text-amber-900 text-xs flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div className="text-[11px] leading-relaxed">
                  <p className="font-bold text-amber-950">
                    Provedor de envio ainda não configurado
                  </p>
                  <p className="text-amber-800 mt-0.5">
                    A verificação por{' '}
                    {verificationType === 'phone' ? 'SMS ou WhatsApp' : 'E-mail'} não está
                    disponível neste ambiente. O sistema não simula envios falsos nem aprova
                    contatos sem verificação real.
                  </p>
                </div>
              </div>
            )}

            {/* Aviso de Modo de Homologação em Desenvolvimento Local */}
            {isDevHomologation && (
              <div className="p-3 bg-emerald-50 rounded-2xl border border-emerald-200 text-emerald-950 text-xs flex items-start gap-2.5">
                <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <div className="text-[11px] leading-relaxed">
                  <p className="font-bold text-emerald-950">
                    Modo de Homologação Local Ativo
                  </p>
                  <p className="text-emerald-800 mt-0.5">
                    Ambiente local: validação criptográfica real via Node.js crypto (SHA-256 + HMAC) sem necessidade de serviços externos pagos.
                  </p>
                </div>
              </div>
            )}

            {errorMessage && (
              <div className="p-2.5 bg-rose-50 rounded-xl border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0" />
                <span className="text-[11px] font-medium">{errorMessage}</span>
              </div>
            )}

            {/* Informações de Segurança */}
            <div className="p-2.5 bg-slate-50 rounded-2xl border border-slate-200 text-slate-600 text-[11px] flex items-center gap-2">
              <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              <span>Código com validade de 5 minutos, descartável após uso único.</span>
            </div>

            <button
              type="button"
              onClick={handleRequestCode}
              disabled={isLoading || !isTargetProviderAvailable}
              className={`w-full py-3 px-4 rounded-2xl text-xs font-bold transition-all flex items-center justify-center gap-2 shadow-sm ${
                isTargetProviderAvailable && !isLoading
                  ? 'bg-sky-600 hover:bg-sky-700 text-white cursor-pointer active:scale-98'
                  : 'bg-slate-200 text-slate-400 cursor-not-allowed'
              }`}
            >
              {isLoading ? (
                <span>Solicitando código...</span>
              ) : (
                <>
                  <Send className="w-4 h-4" />
                  <span>Enviar Código de Verificação</span>
                </>
              )}
            </button>
          </div>
        )}

        {/* =================================================================== */}
        {/* ETAPA 2: DIGITAR O CÓDIGO RECEBIDO (6 DÍGITOS)                      */}
        {/* =================================================================== */}
        {step === 'enter_code' && (
          <form onSubmit={handleVerifyCode} className="space-y-4">
            <div className="text-center space-y-1">
              <p className="text-xs text-slate-600">
                Enviamos um código do <strong className="font-semibold text-slate-800">PraiaPay</strong> (6 dígitos) para:
              </p>
              <p className="text-sm font-bold font-mono text-slate-900 bg-slate-100 py-1 px-3 rounded-lg inline-block">
                {destinationMasked}
              </p>
            </div>

            {/* Painel do Código de Homologação em Desenvolvimento Local / Simulação */}
            {(devTestCode || isSimulatedMode) && (
              <div className="p-3 bg-amber-50/90 rounded-2xl border border-amber-300 text-amber-950 text-xs space-y-2.5 shadow-sm">
                <div className="flex items-center justify-between">
                  <span className="font-bold flex items-center gap-1.5 text-amber-900 text-[11px]">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                    SIMULAÇÃO — MODO DE TESTE
                  </span>
                  <span className="text-[9px] font-mono font-black bg-amber-200/80 text-amber-900 px-2 py-0.5 rounded-full border border-amber-300 uppercase tracking-wider">
                    SIMULAÇÃO
                  </span>
                </div>

                <p className="text-[11px] font-semibold text-amber-900 leading-snug">
                  MODO DE TESTE — O código de verificação foi simulado. Nenhuma mensagem foi enviada pelo{' '}
                  {verificationType === 'phone'
                    ? selectedChannel === 'whatsapp'
                      ? 'WhatsApp'
                      : 'SMS'
                    : 'E-mail'}
                  .
                </p>

                {devTestCode && (
                  <div className="flex items-center justify-between bg-white px-3 py-2 rounded-xl border border-amber-200 shadow-xs">
                    <span className="text-base font-black tracking-widest font-mono text-amber-950">
                      {devTestCode}
                    </span>
                    <button
                      type="button"
                      onClick={() => setCode(devTestCode)}
                      className="text-[11px] font-bold text-amber-800 hover:text-amber-950 bg-amber-100 hover:bg-amber-200 px-2.5 py-1 rounded-lg transition-colors cursor-pointer"
                    >
                      Preencher Código
                    </button>
                  </div>
                )}

                <p className="text-[10px] text-amber-800 leading-tight">
                  Validação real obrigatória no backend: hash SHA-256, expiração em 5 minutos, limite de 3 tentativas e uso único.
                </p>
              </div>
            )}

            <div>
              <label className="block text-xs font-bold text-slate-700 text-center mb-1.5">
                Digite o Código OTP de 6 Dígitos:
              </label>
              <input
                type="text"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                placeholder="000000"
                autoFocus
                className="w-full text-center tracking-[0.5em] text-2xl font-mono font-black py-3 bg-slate-50 border-2 border-slate-300 rounded-2xl text-slate-900 focus:outline-none focus:border-sky-600"
              />
            </div>

            {/* Contador de Expiração (5 Minutos) */}
            <div className="flex items-center justify-between text-xs text-slate-500 px-1">
              <div className="flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-slate-400" />
                <span className={secondsRemaining < 60 ? 'text-rose-600 font-bold' : ''}>
                  Expira em {formatTime(secondsRemaining)}
                </span>
              </div>
              <button
                type="button"
                onClick={handleRequestCode}
                disabled={cooldownRemaining > 0 || isLoading}
                className={`text-[11px] font-bold flex items-center gap-1 ${
                  cooldownRemaining > 0
                    ? 'text-slate-400 cursor-not-allowed'
                    : 'text-sky-600 hover:text-sky-700 cursor-pointer'
                }`}
              >
                <RotateCcw className="w-3 h-3" />
                <span>
                  {cooldownRemaining > 0 ? `Reenviar (${cooldownRemaining}s)` : 'Reenviar código'}
                </span>
              </button>
            </div>

            {errorMessage && (
              <div className="p-2.5 bg-rose-50 rounded-xl border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0" />
                <span className="text-[11px] font-medium">{errorMessage}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={isLoading || code.length !== 6 || secondsRemaining <= 0}
              className={`w-full py-3 px-4 rounded-2xl text-xs font-bold transition-all flex items-center justify-center gap-2 shadow-sm ${
                code.length === 6 && secondsRemaining > 0 && !isLoading
                  ? 'bg-sky-600 hover:bg-sky-700 text-white cursor-pointer active:scale-98'
                  : 'bg-slate-200 text-slate-400 cursor-not-allowed'
              }`}
            >
              {isLoading ? (
                <span>Validando com o servidor...</span>
              ) : (
                <>
                  <ShieldCheck className="w-4 h-4" />
                  <span>Confirmar e Validar</span>
                </>
              )}
            </button>
          </form>
        )}

        {/* =================================================================== */}
        {/* ETAPA 3: CONFIRMAÇÃO DE SUCESSO                                     */}
        {/* =================================================================== */}
        {step === 'success' && (
          <div className="py-6 flex flex-col items-center justify-center text-center space-y-2.5 animate-scale-up">
            <div className="w-14 h-14 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center shadow-xs">
              <CheckCircle2 className="w-8 h-8" />
            </div>
            <h4 className="text-sm font-bold text-slate-900">
              {verificationType === 'phone'
                ? 'Telefone Verificado com Sucesso!'
                : 'E-mail Verificado com Sucesso!'}
            </h4>
            <p className="text-xs text-slate-500 max-w-[240px]">
              O contato foi validado e vinculado à sua conta com criptografia segura.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
