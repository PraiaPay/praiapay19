import React, { useState, useEffect } from 'react';
import {
  Building2,
  CheckCircle2,
  Clock,
  Percent,
  ShieldCheck,
  MapPin,
  Phone,
  Mail,
  User,
  FileText,
  Sparkles,
  Save,
  HelpCircle,
  AlertCircle,
  ShieldAlert,
  Lock,
  AlertTriangle,
  Loader2,
} from 'lucide-react';
import { KioskProfile } from '../data/kiosksData';
import { validateDocument, formatCPF, formatCNPJ } from '../utils/documentValidator';
import {
  formatCEP,
  sanitizeCEP,
  fetchViaCep,
  formatFullAddress,
} from '../utils/cepService';
import { ContactVerificationModal } from './ContactVerificationModal';
import {
  ContactVerificationStatus,
  EstablishmentApprovalStatus,
  KioskUserRole,
  ROLE_PERMISSIONS,
  VerificationProofToken,
} from '../services/contactVerification';
import { verificationApiClient } from '../services/contactVerification/apiClient';
import {
  operationsApiClient,
  OperatorSessionMeta,
  UpdateKioskProfilePayload,
} from '../services/operationsApiClient';

interface KioskRegistrationScreenProps {
  activeKiosk: KioskProfile;
  onUpdateKiosk?: (updated: KioskProfile) => void;
  onSaveKioskProfile?: (
    kioskId: string,
    payload: UpdateKioskProfilePayload
  ) => Promise<{ success: boolean; kiosk?: KioskProfile; errorMessage?: string }>;
  onUpdateTotalUmbrellas?: (
    total: number
  ) => Promise<{ success: boolean; errorMessage?: string } | void> | void;
  onRegisterNewKiosk?: (newKiosk: KioskProfile) => void;
  onOpenAccessModal?: () => void;
}

export const KioskRegistrationScreen: React.FC<KioskRegistrationScreenProps> = ({
  activeKiosk,
  onUpdateKiosk,
  onSaveKioskProfile,
  onUpdateTotalUmbrellas,
  onOpenAccessModal,
}) => {
  // Form State initialized from active kiosk
  const [documentType, setDocumentType] = useState<'CNPJ' | 'CPF'>(
    activeKiosk.documentType || (activeKiosk.cpf ? 'CPF' : 'CNPJ')
  );
  const [documentNumber, setDocumentNumber] = useState<string>(
    activeKiosk.documentNumber || activeKiosk.cpf || activeKiosk.cnpj || ''
  );
  const [docError, setDocError] = useState<string | null>(null);

  const [name, setName] = useState(activeKiosk.name || '');
  const [legalName, setLegalName] = useState(activeKiosk.legalName || '');
  const [beach, setBeach] = useState(activeKiosk.beach || '');
  const [cep, setCep] = useState(activeKiosk.cep || '');
  const [street, setStreet] = useState(activeKiosk.street || '');
  const [number, setNumber] = useState(activeKiosk.number || '');
  const [neighborhood, setNeighborhood] = useState(activeKiosk.neighborhood || '');
  const [complement, setComplement] = useState(activeKiosk.complement || '');
  const [referencePoint, setReferencePoint] = useState(activeKiosk.referencePoint || '');
  const [address, setAddress] = useState(activeKiosk.address || '');
  const [city, setCity] = useState(activeKiosk.city || '');
  const [state, setState] = useState(activeKiosk.state || 'RJ');
  const [isLoadingCep, setIsLoadingCep] = useState(false);
  const [cepNotice, setCepNotice] = useState<string | null>(null);
  const [lastFetchedCep, setLastFetchedCep] = useState('');
  const [phone, setPhone] = useState(activeKiosk.phone || '');
  const [whatsapp, setWhatsapp] = useState(activeKiosk.whatsapp || '');
  const [email, setEmail] = useState(activeKiosk.email || '');
  const [managerName, setManagerName] = useState(activeKiosk.managerName || '');
  const [totalUmbrellas, setTotalUmbrellas] = useState(activeKiosk.totalUmbrellas || 30);

  const [phoneProofToken, setPhoneProofToken] = useState<VerificationProofToken | undefined>(
    activeKiosk.phoneVerificationProof
  );
  const [emailProofToken, setEmailProofToken] = useState<VerificationProofToken | undefined>(
    activeKiosk.emailVerificationProof
  );

  // Estados de verificação protegidos: iniciam SEMPRE como 'pendente'
  // O cliente NUNCA presume verificação a partir do localStorage sem conferência criptográfica com o servidor
  const [phoneVerificationStatus, setPhoneVerificationStatus] = useState<ContactVerificationStatus>('pendente');
  const [emailVerificationStatus, setEmailVerificationStatus] = useState<ContactVerificationStatus>('pendente');

  // Re-valida tokens com o backend de forma assíncrona (anti-tampering de localStorage e fail-secure se offline)
  useEffect(() => {
    const kioskTargetId = activeKiosk.id || activeKiosk.name;
    if (phoneProofToken) {
      verificationApiClient
        .validateServerToken(phoneProofToken, 'quiosque_responsavel', kioskTargetId)
        .then((res) => {
          if (!res.isValid) {
            setPhoneVerificationStatus('pendente');
            setPhoneProofToken(undefined);
          } else {
            setPhoneVerificationStatus('verificado');
          }
        })
        .catch(() => {
          // Servidor indisponível ou falha: mantém pendente (NUNCA verificado por padrão)
          setPhoneVerificationStatus('pendente');
          setPhoneProofToken(undefined);
        });
    } else {
      setPhoneVerificationStatus('pendente');
    }
  }, [phoneProofToken, activeKiosk.id, activeKiosk.name]);

  useEffect(() => {
    const kioskTargetId = activeKiosk.id || activeKiosk.name;
    if (emailProofToken) {
      verificationApiClient
        .validateServerToken(emailProofToken, 'quiosque_responsavel', kioskTargetId)
        .then((res) => {
          if (!res.isValid) {
            setEmailVerificationStatus('pendente');
            setEmailProofToken(undefined);
          } else {
            setEmailVerificationStatus('verificado');
          }
        })
        .catch(() => {
          // Servidor indisponível ou falha: mantém pendente (NUNCA verificado por padrão)
          setEmailVerificationStatus('pendente');
          setEmailProofToken(undefined);
        });
    } else {
      setEmailVerificationStatus('pendente');
    }
  }, [emailProofToken, activeKiosk.id, activeKiosk.name]);
  const [establishmentApprovalStatus, setEstablishmentApprovalStatus] = useState<EstablishmentApprovalStatus>(
    activeKiosk.establishmentApprovalStatus || 'pendente_documentacao'
  );
  const [sessionMeta, setSessionMeta] = useState<OperatorSessionMeta | null>(() =>
    operationsApiClient.getOperatorSessionMeta(activeKiosk.id)
  );
  const [isVerificationModalOpen, setIsVerificationModalOpen] = useState(false);
  const [modalVerificationType, setModalVerificationType] = useState<'phone' | 'email'>('phone');

  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);


  const syncFormFromKiosk = (kiosk: KioskProfile) => {
    setDocumentType(kiosk.documentType || (kiosk.cpf ? 'CPF' : 'CNPJ'));
    setDocumentNumber(kiosk.documentNumber || kiosk.cpf || kiosk.cnpj || '');
    setDocError(null);
    setName(kiosk.name || '');
    setLegalName(kiosk.legalName || '');
    setBeach(kiosk.beach || '');
    setCep(kiosk.cep || '');
    setStreet(kiosk.street || '');
    setNumber(kiosk.number || '');
    setNeighborhood(kiosk.neighborhood || '');
    setComplement(kiosk.complement || '');
    setReferencePoint(kiosk.referencePoint || '');
    setAddress(kiosk.address || '');
    setCity(kiosk.city || '');
    setState(kiosk.state || 'RJ');
    setCepNotice(null);
    setLastFetchedCep('');
    setPhone(kiosk.phone || '');
    setWhatsapp(kiosk.whatsapp || '');
    setEmail(kiosk.email || '');
    setManagerName(kiosk.managerName || '');
    setTotalUmbrellas(kiosk.totalUmbrellas || 30);
    setPhoneProofToken(kiosk.phoneVerificationProof);
    setEmailProofToken(kiosk.emailVerificationProof);
    setEstablishmentApprovalStatus(kiosk.establishmentApprovalStatus || 'pendente_documentacao');
    setSubmitError(null);
  };

  useEffect(() => {
    setSessionMeta(operationsApiClient.getOperatorSessionMeta(activeKiosk.id));
    const unsubscribe = operationsApiClient.onSecurityStateChange((kioskId, meta) => {
      if (kioskId === activeKiosk.id) {
        setSessionMeta(meta);
      }
    });
    return unsubscribe;
  }, [activeKiosk.id]);

  useEffect(() => {
    syncFormFromKiosk(activeKiosk);
    // Sincroniza o formulário apenas quando o quiosque ativo selecionado mudar, evitando sobrescrever digitação em polling
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKiosk.id]);

  const handleDocumentTypeChange = (type: 'CNPJ' | 'CPF') => {
    setDocumentType(type);
    setDocError(null);
  };

  const handleDocumentNumberChange = (val: string) => {
    setDocError(null);
    if (documentType === 'CPF') {
      setDocumentNumber(formatCPF(val));
    } else {
      setDocumentNumber(formatCNPJ(val));
    }
  };

  const handlePhoneChange = (val: string, setter: (v: string) => void) => {
    const digits = val.replace(/\D/g, '').slice(0, 11);
    let formatted = digits;
    if (digits.length > 2) formatted = `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
    if (digits.length > 7) formatted = `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
    setter(formatted);
  };

  const handleCepInputChange = async (val: string) => {
    const formatted = formatCEP(val);
    setCep(formatted);
    setCepNotice(null);

    const sanitized = sanitizeCEP(formatted);
    if (sanitized.length === 8 && sanitized !== lastFetchedCep) {
      setLastFetchedCep(sanitized);
      setIsLoadingCep(true);
      const res = await fetchViaCep(sanitized);
      setIsLoadingCep(false);
      if (res.success && res.data) {
        if (res.data.logradouro) setStreet(res.data.logradouro);
        if (res.data.bairro) setNeighborhood(res.data.bairro);
        if (res.data.localidade) setCity(res.data.localidade);
        if (res.data.uf) setState(res.data.uf);
        setCepNotice('✓ Endereço localizado via ViaCEP!');
      } else {
        setCepNotice(res.error || 'CEP não localizado. Preencha os dados de endereço manualmente.');
      }
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);

    // Validação real de CPF / CNPJ (Módulo 11)
    const valResult = validateDocument(documentNumber, documentType);
    if (!valResult.isValid) {
      setDocError(valResult.errorMessage || `Informe um ${documentType} válido.`);
      return;
    }
    setDocError(null);

    const computedAddress = formatFullAddress({
      street,
      number,
      complement,
      neighborhood,
      city,
      state,
      beach,
      address,
    });

    if (
      !name.trim() ||
        !legalName.trim() ||
        !beach.trim() ||
        (!street.trim() && !address.trim()) ||
        (street.trim() && (!number.trim() || !neighborhood.trim())) ||
        !city.trim() ||
        !state.trim() ||
        !managerName.trim() ||
        (!whatsapp.trim() && !phone.trim()) ||
        !email.trim()
      ) {
        setSubmitError(
          'Preencha todos os campos cadastrais obrigatórios antes de salvar. Os dados digitados foram mantidos.'
        );
        return;
      }

      const desiredUmbrellas = Number(totalUmbrellas);
      if (!Number.isInteger(desiredUmbrellas) || desiredUmbrellas < 1 || desiredUmbrellas > 200) {
        setSubmitError(
          'A quantidade de guarda-sóis deve ser um número inteiro entre 1 e 200. Os dados digitados foram mantidos.'
        );
        return;
      }

      setIsSubmitting(true);
      try {
        const payload: UpdateKioskProfilePayload = {
          name: name.trim(),
          legalName: legalName.trim(),
          documentType,
          documentNumber: documentNumber.trim(),
          beach: beach.trim(),
          cep: cep.trim() || undefined,
          street: street.trim() || undefined,
          number: number.trim() || undefined,
          neighborhood: neighborhood.trim() || undefined,
          complement: complement.trim() || undefined,
          referencePoint: referencePoint.trim() || undefined,
          address: computedAddress || address.trim() || undefined,
          city: city.trim(),
          state: state.trim().toUpperCase(),
          phone: phone.trim(),
          whatsapp: whatsapp.trim() || undefined,
          email: email.trim(),
          managerName: managerName.trim(),
        };

        const profileRes = onSaveKioskProfile
          ? await onSaveKioskProfile(activeKiosk.id, payload)
          : await operationsApiClient
              .updateKioskProfile(activeKiosk.id, payload)
              .then((r) => ({
                success: r.success,
                kiosk: r.data,
                errorMessage: r.errorMessage,
              }));

        if (!profileRes.success || !profileRes.kiosk) {
          setSubmitError(
            profileRes.errorMessage
              ? `A gravação não foi concluída: ${profileRes.errorMessage}`
              : 'A gravação não foi concluída no servidor. Seus dados digitados foram mantidos.'
          );
          return;
        }

        if (!onSaveKioskProfile && onUpdateKiosk) {
          onUpdateKiosk(profileRes.kiosk);
        }

        const currentServerUmbrellas = Number(
          profileRes.kiosk.totalUmbrellas ?? activeKiosk.totalUmbrellas
        );
        if (desiredUmbrellas !== currentServerUmbrellas) {
          if (onUpdateTotalUmbrellas) {
            const umbRes = await onUpdateTotalUmbrellas(desiredUmbrellas);
            if (umbRes && umbRes.success === false) {
              setSubmitError(
                `Dados cadastrais salvos no servidor, mas a quantidade de guarda-sóis não foi gravada: ${
                  umbRes.errorMessage || 'não foi possível atualizar os guarda-sóis.'
                }`
              );
              return;
            }
          } else {
            const apiUmbRes = await operationsApiClient.updateTotalUmbrellas(
              activeKiosk.id,
              desiredUmbrellas
            );
            if (!apiUmbRes.success || !apiUmbRes.data) {
              setSubmitError(
                `Dados cadastrais salvos no servidor, mas a quantidade de guarda-sóis não foi gravada: ${
                  apiUmbRes.errorMessage || 'não foi possível atualizar os guarda-sóis.'
                }`
              );
              return;
            }
            if (onUpdateKiosk) {
              onUpdateKiosk({
                ...profileRes.kiosk,
                totalUmbrellas: apiUmbRes.data.totalUmbrellas,
                umbrellas: apiUmbRes.data.umbrellas,
              });
            }
          }
        }

        setDocumentNumber(
          profileRes.kiosk.documentNumber ||
            profileRes.kiosk.cpf ||
            profileRes.kiosk.cnpj ||
            documentNumber
        );
        setAddress(profileRes.kiosk.address || computedAddress || address);
        setToastMessage('Dados do quiosque salvos no servidor com sucesso!');
        setTimeout(() => setToastMessage(null), 3500);
      } catch {
        setSubmitError(
          'A gravação não foi concluída por falha de comunicação com o servidor. Os dados digitados foram mantidos.'
        );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-4 pb-20 animate-fade-in">
      {/* Toast Feedback */}
      {toastMessage && (
        <div
          data-testid="kiosk-reg-toast"
          className="p-3 bg-emerald-50 border border-emerald-300 text-emerald-950 rounded-2xl text-xs flex items-center justify-between shadow-md"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="font-bold">{toastMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setToastMessage(null)}
            className="text-emerald-700 hover:text-emerald-950 font-bold p-1"
          >
            ×
          </button>
        </div>
      )}

      {/* ========================================================================= */}
      {/* BANNER OFICIAL DE OFERTA: 30 DIAS GRATUITOS + TAXA DE 2% (SEM A TAXA DE SERVIÇO) */}
      {/* ========================================================================= */}
      <div className="p-5 rounded-3xl bg-gradient-to-br from-amber-500 via-amber-600 to-orange-600 text-white shadow-xl space-y-3 relative overflow-hidden">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-12 h-12 rounded-2xl bg-white text-amber-600 flex items-center justify-center shadow-lg font-black shrink-0">
              <Sparkles className="w-6 h-6 stroke-[2.5]" />
            </div>
            <div>
              <span className="text-[10px] uppercase font-black tracking-widest bg-slate-950/20 px-2.5 py-0.5 rounded-full inline-block">
                Condições Especiais de Adesão
              </span>
              <h2 className="text-xl font-black tracking-tight leading-tight mt-1">
                30 Dias de Teste 100% Gratuito
              </h2>
            </div>
          </div>

          <div className="text-right shrink-0">
            <span className="px-3 py-1 rounded-xl bg-slate-950/30 text-white text-xs font-mono font-bold backdrop-blur-xs">
              Taxa Zero no Início
            </span>
          </div>
        </div>

        <p className="text-xs text-amber-50 leading-relaxed font-medium">
          Cadastre seu quiosque e comece a atender os guarda-sóis na areia hoje mesmo com{' '}
          <strong>acesso completo e ilimitado sem custo por 30 dias</strong>.
        </p>

        {/* Card explicativo com a regra obrigatória de 2% e exclusão da taxa de serviço */}
        <div className="p-3.5 bg-slate-950/30 backdrop-blur-md rounded-2xl border border-white/20 space-y-2 text-xs">
          <div className="flex items-center gap-2 text-amber-200 font-bold">
            <Percent className="w-4 h-4 text-amber-300" />
            <span>Após os 30 dias gratuitos:</span>
          </div>
          <ul className="space-y-1.5 text-[11px] text-amber-100">
            <li className="flex items-start gap-1.5">
              <span className="text-amber-300 font-bold">✓</span>
              <span>
                <strong>Taxa de apenas 2,0%</strong> sobre o consumo dos produtos vendidos.
              </span>
            </li>
            <li className="flex items-start gap-1.5">
              <span className="text-amber-300 font-bold">✓</span>
              <span>
                <strong>A taxa de serviço (10% do garçom) é 100% livre de comissão:</strong> pertence com exclusividade ao quiosque e sua equipe na areia, sem nenhum desconto do PraiaPay!
              </span>
            </li>
            <li className="flex items-start gap-1.5">
              <span className="text-amber-300 font-bold">✓</span>
              <span>
                Maquininha física de cartão do próprio quiosque na areia.
              </span>
            </li>
          </ul>
        </div>
      </div>

      {/* Formulário de Cadastro do Estabelecimento */}
      <form
        data-testid="kiosk-registration-form"
        onSubmit={handleSave}
        className="bg-white rounded-3xl p-5 border border-slate-200 shadow-sm space-y-4"
      >
        <div className="flex items-center justify-between border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2">
            <Building2 className="w-5 h-5 text-sky-600" />
            <h3 className="text-sm font-bold text-slate-900">
              Dados do Estabelecimento
            </h3>
          </div>
          <span className="text-[11px] font-mono font-bold text-slate-500">
            {activeKiosk.code}
          </span>
        </div>

        {/* 1. SELETOR DE MODALIDADE: PJ (CNPJ) VS PF (CPF) */}
        <div className="space-y-3">
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Tipo de Inscrição do Estabelecimento:
            </label>
            <div className="grid grid-cols-2 gap-2 p-1 bg-slate-100 rounded-2xl">
              <button
                type="button"
                onClick={() => handleDocumentTypeChange('CNPJ')}
                className={`py-2 px-3 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                  documentType === 'CNPJ'
                    ? 'bg-white text-slate-950 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Building2 className="w-4 h-4 text-sky-600" />
                <span>Pessoa Jurídica (CNPJ)</span>
              </button>
              <button
                type="button"
                onClick={() => handleDocumentTypeChange('CPF')}
                className={`py-2 px-3 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                  documentType === 'CPF'
                    ? 'bg-white text-slate-950 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <User className="w-4 h-4 text-amber-600" />
                <span>Pessoa Física (CPF)</span>
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Nome Fantasia do Quiosque / Barraca *
            </label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={documentType === 'CPF' ? 'Ex: Barraca do Zé da Areia' : 'Ex: Quiosque Maresia Posto 9'}
              className="w-full px-3 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500 font-medium"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                {documentType === 'CNPJ' ? 'Razão Social do Estabelecimento *' : 'Nome Completo do Titular (PF) *'}
              </label>
              <input
                type="text"
                required
                value={legalName}
                onChange={(e) => setLegalName(e.target.value)}
                placeholder={documentType === 'CPF' ? 'Ex: José da Silva Santos' : 'Ex: Maresia Gastronomia da Orla Ltda'}
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-bold text-slate-700">
                  {documentType === 'CNPJ' ? 'CNPJ do Estabelecimento *' : 'CPF do Titular / Autônomo *'}
                </label>
                <span className="text-[10px] text-slate-500 font-mono">
                  Validação Módulo 11
                </span>
              </div>
              <input
                type="text"
                required
                value={documentNumber}
                onChange={(e) => handleDocumentNumberChange(e.target.value)}
                placeholder={documentType === 'CPF' ? '000.000.000-00' : '00.000.000/0000-00'}
                maxLength={documentType === 'CPF' ? 14 : 18}
                className={`w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 border rounded-xl text-slate-900 focus:outline-none ${
                  docError ? 'border-rose-500 bg-rose-50/50 focus:border-rose-600' : 'border-slate-200 focus:border-sky-500'
                }`}
              />
              {docError && (
                <p className="text-[11px] text-rose-600 font-bold mt-1 flex items-center gap-1">
                  <span>⚠</span>
                  <span>{docError}</span>
                </p>
              )}
            </div>
          </div>
        </div>

        {/* 2. LOCALIZAÇÃO E ENDEREÇO COM CONSULTA AUTOMÁTICA DE CEP */}
        <div className="space-y-3 pt-2 border-t border-slate-100">
          <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
            <MapPin className="w-4 h-4 text-sky-600" />
            <span>Localização e Endereço na Orla</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Praia / Orla *
              </label>
              <input
                type="text"
                required
                value={beach}
                onChange={(e) => setBeach(e.target.value)}
                placeholder="Ex: Praia de Ipanema"
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500 font-medium"
              />
            </div>

            {/* CEP com Busca Automática ViaCEP */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-bold text-slate-700">
                  CEP (Busca Automática)
                </label>
                {isLoadingCep && (
                  <span className="text-[10px] text-sky-600 font-bold flex items-center gap-1">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    <span>Consultando ViaCEP...</span>
                  </span>
                )}
              </div>
              <input
                type="text"
                maxLength={9}
                value={cep}
                onChange={(e) => handleCepInputChange(e.target.value)}
                placeholder="00000-000"
                className="w-full px-3 py-2 text-xs font-mono font-bold bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              />
              {cepNotice && (
                <p className={`text-[10px] font-semibold mt-1 ${
                  cepNotice.startsWith('✓') ? 'text-emerald-700 font-bold' : 'text-amber-700'
                }`}>
                  {cepNotice}
                </p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Rua / Logradouro *
              </label>
              <input
                type="text"
                required
                value={street}
                onChange={(e) => setStreet(e.target.value)}
                placeholder="Ex: Av. Vieira Souto"
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Número *
              </label>
              <input
                type="text"
                required
                value={number}
                onChange={(e) => setNumber(e.target.value)}
                placeholder="Ex: 380 ou S/N"
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Bairro *
              </label>
              <input
                type="text"
                required
                value={neighborhood}
                onChange={(e) => setNeighborhood(e.target.value)}
                placeholder="Ex: Ipanema"
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Complemento (opcional)
              </label>
              <input
                type="text"
                value={complement}
                onChange={(e) => setComplement(e.target.value)}
                placeholder="Ex: Loja Quiosque Q-09"
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Ponto de Referência / Posto (opcional)
            </label>
            <input
              type="text"
              value={referencePoint}
              onChange={(e) => setReferencePoint(e.target.value)}
              placeholder="Ex: Em frente ao Posto 9, no calçadão da praia"
              className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Cidade *
              </label>
              <input
                type="text"
                required
                value={city}
                onChange={(e) => setCity(e.target.value)}
                placeholder="Rio de Janeiro"
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Estado (UF) *
              </label>
              <select
                value={state}
                onChange={(e) => setState(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              >
                <option value="RJ">Rio de Janeiro (RJ)</option>
                <option value="SP">São Paulo (SP)</option>
                <option value="SC">Santa Catarina (SC)</option>
                <option value="CE">Ceará (CE)</option>
                <option value="BA">Bahia (BA)</option>
                <option value="PE">Pernambuco (PE)</option>
                <option value="AL">Alagoas (AL)</option>
                <option value="ES">Espírito Santo (ES)</option>
                <option value="PR">Paraná (PR)</option>
                <option value="RS">Rio Grande do Sul (RS)</option>
              </select>
            </div>
          </div>
        </div>

        {/* 3. PAPEL, CONTATO E HOMOLOGAÇÃO */}
        <div className="space-y-3 pt-2 border-t border-slate-100">
          <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
            <Phone className="w-4 h-4 text-sky-600" />
            <span>Papel, Contatos e Homologação Cadastral</span>
          </div>

          {/* Perfil Autenticado da Sessão (somente leitura; RBAC validado pelo servidor) */}
          <div className="p-3 bg-slate-50 rounded-2xl border border-slate-200 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-sky-600" />
                  <span>Sessão Autenticada do Quiosque:</span>
                </span>
                {sessionMeta ? (
                  <span
                    data-testid="kiosk-reg-session-role"
                    className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full ${
                      ['proprietario', 'gerente'].includes(sessionMeta.role)
                        ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                        : 'bg-amber-100 text-amber-900 border border-amber-200'
                    }`}
                  >
                    {ROLE_PERMISSIONS[sessionMeta.role as KioskUserRole]?.label || sessionMeta.role}
                  </span>
                ) : (
                  <span
                    data-testid="kiosk-reg-session-role"
                    className="text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800 border border-rose-200 flex items-center gap-1"
                  >
                    <Lock className="w-3 h-3" />
                    <span>Não autenticado</span>
                  </span>
                )}
              </div>

              {(!sessionMeta || !['proprietario', 'gerente'].includes(sessionMeta.role)) && (
                <div className="flex items-center justify-between gap-2 pt-1">
                  <p className="text-[10px] text-slate-600 leading-tight">
                    Apenas <strong>Proprietário</strong> ou <strong>Gerente</strong> autenticados podem gravar alterações cadastrais no servidor.
                  </p>
                  {onOpenAccessModal && (
                    <button
                      type="button"
                      onClick={onOpenAccessModal}
                      className="shrink-0 px-2.5 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-[10px] font-bold cursor-pointer"
                    >
                      Entrar
                    </button>
                  )}
                </div>
              )}
            </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Nome do Responsável *
              </label>
              <input
                type="text"
                required
                value={managerName}
                onChange={(e) => setManagerName(e.target.value)}
                placeholder="Ex: Marcelo Vasconcelos"
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Telefone Fixo / Balcão
              </label>
              <input
                type="tel"
                value={phone}
                onChange={(e) => handlePhoneChange(e.target.value, setPhone)}
                placeholder="(21) 3209-8800"
                className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {/* WhatsApp com Badge de Estado */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-bold text-slate-700">
                  WhatsApp do Responsável *
                </label>
                {phoneVerificationStatus === 'verificado' ? (
                  <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                    <span>Verificado</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setModalVerificationType('phone');
                      setIsVerificationModalOpen(true);
                    }}
                    className="text-[10px] font-bold text-indigo-700 hover:text-indigo-800 bg-indigo-50 border border-indigo-200 px-2 py-0.5 rounded-full flex items-center gap-1 cursor-pointer"
                  >
                    <ShieldAlert className="w-3 h-3 text-indigo-600" />
                    <span>Verificar</span>
                  </button>
                )}
              </div>
              <input
                type="tel"
                required
                value={whatsapp}
                onChange={(e) => {
                  handlePhoneChange(e.target.value, setWhatsapp);
                  setPhoneVerificationStatus('pendente');
                  setPhoneProofToken(undefined);
                }}
                placeholder="(21) 99812-4410"
                className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              />
            </div>

            {/* E-mail com Badge de Estado */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-bold text-slate-700">
                  E-mail do Responsável *
                </label>
                {emailVerificationStatus === 'verificado' ? (
                  <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                    <span>Verificado</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setModalVerificationType('email');
                      setIsVerificationModalOpen(true);
                    }}
                    className="text-[10px] font-bold text-indigo-700 hover:text-indigo-800 bg-indigo-50 border border-indigo-200 px-2 py-0.5 rounded-full flex items-center gap-1 cursor-pointer"
                  >
                    <ShieldAlert className="w-3 h-3 text-indigo-600" />
                    <span>Verificar</span>
                  </button>
                )}
              </div>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setEmailVerificationStatus('pendente');
                  setEmailProofToken(undefined);
                }}
                placeholder="financeiro@quiosque.com.br"
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
              />
            </div>
          </div>

          {/* Card de Homologação Cadastral Jurídica do Estabelecimento */}
          <div className="p-3 bg-amber-50 rounded-2xl border border-amber-200 text-xs space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-bold text-amber-950 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-amber-600" />
                <span>Aprovação Cadastral do Estabelecimento</span>
              </span>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-200 text-amber-900">
                {establishmentApprovalStatus === 'aprovado'
                  ? 'Homologado'
                  : establishmentApprovalStatus === 'em_analise_juridica'
                  ? 'Em Análise Jurídica'
                  : 'Pendente de Documentação'}
              </span>
            </div>
            <p className="text-[10px] text-amber-900 leading-tight">
              <strong>Regra de Compliance:</strong> O contato verificado confirma quem recebe comunicações, mas <strong>não libera automaticamente</strong> funcionalidades financeiras restritas (antecipação de recebíveis, alteração de conta bancária de repasse) até a conclusão da análise jurídica do estabelecimento.
            </p>
          </div>
        </div>

        {/* 4. QUANTIDADE DE GUARDA-SÓIS */}
        <div className="space-y-2 pt-2 border-t border-slate-100">
          <label className="block text-xs font-bold text-slate-800">
            Quantidade de Guarda-Sóis na Areia *
          </label>
          <div className="flex items-center gap-3">
            <input
              type="number"
              min="1"
              max="200"
              required
              value={totalUmbrellas}
              onChange={(e) => setTotalUmbrellas(Number(e.target.value))}
              className="w-32 px-3 py-2 text-sm font-mono font-bold bg-slate-50 border border-slate-200 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
            />
            <span className="text-xs text-slate-500">
              guarda-sóis ativos na faixa de areia
            </span>
          </div>
        </div>

        {/* Resumo do Contrato */}
        <div className="p-3 bg-slate-50 rounded-2xl border border-slate-200 text-xs space-y-1">
          <div className="flex justify-between text-slate-600 text-[11px]">
            <span>Período de Degustação:</span>
            <span className="font-bold text-emerald-700">30 dias 100% gratuitos</span>
          </div>
          <div className="flex justify-between text-slate-600 text-[11px]">
            <span>Taxa do App após 30 dias:</span>
            <span className="font-bold text-slate-900">2,0% sobre produtos</span>
          </div>
          <div className="flex justify-between text-slate-600 text-[11px]">
            <span>Taxa de Serviço 10% (Garçom):</span>
            <span className="font-bold text-emerald-700">Isenta de comissão (100% do quiosque)</span>
          </div>
        </div>

        {/* Erro de envio */}
        {submitError && (
          <div
            data-testid="kiosk-reg-submit-error"
            className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-2xl text-xs font-bold flex items-center gap-2"
          >
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{submitError}</span>
          </div>
        )}

        {/* Botão de Envio */}
        <button
          type="submit"
          data-testid="kiosk-reg-save-btn"
          disabled={isSubmitting}
          className="w-full min-h-[50px] rounded-2xl bg-slate-900 hover:bg-slate-800 disabled:opacity-60 active:scale-[0.98] text-white text-sm font-bold flex items-center justify-center gap-2 shadow-md transition-all cursor-pointer"
        >
          {isSubmitting ? (
            <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
          ) : (
            <Save className="w-4 h-4 text-amber-400" />
          )}
          <span>
            {isSubmitting ? 'Salvando Alterações...' : 'Salvar Alterações do Quiosque'}
          </span>
        </button>
      </form>

      {/* Modal de Verificação para Quiosque */}
      <ContactVerificationModal
        isOpen={isVerificationModalOpen}
        onClose={() => setIsVerificationModalOpen(false)}
        targetType="quiosque_responsavel"
        targetId={activeKiosk.id || activeKiosk.name}
        initialPhone={whatsapp}
        initialEmail={email}
        verificationType={modalVerificationType}
        onVerificationSuccess={(contactType, verifiedVal, proofToken) => {
          if (contactType === 'phone') {
            setPhoneVerificationStatus('verificado');
            setWhatsapp(verifiedVal);
            setPhoneProofToken(proofToken);
            setToastMessage('Telefone do responsável verificado com sucesso!');
          } else {
            setEmailVerificationStatus('verificado');
            setEmail(verifiedVal);
            setEmailProofToken(proofToken);
            setToastMessage('E-mail do responsável verificado com sucesso!');
          }
        }}
      />
    </div>
  );
};
