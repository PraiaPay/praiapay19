import React, { useState } from 'react';
import {
  Building2,
  MapPin,
  Phone,
  Umbrella,
  Percent,
  CheckCircle2,
  Sparkles,
  ChevronRight,
  ArrowLeft,
  ShieldCheck,
  Check,
  Store,
  QrCode,
  FileText,
  User,
  Mail,
  Zap,
  Info,
  AlertCircle,
  ShieldAlert,
  Lock,
  AlertTriangle,
  UtensilsCrossed,
  Loader2,
} from 'lucide-react';
import { KioskProfile } from '../../data/kiosksData';
import { formatCPF, formatCNPJ, validateDocument } from '../../utils/documentValidator';
import {
  formatCEP,
  sanitizeCEP,
  fetchViaCep,
  formatFullAddress,
} from '../../utils/cepService';
import { ContactVerificationModal } from '../ContactVerificationModal';
import {
  ContactVerificationStatus,
  KioskUserRole,
  VerificationProofToken,
} from '../../services/contactVerification';
import { operationsApiClient } from '../../services/operationsApiClient';
import {
  KIOSK_ADESAO_TERMS_STATUS,
  KioskAdesaoTermsModal,
  canEnableKioskTermsCheckbox,
  canSubmitKioskWithTerms,
  createInitialKioskTermsConsentState,
  markKioskTermsViewed,
  toggleKioskTermsAccepted,
} from './KioskAdesaoTermsModal';

interface KioskNovoCadastroWizardProps {
  activeKiosk?: KioskProfile | null;
  initialStep?: 1 | 2 | 3 | 4 | 5 | 6;
  onCancel: () => void;
  onSuccess: (submission: { protocol: string; kioskName: string }) => void;
}

export const KioskNovoCadastroWizard: React.FC<KioskNovoCadastroWizardProps> = ({
  initialStep = 1,
  onCancel,
  onSuccess,
}) => {
  // Step State (1 to 5 for form steps, 6 for final success screen)
  const [currentStep, setCurrentStep] = useState<1 | 2 | 3 | 4 | 5 | 6>(initialStep);

  // Form State
  // Step 1: Identificação (PJ ou PF)
  const [documentType, setDocumentType] = useState<'CNPJ' | 'CPF'>('CNPJ');
  const [documentNumber, setDocumentNumber] = useState<string>('');
  const [docError, setDocError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [legalName, setLegalName] = useState('');

  // Step 2: Localização na Orla
  const [beach, setBeach] = useState('');
  const [cep, setCep] = useState('');
  const [street, setStreet] = useState('');
  const [number, setNumber] = useState('');
  const [neighborhood, setNeighborhood] = useState('');
  const [complement, setComplement] = useState('');
  const [referencePoint, setReferencePoint] = useState('');
  const [address, setAddress] = useState('');
  const [city, setCity] = useState('');
  const [state, setState] = useState('RJ');
  const [isLoadingCep, setIsLoadingCep] = useState(false);
  const [cepNotice, setCepNotice] = useState<string | null>(null);
  const [lastFetchedCep, setLastFetchedCep] = useState('');

  // Step 3: Contatos, Papel & Verificação
  const [managerName, setManagerName] = useState('');
  const [whatsapp, setWhatsapp] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [userRole, setUserRole] = useState<KioskUserRole>('proprietario');
  const [phoneProofToken, setPhoneProofToken] = useState<VerificationProofToken | undefined>(undefined);
  const [emailProofToken, setEmailProofToken] = useState<VerificationProofToken | undefined>(undefined);
  const [phoneVerificationStatus, setPhoneVerificationStatus] = useState<ContactVerificationStatus>('pendente');
  const [emailVerificationStatus, setEmailVerificationStatus] = useState<ContactVerificationStatus>('pendente');
  const [isVerificationModalOpen, setIsVerificationModalOpen] = useState(false);
  const [modalVerificationType, setModalVerificationType] = useState<'phone' | 'email'>('phone');

  // Step 4: Estrutura & Guarda-sóis
  const [totalUmbrellas, setTotalUmbrellas] = useState<number>(30);
  const [posModel, setPosModel] = useState<string>('Maquininha Própria do Quiosque');

  // Step validation errors
  const [step1Error, setStep1Error] = useState<string | null>(null);
  const [step2Error, setStep2Error] = useState<string | null>(null);
  const [step3Error, setStep3Error] = useState<string | null>(null);
  const [step4Error, setStep4Error] = useState<string | null>(null);

  // Step 5: Termo de Adesão & Condições (inicia sempre desmarcado e exige leitura prévia)
  const [termsConsent, setTermsConsent] = useState(createInitialKioskTermsConsentState);
  const [termsGuardMessage, setTermsGuardMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const hasViewedTerms = termsConsent.hasViewedTerms;
  const acceptedTerms = termsConsent.acceptedTerms;
  const isTermsModalOpen = termsConsent.isTermsModalOpen;
  const isCheckboxEnabled = canEnableKioskTermsCheckbox(termsConsent);
  const canSubmitWithConsent = canSubmitKioskWithTerms(termsConsent);

  // Onboarding request confirmation for Step 6
  const [onboardingSubmission, setOnboardingSubmission] = useState<{
    protocol: string;
    message: string;
    kioskName: string;
    beach: string;
    city: string;
    state: string;
    totalUmbrellas: number;
  } | null>(null);

  // Pre-fill / Demonstration presets
  const handlePreFillDemo = (type: 'CNPJ' | 'CPF' = 'CNPJ') => {
    if (type === 'CPF') {
      setDocumentType('CPF');
      setDocumentNumber('529.982.247-25'); // CPF válido real
      setName('Barraca do Zé da Areia');
      setLegalName('José da Silva Santos');
      setBeach('Praia de Ipanema');
      setCep('22410-000');
      setStreet('Av. Vieira Souto');
      setNumber('380');
      setNeighborhood('Ipanema');
      setComplement('');
      setReferencePoint('Posto 9');
      setAddress('Av. Vieira Souto, 380 - Ipanema, Rio de Janeiro - RJ');
      setCity('Rio de Janeiro');
      setState('RJ');
      setManagerName('José da Silva Santos');
      setWhatsapp('(21) 99123-4567');
      setPhone('(21) 2521-8899');
      setEmail('zedapraia@praiapay.com.br');
      setTotalUmbrellas(30);
      setTermsConsent(createInitialKioskTermsConsentState());
      setTermsGuardMessage(null);
      setDocError(null);
    } else {
      setDocumentType('CNPJ');
      setDocumentNumber('11.222.333/0001-81'); // CNPJ válido real
      setName('Quiosque Sol & Sal Posto 8');
      setLegalName('Sol & Sal Bar e Restaurante da Orla Ltda');
      setBeach('Praia de Ipanema');
      setCep('22410-000');
      setStreet('Av. Vieira Souto');
      setNumber('320');
      setNeighborhood('Ipanema');
      setComplement('Loja Quiosque');
      setReferencePoint('Posto 8');
      setAddress('Av. Vieira Souto, 320 (Loja Quiosque) - Ipanema, Rio de Janeiro - RJ');
      setCity('Rio de Janeiro');
      setState('RJ');
      setManagerName('Juliana Castro');
      setWhatsapp('(21) 99123-4567');
      setPhone('(21) 2521-8899');
      setEmail('gerencia@solesalrio.com.br');
      setTotalUmbrellas(40);
      setTermsConsent(createInitialKioskTermsConsentState());
      setTermsGuardMessage(null);
      setDocError(null);
    }
  };

  const handleDocumentChange = (val: string) => {
    setDocError(null);
    if (documentType === 'CPF') {
      setDocumentNumber(formatCPF(val));
    } else {
      setDocumentNumber(formatCNPJ(val));
    }
  };

  const handleDocumentTypeChange = (type: 'CNPJ' | 'CPF') => {
    setDocumentType(type);
    setDocError(null);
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

  const handleStep1Continue = () => {
    setStep1Error(null);
    setDocError(null);
    if (!name.trim()) {
      setStep1Error('Nome Fantasia do Estabelecimento é obrigatório.');
      return;
    }
    if (!legalName.trim()) {
      setStep1Error('Razão Social ou Nome Completo do Titular é obrigatório.');
      return;
    }
    const valResult = validateDocument(documentNumber, documentType);
    if (!valResult.isValid) {
      setDocError(valResult.errorMessage || `Informe um ${documentType} válido.`);
      return;
    }
    setCurrentStep(2);
  };

  const handleStep2Continue = () => {
    setStep2Error(null);
    if (!beach.trim()) {
      setStep2Error('Nome da Praia / Orla é obrigatório.');
      return;
    }
    if (!street.trim()) {
      setStep2Error('Rua / Logradouro é obrigatório.');
      return;
    }
    if (!number.trim()) {
      setStep2Error('Número é obrigatório.');
      return;
    }
    if (!neighborhood.trim()) {
      setStep2Error('Bairro é obrigatório.');
      return;
    }
    if (!city.trim()) {
      setStep2Error('Município é obrigatório.');
      return;
    }
    if (!state.trim()) {
      setStep2Error('Selecione o Estado (UF).');
      return;
    }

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
    setAddress(computedAddress);
    setCurrentStep(3);
  };

  const handleStep3Continue = () => {
    setStep3Error(null);
    if (!managerName.trim() || managerName.trim().length < 3) {
      setStep3Error('Nome completo do responsável legal é obrigatório (mínimo 3 caracteres).');
      return;
    }
    const phoneDigits = whatsapp.replace(/\D/g, '');
    if (!phoneDigits || phoneDigits.length < 10) {
      setStep3Error('Número de WhatsApp / Celular oficial válido é obrigatório.');
      return;
    }
    if (!email.trim() || !email.includes('@') || !email.includes('.')) {
      setStep3Error('E-mail válido para relatórios e repasses é obrigatório.');
      return;
    }
    // Requisito 2: Validar telefone OU e-mail por código OTP com prova criptográfica antes de avançar
    const isVerified =
      (phoneVerificationStatus === 'verificado' && Boolean(phoneProofToken)) ||
      (emailVerificationStatus === 'verificado' && Boolean(emailProofToken));
    if (!isVerified) {
      setStep3Error('É obrigatório verificar a titularidade do WhatsApp ou do E-mail por código de confirmação antes de avançar.');
      return;
    }
    setCurrentStep(4);
  };

  const handleStep4Continue = () => {
    setStep4Error(null);
    const count = Number(totalUmbrellas);
    if (isNaN(count) || count < 1 || count > 300) {
      setStep4Error('Defina uma quantidade válida de guarda-sóis (entre 1 e 300).');
      return;
    }
    setCurrentStep(5);
  };

  const handlePhoneChange = (val: string, setter: (v: string) => void) => {
    const digits = val.replace(/\D/g, '').slice(0, 11);
    let formatted = digits;
    if (digits.length > 2) formatted = `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
    if (digits.length > 7) formatted = `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
    setter(formatted);
  };

  // Finalize Onboarding Request and advance to Step 6 (Pending Admin Approval)
  const handleFinalize = async () => {
    setSubmitError(null);
    if (!canSubmitKioskWithTerms(termsConsent)) {
      setSubmitError(
        !termsConsent.hasViewedTerms
          ? 'Abra e leia o documento completo dos Termos de Adesão antes de aceitar e enviar.'
          : 'Marque a caixa de aceite dos Termos de Adesão para concluir o envio.'
      );
      return;
    }
    const resolvedKioskName =
      name.trim() || (documentType === 'CPF' ? 'Barraca Autônoma da Praia' : 'Novo Quiosque PraiaPay');
    const resolvedBeach = beach.trim() || 'Orla da Praia';
    const resolvedCity = city.trim() || 'Rio de Janeiro';
    const resolvedState = state || 'RJ';
    const resolvedUmbrellas = Number(totalUmbrellas) || 30;

    setIsSubmitting(true);
    try {
      const res = await operationsApiClient.submitOnboardingRequest({
        kioskName: resolvedKioskName,
        legalName: legalName.trim() || (documentType === 'CPF' ? 'Pessoa Física Autônoma' : 'Gastronomia Litorânea Ltda'),
        documentType,
        documentNumber,
        beach: resolvedBeach,
        cep: cep.trim() || undefined,
        street: street.trim() || undefined,
        number: number.trim() || undefined,
        neighborhood: neighborhood.trim() || undefined,
        complement: complement.trim() || undefined,
        referencePoint: referencePoint.trim() || undefined,
        city: resolvedCity,
        state: resolvedState,
        region: 'Sudeste',
        phone: whatsapp.trim() || phone.trim(),
        whatsapp: whatsapp.trim(),
        email: email.trim(),
        managerName: managerName.trim(),
        requestedUmbrellas: resolvedUmbrellas,
        phoneVerificationProof: phoneProofToken,
        emailVerificationProof: emailProofToken,
      });

      if (!res.success || !res.data) {
        setSubmitError(res.errorMessage || 'Não foi possível enviar sua solicitação de cadastro.');
        return;
      }

      setOnboardingSubmission({
        protocol: res.data.protocol,
        message: res.data.message,
        kioskName: resolvedKioskName,
        beach: resolvedBeach,
        city: resolvedCity,
        state: resolvedState,
        totalUmbrellas: resolvedUmbrellas,
      });
      setCurrentStep(6);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Step 6 Completion handler
  const handleCompleteOnboarding = () => {
    if (onboardingSubmission) {
      onSuccess({
        protocol: onboardingSubmission.protocol,
        kioskName: onboardingSubmission.kioskName,
      });
    } else {
      onCancel();
    }
  };

  return (
    <div className="w-full h-full flex flex-col justify-between p-3 sm:p-4 bg-slate-50 text-slate-900 overflow-hidden select-none">
      {/* ===================================================================== */}
      {/* 1. CABEÇALHO DO WIZARD: INDICADOR DISCRETO DE PROGRESSO E TÍTULO       */}
      {/* ===================================================================== */}
      <div className="shrink-0 space-y-1.5">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={currentStep === 1 || currentStep === 6 ? onCancel : () => setCurrentStep((s) => (s - 1) as any)}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white hover:bg-slate-200 border border-slate-200 text-xs font-bold text-slate-700 active:scale-95 transition-all cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>{currentStep === 1 ? 'Cancelar' : currentStep === 6 ? 'Fechar' : 'Voltar'}</span>
          </button>

          <div className="flex items-center gap-1.5">
            <span className="text-xs font-black text-slate-900">
              {currentStep === 6 ? 'Solicitação Enviada!' : `Passo ${currentStep} de 5`}
            </span>
          </div>
        </div>

        {/* Stepper Dots Interativos (1 a 5) */}
        {currentStep <= 5 && (
          <div className="flex items-center justify-between gap-1 pt-0.5">
            {[
              { num: 1, label: 'Identificação' },
              { num: 2, label: 'Localização' },
              { num: 3, label: 'Contatos' },
              { num: 4, label: 'Operação' },
              { num: 5, label: 'Contrato' },
            ].map((st, idx) => (
              <React.Fragment key={st.num}>
                <button
                  type="button"
                  onClick={() => setCurrentStep(st.num as any)}
                  className={`flex-1 py-1 rounded-lg text-[10px] font-bold text-center transition-all cursor-pointer ${
                    currentStep === st.num
                      ? 'bg-slate-900 text-white shadow-xs'
                      : currentStep > st.num
                      ? 'bg-emerald-100 text-emerald-800'
                      : 'bg-slate-200 text-slate-500'
                  }`}
                  title={`Ir para ${st.label}`}
                >
                  {st.num}. {st.label}
                </button>
                {idx < 4 && <span className="text-slate-300 text-[10px]">•</span>}
              </React.Fragment>
            ))}
          </div>
        )}
      </div>

      {/* ===================================================================== */}
      {/* 2. CONTEÚDO DE CADA ETAPA (1 TELA POR VEZ, 100% CONTIDA NO VIEWPORT)  */}
      {/* ===================================================================== */}
      <div className="flex-1 my-2 flex flex-col justify-start min-h-0 space-y-2">
        {/* =================================================================== */}
        {/* ETAPA 1 DE 5: IDENTIFICAÇÃO DO QUIOSQUE (CNPJ E RAZÃO SOCIAL)       */}
        {/* =================================================================== */}
        {currentStep === 1 && (
          <div className="flex-1 flex flex-col justify-between space-y-2">
            <div className="p-3 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-2.5">
              <div className="flex items-center gap-2 pb-1.5 border-b border-slate-100">
                <div className="w-8 h-8 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center font-bold">
                  <Building2 className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs font-bold text-slate-900 leading-tight">
                    Identificação do Estabelecimento
                  </h3>
                  <p className="text-[10px] text-slate-500">
                    Dados fiscais e nome que aparecerá no celular dos clientes
                  </p>
                </div>
              </div>

              {/* Seletor Pessoa Jurídica (CNPJ) vs Pessoa Física (CPF) */}
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  Tipo de Cadastro do Estabelecimento:
                </label>
                <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-xl">
                  <button
                    type="button"
                    onClick={() => handleDocumentTypeChange('CNPJ')}
                    className={`py-1.5 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                      documentType === 'CNPJ'
                        ? 'bg-white text-slate-950 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <Building2 className="w-3.5 h-3.5 text-sky-600" />
                    <span>Pessoa Jurídica (CNPJ)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDocumentTypeChange('CPF')}
                    className={`py-1.5 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                      documentType === 'CPF'
                        ? 'bg-white text-slate-950 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <User className="w-3.5 h-3.5 text-amber-600" />
                    <span>Pessoa Física (CPF)</span>
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-0.5">
                  Nome Fantasia do Quiosque / Barraca *
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={documentType === 'CPF' ? 'Ex: Barraca do Zé da Areia' : 'Ex: Quiosque Tropical Beach'}
                  className="w-full px-3 py-2 text-xs font-bold bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-0.5">
                  {documentType === 'CNPJ' ? 'Razão Social da Empresa *' : 'Nome Completo do Titular (PF) *'}
                </label>
                <input
                  type="text"
                  value={legalName}
                  onChange={(e) => setLegalName(e.target.value)}
                  placeholder={documentType === 'CPF' ? 'Ex: José da Silva Santos' : 'Ex: Tropical Beach Gastronomia Ltda'}
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-0.5">
                  <label className="block text-[11px] font-bold text-slate-700">
                    {documentType === 'CNPJ' ? 'CNPJ do Estabelecimento *' : 'CPF do Titular / Autônomo *'}
                  </label>
                  <span className="text-[10px] text-slate-500 font-mono">
                    Validação Módulo 11
                  </span>
                </div>
                <input
                  type="text"
                  value={documentNumber}
                  maxLength={documentType === 'CPF' ? 14 : 18}
                  onChange={(e) => handleDocumentChange(e.target.value)}
                  placeholder={documentType === 'CPF' ? '000.000.000-00' : '00.000.000/0000-00'}
                  className={`w-full px-3 py-2 text-xs font-mono font-bold bg-slate-50 border rounded-xl text-slate-900 focus:outline-none ${
                    docError ? 'border-rose-500 bg-rose-50/50 focus:border-rose-600' : 'border-slate-300 focus:border-sky-500'
                  }`}
                />
                {docError && (
                  <p className="text-[11px] text-rose-600 font-bold mt-1 flex items-center gap-1 animate-shake">
                    <span>⚠</span>
                    <span>{docError}</span>
                  </p>
                )}
                {step1Error && (
                  <p className="text-[11px] text-rose-600 font-bold mt-1 flex items-center gap-1 animate-shake">
                    <span>⚠</span>
                    <span>{step1Error}</span>
                  </p>
                )}
              </div>
            </div>

            <div className="p-2.5 bg-sky-50 rounded-2xl border border-sky-200 text-xs flex items-start gap-2">
              <Sparkles className="w-4 h-4 text-sky-700 shrink-0 mt-0.5" />
              <p className="text-[11px] text-sky-950 leading-snug">
                <strong>Degustação de 30 Dias:</strong> O cadastro não exige cartão de crédito corporativo. O quiosque começa a faturar imediatamente.
              </p>
            </div>
          </div>
        )}

        {/* =================================================================== */}
        {/* ETAPA 2 DE 5: LOCALIZAÇÃO NA ORLA & CEP                              */}
        {/* =================================================================== */}
        {currentStep === 2 && (
          <div className="flex-1 flex flex-col justify-between space-y-2 overflow-y-auto no-scrollbar">
            <div className="p-3 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-2">
              <div className="flex items-center gap-2 pb-1.5 border-b border-slate-100">
                <div className="w-8 h-8 rounded-xl bg-sky-100 text-sky-700 flex items-center justify-center font-bold">
                  <MapPin className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs font-bold text-slate-900 leading-tight">
                    Localização & Endereço
                  </h3>
                  <p className="text-[10px] text-slate-500">
                    Onde seu quiosque e guarda-sóis estão localizados na orla
                  </p>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-0.5">
                  Praia / Orla *
                </label>
                <input
                  type="text"
                  value={beach}
                  onChange={(e) => setBeach(e.target.value)}
                  placeholder="Ex: Praia de Copacabana"
                  className="w-full px-3 py-2 text-xs font-bold bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                />
              </div>

              {/* CEP com Busca Automática ViaCEP */}
              <div>
                <div className="flex items-center justify-between mb-0.5">
                  <label className="block text-[11px] font-bold text-slate-700">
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
                  className="w-full px-3 py-2 text-xs font-mono font-bold bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                />
                {cepNotice && (
                  <p className={`text-[10px] font-semibold mt-1 ${
                    cepNotice.startsWith('✓') ? 'text-emerald-700 font-bold' : 'text-amber-700'
                  }`}>
                    {cepNotice}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-2">
                  <label className="block text-[11px] font-bold text-slate-700 mb-0.5">
                    Rua / Logradouro *
                  </label>
                  <input
                    type="text"
                    value={street}
                    onChange={(e) => setStreet(e.target.value)}
                    placeholder="Ex: Av. Atlântica"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-0.5">
                    Número *
                  </label>
                  <input
                    type="text"
                    value={number}
                    onChange={(e) => setNumber(e.target.value)}
                    placeholder="Ex: 1420 ou S/N"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-0.5">
                    Bairro *
                  </label>
                  <input
                    type="text"
                    value={neighborhood}
                    onChange={(e) => setNeighborhood(e.target.value)}
                    placeholder="Ex: Copacabana"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-0.5">
                    Complemento (opcional)
                  </label>
                  <input
                    type="text"
                    value={complement}
                    onChange={(e) => setComplement(e.target.value)}
                    placeholder="Ex: Quiosque Q-12"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-0.5">
                  Ponto de Referência / Posto (opcional)
                </label>
                <input
                  type="text"
                  value={referencePoint}
                  onChange={(e) => setReferencePoint(e.target.value)}
                  placeholder="Ex: Em frente ao Posto 4, na calçada da praia"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-0.5">
                    Cidade *
                  </label>
                  <input
                    type="text"
                    value={city}
                    onChange={(e) => setCity(e.target.value)}
                    placeholder="Rio de Janeiro"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-700 mb-0.5">
                    Estado (UF) *
                  </label>
                  <select
                    value={state}
                    onChange={(e) => setState(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-bold bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                  >
                    <option value="RJ">RJ - Rio de Janeiro</option>
                    <option value="SP">SP - São Paulo</option>
                    <option value="SC">SC - Santa Catarina</option>
                    <option value="BA">BA - Bahia</option>
                    <option value="CE">CE - Ceará</option>
                    <option value="PE">PE - Pernambuco</option>
                    <option value="AL">AL - Alagoas</option>
                    <option value="ES">ES - Espírito Santo</option>
                    <option value="PR">PR - Paraná</option>
                    <option value="RS">RS - Rio Grande do Sul</option>
                  </select>
                </div>
              </div>
              {step2Error && (
                <p className="text-[11px] text-rose-600 font-bold mt-1 flex items-center gap-1 animate-shake">
                  <span>⚠</span>
                  <span>{step2Error}</span>
                </p>
              )}
            </div>

            <div className="p-2.5 bg-emerald-50 rounded-2xl border border-emerald-200 text-xs flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span className="text-[11px] text-emerald-950 font-medium">
                Os clientes escaneiam o QR code no guarda-sol e já abrem sua comanda na praia.
              </span>
            </div>
          </div>
        )}

        {/* =================================================================== */}
        {/* ETAPA 3 DE 5: CONTATOS & RESPONSÁVEL                                */}
        {/* =================================================================== */}
        {currentStep === 3 && (
          <div className="flex-1 flex flex-col justify-between space-y-2 overflow-y-auto no-scrollbar">
            <div className="p-3 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-2.5">
              <div className="flex items-center gap-2 pb-1.5 border-b border-slate-100">
                <div className="w-8 h-8 rounded-xl bg-indigo-100 text-indigo-700 flex items-center justify-center font-bold">
                  <User className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs font-bold text-slate-900 leading-tight">
                    Responsável & Verificação de Contatos
                  </h3>
                  <p className="text-[10px] text-slate-500">
                    Dados do responsável legal e validação criptográfica de contatos
                  </p>
                </div>
              </div>

              {/* Seletor de Papel / Perfil */}
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  Função do Responsável no Estabelecimento:
                </label>
                <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl text-center">
                  <button
                    type="button"
                    onClick={() => setUserRole('proprietario')}
                    className={`py-1.5 px-1.5 rounded-lg text-[10px] font-bold transition-all cursor-pointer ${
                      userRole === 'proprietario'
                        ? 'bg-white text-slate-950 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Proprietário (Total)
                  </button>
                  <button
                    type="button"
                    onClick={() => setUserRole('gerente')}
                    className={`py-1.5 px-1.5 rounded-lg text-[10px] font-bold transition-all cursor-pointer ${
                      userRole === 'gerente'
                        ? 'bg-white text-slate-950 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Gerente (Operação)
                  </button>
                  <button
                    type="button"
                    onClick={() => setUserRole('atendente')}
                    className={`py-1.5 px-1.5 rounded-lg text-[10px] font-bold transition-all cursor-pointer ${
                      userRole === 'atendente'
                        ? 'bg-white text-slate-950 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Atendente (Areia)
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-0.5">
                  Nome do Responsável *
                </label>
                <input
                  type="text"
                  value={managerName}
                  onChange={(e) => setManagerName(e.target.value)}
                  placeholder="Ex: Carlos Eduardo Mendes"
                  className="w-full px-3 py-2 text-xs font-bold bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                />
              </div>

              {/* WhatsApp com Badge de Estado de Verificação */}
              <div>
                <div className="flex items-center justify-between mb-0.5">
                  <label className="block text-[11px] font-bold text-slate-700">
                    WhatsApp Comercial / Operação *
                  </label>
                  {phoneVerificationStatus === 'verificado' ? (
                    <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                      <span>WhatsApp Verificado</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setModalVerificationType('phone');
                        setIsVerificationModalOpen(true);
                      }}
                      className="text-[10px] font-bold text-indigo-700 hover:text-indigo-800 bg-indigo-50 border border-indigo-200 px-2 py-0.5 rounded-full flex items-center gap-1 cursor-pointer transition-all"
                    >
                      <ShieldAlert className="w-3 h-3 text-indigo-600" />
                      <span>Verificar Número</span>
                    </button>
                  )}
                </div>
                <input
                  type="tel"
                  value={whatsapp}
                  onChange={(e) => {
                    handlePhoneChange(e.target.value, setWhatsapp);
                    setPhoneVerificationStatus('pendente');
                    setPhoneProofToken(undefined);
                  }}
                  placeholder="(21) 98765-4321"
                  className="w-full px-3 py-2 text-xs font-mono font-bold bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                />
              </div>

              {/* E-mail com Badge de Estado de Verificação */}
              <div>
                <div className="flex items-center justify-between mb-0.5">
                  <label className="block text-[11px] font-bold text-slate-700">
                    E-mail para Relatórios e Repasses *
                  </label>
                  {emailVerificationStatus === 'verificado' ? (
                    <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                      <span>E-mail Verificado</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setModalVerificationType('email');
                        setIsVerificationModalOpen(true);
                      }}
                      className="text-[10px] font-bold text-indigo-700 hover:text-indigo-800 bg-indigo-50 border border-indigo-200 px-2 py-0.5 rounded-full flex items-center gap-1 cursor-pointer transition-all"
                    >
                      <ShieldAlert className="w-3 h-3 text-indigo-600" />
                      <span>Verificar E-mail</span>
                    </button>
                  )}
                </div>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setEmailVerificationStatus('pendente');
                    setEmailProofToken(undefined);
                  }}
                  placeholder="contato@quiosque.com.br"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-300 rounded-xl text-slate-900 focus:outline-none focus:border-sky-500"
                />
              </div>

              {/* Credenciais geradas na aprovação */}
              <div className="p-2.5 bg-sky-50 border border-sky-200 rounded-xl text-[10px] text-sky-900 flex items-start gap-2">
                <Lock className="w-3.5 h-3.5 text-sky-700 shrink-0 mt-0.5" />
                <span>
                  <strong>Credenciais e PIN de Gerente:</strong> após a análise e aprovação administrativa pela plataforma, o acesso do gestor e o PIN inicial serão gerados com segurança.
                </span>
              </div>
              {step3Error && (
                <p className="text-[11px] text-rose-600 font-bold mt-1.5 p-2 bg-rose-50 border border-rose-200 rounded-xl flex items-center gap-1.5 animate-shake">
                  <span>⚠</span>
                  <span>{step3Error}</span>
                </p>
              )}
            </div>

            {/* Aviso Obrigatório: Contato Verificado != Aprovação Cadastral do Quiosque */}
            <div className="p-2.5 bg-amber-50 rounded-2xl border border-amber-200 text-amber-950 text-xs flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div className="text-[10px] leading-tight text-amber-900">
                <p className="font-bold text-amber-950">
                  Diferenciação Jurídica Obrigatória:
                </p>
                <p className="mt-0.5">
                  A verificação dos contatos valida apenas a titularidade de comunicação do responsável. 
                  A <strong>aprovação cadastral</strong> e liberação de funções financeiras restritas (antecipação e alteração de conta bancária) dependem de análise documental prévia do quiosque.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* =================================================================== */}
        {/* ETAPA 4 DE 5: ESTRUTURA OPERACIONAL (GUARDA-SÓIS E MAQUININHA)       */}
        {/* =================================================================== */}
        {currentStep === 4 && (
          <div className="flex-1 flex flex-col justify-between space-y-2">
            <div className="p-3 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-2.5">
              <div className="flex items-center gap-2 pb-1.5 border-b border-slate-100">
                <div className="w-8 h-8 rounded-xl bg-orange-100 text-orange-700 flex items-center justify-center font-bold">
                  <Umbrella className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs font-bold text-slate-900 leading-tight">
                    Estrutura Operacional na Areia
                  </h3>
                  <p className="text-[10px] text-slate-500">
                    Defina a quantidade de guarda-sóis e maquininha do quiosque
                  </p>
                </div>
              </div>

                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-[11px] font-bold text-slate-700">
                    Quantidade de Guarda-Sóis na Areia:
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={1}
                      max={200}
                      value={totalUmbrellas}
                      onChange={(e) => setTotalUmbrellas(Math.max(1, parseInt(e.target.value) || 1))}
                      className="w-20 px-2 py-1 text-sm font-black font-mono bg-slate-50 border-2 border-slate-300 rounded-lg text-slate-950 focus:outline-none focus:border-sky-500 text-center"
                    />
                    <span className="text-[11px] font-bold text-slate-500">unid.</span>
                  </div>
                </div>

                {/* Botões de Seleção Rápida */}
                <div className="grid grid-cols-4 gap-1.5 pt-0.5">
                  {[15, 30, 45, 60].map((count) => (
                    <button
                      key={count}
                      type="button"
                      onClick={() => setTotalUmbrellas(count)}
                      className={`py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                        totalUmbrellas === count
                          ? 'bg-slate-900 text-white shadow-xs'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      {count} GS
                    </button>
                  ))}
                </div>

              <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-200 space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-slate-800">Maquininha de Cartão:</span>
                  <span className="text-[10px] px-2 py-0.5 bg-emerald-100 text-emerald-800 rounded font-bold">
                    Própria do Quiosque
                  </span>
                </div>
                <p className="text-[10px] text-slate-500 leading-snug">
                  O atendente leva a maquininha do quiosque até o cliente na areia. Sem taxas extras de gateway para o quiosque!
                </p>
              </div>

              {/* Cardápio Limpo e Personalizado */}
              <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-200 text-xs text-slate-600 flex items-center gap-2">
                <UtensilsCrossed className="w-4 h-4 text-slate-500 shrink-0" />
                <span className="text-[11px] text-slate-700">
                  O cardápio inicia limpo e pronto para o cadastro personalizado dos pratos e bebidas do seu quiosque.
                </span>
              </div>
              {step4Error && (
                <p className="text-[11px] text-rose-600 font-bold mt-1 flex items-center gap-1 animate-shake">
                  <span>⚠</span>
                  <span>{step4Error}</span>
                </p>
              )}
            </div>

            <div className="p-2.5 bg-sky-50 rounded-2xl border border-sky-200 text-xs flex items-center gap-2">
              <QrCode className="w-4 h-4 text-sky-700 shrink-0" />
              <span className="text-[11px] text-sky-900 font-medium">
                QR Codes individuais para cada guarda-sol serão gerados automaticamente.
              </span>
            </div>
          </div>
        )}

        {/* =================================================================== */}
        {/* ETAPA 5 DE 5: CONDIÇÕES COMERCIAIS & TERMOS (30 DIAS GRÁTIS + 2%)   */}
        {/* =================================================================== */}
        {currentStep === 5 && (
          <div className="flex-1 flex flex-col justify-between space-y-2 overflow-y-auto no-scrollbar min-h-0">
            <div className="p-3 bg-gradient-to-br from-amber-500 to-orange-600 text-white rounded-2xl shadow-md space-y-2 shrink-0">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-white text-amber-600 flex items-center justify-center font-black shrink-0">
                  <Sparkles className="w-4 h-4 stroke-[2.5]" />
                </div>
                <div>
                  <h3 className="text-xs font-black tracking-tight leading-tight">
                    Condições Especiais de Adesão
                  </h3>
                  <p className="text-[10px] text-amber-100">
                    Contrato transparente sem pegadinhas
                  </p>
                </div>
              </div>

              <div className="p-2.5 bg-slate-950/30 rounded-xl border border-white/20 space-y-1.5 text-[11px]">
                <div className="flex items-start gap-1.5">
                  <span className="text-amber-300 font-bold">✓</span>
                  <span>
                    <strong>30 dias 100% gratuitos:</strong> Comece hoje sem custo de adesão.
                  </span>
                </div>
                <div className="flex items-start gap-1.5">
                  <span className="text-amber-300 font-bold">✓</span>
                  <span>
                    <strong>Taxa de apenas 2,0%</strong> sobre produtos após os 30 dias.
                  </span>
                </div>
                <div className="flex items-start gap-1.5">
                  <span className="text-amber-300 font-bold">✓</span>
                  <span>
                    <strong>Taxa de serviço (10% garçom) 100% isenta:</strong> Repasse integral aos garçons sem comissão do app!
                  </span>
                </div>
              </div>
            </div>

            {/* Leitura obrigatória + Checkbox de Aceite dos Termos */}
            <div className="p-3 bg-white rounded-2xl border-2 border-slate-200 shadow-2xs space-y-2.5 shrink-0">
              <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 border border-amber-300 text-[10px] font-black uppercase text-amber-900">
                    <ShieldAlert className="w-3 h-3 shrink-0" />
                    <span>{KIOSK_ADESAO_TERMS_STATUS}</span>
                  </span>
                  <span
                    data-testid="kiosk-terms-read-status"
                    className={`text-[10px] font-bold ${
                      hasViewedTerms ? 'text-emerald-700' : 'text-amber-800'
                    }`}
                  >
                    {hasViewedTerms ? '✓ Leitura concluída' : 'Leitura obrigatória'}
                  </span>
                </div>

                <button
                  type="button"
                  data-testid="open-kiosk-terms-btn"
                  onClick={() => {
                    setTermsGuardMessage(null);
                    setTermsConsent((prev) => ({ ...prev, isTermsModalOpen: true }));
                  }}
                  className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-white hover:bg-slate-50 border border-amber-300 text-slate-900 text-xs font-extrabold flex items-center justify-center gap-1.5 shadow-2xs active:scale-[0.99] transition-all cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                  <span>
                    {hasViewedTerms
                      ? 'Reabrir Termos de Adesão (Documento Provisório)'
                      : 'Abrir e ler Termos de Adesão (Documento Provisório)'}
                  </span>
                </button>
              </div>

              <div
                onClick={() => {
                  if (!isCheckboxEnabled) {
                    setTermsGuardMessage(
                      'Abra e conclua a leitura do documento provisório acima antes de marcar o aceite.'
                    );
                  }
                }}
                className={`flex items-start gap-2.5 p-2 rounded-xl border transition-colors ${
                  isCheckboxEnabled
                    ? 'border-slate-200 bg-slate-50/70'
                    : 'border-slate-200 bg-slate-100/70 opacity-75'
                }`}
              >
                <input
                  type="checkbox"
                  id="terms-check"
                  data-testid="kiosk-terms-checkbox"
                  disabled={!isCheckboxEnabled}
                  checked={acceptedTerms}
                  onChange={(e) => {
                    if (!isCheckboxEnabled) {
                      setTermsGuardMessage(
                        'Abra e conclua a leitura do documento provisório acima antes de marcar o aceite.'
                      );
                      return;
                    }
                    setTermsGuardMessage(null);
                    setSubmitError(null);
                    setTermsConsent((prev) => toggleKioskTermsAccepted(prev, e.target.checked));
                  }}
                  className={`mt-0.5 rounded text-emerald-600 focus:ring-emerald-500 ${
                    isCheckboxEnabled ? 'cursor-pointer' : 'cursor-not-allowed'
                  }`}
                />
                <label
                  htmlFor="terms-check"
                  className={`text-xs font-bold leading-snug ${
                    isCheckboxEnabled ? 'text-slate-900 cursor-pointer' : 'text-slate-500 cursor-not-allowed'
                  }`}
                >
                  Li e concordo com os{' '}
                  <button
                    type="button"
                    data-testid="open-kiosk-terms-inline-link"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setTermsGuardMessage(null);
                      setTermsConsent((prev) => ({ ...prev, isTermsModalOpen: true }));
                    }}
                    className="text-sky-700 underline hover:text-sky-800 font-extrabold cursor-pointer"
                  >
                    Termos de Adesão do PraiaPay (Provisório)
                  </button>{' '}
                  e início dos 30 dias de degustação gratuita.
                </label>
              </div>

              {!hasViewedTerms && (
                <p
                  data-testid="kiosk-terms-locked-hint"
                  className="text-[11px] font-semibold text-amber-800 bg-amber-50/70 border border-amber-200 rounded-xl px-2.5 py-1.5 flex items-center gap-1.5"
                >
                  <Info className="w-3.5 h-3.5 shrink-0 text-amber-700" />
                  <span>
                    {termsGuardMessage ||
                      'Para habilitar a caixa de aceite, abra e visualize o documento provisório acima.'}
                  </span>
                </p>
              )}

              <div className="p-2 bg-slate-50 rounded-xl text-[10px] text-slate-500 font-mono">
                Estabelecimento: <strong>{name}</strong> · {documentType}: <strong>{documentNumber}</strong>
              </div>

              {submitError && (
                <p className="text-[11px] text-rose-600 font-bold p-2 bg-rose-50 border border-rose-200 rounded-xl flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>{submitError}</span>
                </p>
              )}
            </div>
          </div>
        )}

        {/* =================================================================== */}
        {/* ETAPA 6: CONFIRMAÇÃO DO PROTOCOLO EM ANÁLISE ADMINISTRATIVA          */}
        {/* =================================================================== */}
        {currentStep === 6 && (
          <div className="flex-1 flex flex-col justify-between space-y-2 animate-fade-in">
            <div className="p-4 bg-white rounded-3xl border-2 border-sky-300 shadow-md space-y-3 text-center">
              <div className="w-14 h-14 rounded-2xl bg-sky-100 text-sky-600 flex items-center justify-center mx-auto shadow-sm">
                <ShieldCheck className="w-8 h-8 stroke-[2.5]" />
              </div>

              <div>
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-bold uppercase tracking-wider">
                  <Sparkles className="w-3 h-3 text-amber-600" />
                  Em Análise · Aguardando Aprovação Administrativa
                </span>
                <h2 className="text-base font-black text-slate-950 mt-1">
                  {onboardingSubmission?.kioskName || name}
                </h2>
                <p className="text-[11px] text-slate-500">
                  {onboardingSubmission?.beach || beach} · {onboardingSubmission?.city || city}/{onboardingSubmission?.state || state}
                </p>
              </div>

              <div className="p-3 bg-slate-50 rounded-2xl border border-slate-200 text-xs space-y-1.5 text-left">
                <div className="flex justify-between">
                  <span className="text-slate-500">Protocolo da Solicitação:</span>
                  <span className="font-mono font-black text-sky-700">
                    {onboardingSubmission?.protocol || 'PP-CAD'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Status do Fluxo:</span>
                  <span className="font-bold text-amber-700">Em análise pela plataforma</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Guarda-sóis Solicitados:</span>
                  <span className="font-mono font-bold text-slate-900">
                    {onboardingSubmission?.totalUmbrellas || totalUmbrellas} unidades
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Condição na Aprovação:</span>
                  <span className="font-bold text-emerald-700">30 dias grátis + 2,0% pós-trial</span>
                </div>
              </div>

              <div className="p-2.5 bg-sky-50 rounded-xl border border-sky-200 text-[11px] text-sky-950 font-medium text-left">
                Sua solicitação entrou na fila oficial de análise do PraiaPay. Após a aprovação administrativa, o quiosque será ativado com as credenciais de acesso e o período gratuito.
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ===================================================================== */}
      {/* 3. RODAPÉ FIXO COM BOTÕES EXPLÍCITOS (VOLTAR, CONTINUAR, CONFIRMAR)   */}
      {/* ===================================================================== */}
      <div className="shrink-0 pt-2 border-t border-slate-200">
        {currentStep === 1 && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="min-h-[44px] py-2.5 px-3 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 rounded-xl text-xs font-bold active:scale-[0.98] cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={handleStep1Continue}
              className="min-h-[44px] py-2.5 px-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-black flex items-center justify-center gap-1 shadow-sm active:scale-[0.98] cursor-pointer"
            >
              <span>Continuar</span>
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        )}

        {currentStep === 2 && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setCurrentStep(1)}
              className="min-h-[44px] py-2.5 px-3 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 rounded-xl text-xs font-bold active:scale-[0.98] cursor-pointer"
            >
              ← Voltar
            </button>
            <button
              type="button"
              onClick={handleStep2Continue}
              className="min-h-[44px] py-2.5 px-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-black flex items-center justify-center gap-1 shadow-sm active:scale-[0.98] cursor-pointer"
            >
              <span>Continuar</span>
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        )}

        {currentStep === 3 && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setCurrentStep(2)}
              className="min-h-[44px] py-2.5 px-3 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 rounded-xl text-xs font-bold active:scale-[0.98] cursor-pointer"
            >
              ← Voltar
            </button>
            <button
              type="button"
              onClick={handleStep3Continue}
              className="min-h-[44px] py-2.5 px-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-black flex items-center justify-center gap-1 shadow-sm active:scale-[0.98] cursor-pointer"
            >
              <span>Continuar</span>
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        )}

        {currentStep === 4 && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setCurrentStep(3)}
              className="min-h-[44px] py-2.5 px-3 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 rounded-xl text-xs font-bold active:scale-[0.98] cursor-pointer"
            >
              ← Voltar
            </button>
            <button
              type="button"
              onClick={handleStep4Continue}
              className="min-h-[44px] py-2.5 px-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-black flex items-center justify-center gap-1 shadow-sm active:scale-[0.98] cursor-pointer"
            >
              <span>Continuar</span>
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        )}

        {currentStep === 5 && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setCurrentStep(4)}
              disabled={isSubmitting}
              className="min-h-[44px] py-2.5 px-3 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 rounded-xl text-xs font-bold active:scale-[0.98] cursor-pointer disabled:opacity-50"
            >
              ← Voltar
            </button>
            <button
              type="button"
              data-testid="kiosk-wizard-submit-btn"
              disabled={!canSubmitWithConsent || isSubmitting}
              onClick={handleFinalize}
              className={`min-h-[44px] py-2.5 px-3 rounded-xl text-xs font-black flex items-center justify-center gap-1 shadow-md transition-all ${
                canSubmitWithConsent && !isSubmitting
                  ? 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-600/30 active:scale-[0.98] cursor-pointer'
                  : 'bg-slate-300 text-slate-500 cursor-not-allowed'
              }`}
            >
              {isSubmitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <CheckCircle2 className="w-4 h-4" />
              )}
              <span>{isSubmitting ? 'Enviando...' : 'Enviar para Aprovação ✓'}</span>
            </button>
          </div>
        )}

        {currentStep === 6 && (
          <div className="space-y-2">
            <button
              type="button"
              onClick={handleCompleteOnboarding}
              className="w-full min-h-[48px] py-3 px-4 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-black flex items-center justify-center gap-2 shadow-lg active:scale-[0.98] cursor-pointer transition-all"
            >
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              <span>Concluir e Voltar ao Painel →</span>
            </button>
          </div>
        )}
      </div>

      {/* Modal de Verificação para Quiosque */}
      <ContactVerificationModal
        isOpen={isVerificationModalOpen}
        onClose={() => setIsVerificationModalOpen(false)}
        targetType="quiosque_responsavel"
        targetId={name || 'novo_quiosque'}
        initialPhone={whatsapp}
        initialEmail={email}
        verificationType={modalVerificationType}
        onVerificationSuccess={(contactType, verifiedVal, proofToken) => {
          if (contactType === 'phone') {
            setPhoneVerificationStatus('verificado');
            setWhatsapp(verifiedVal);
            setPhoneProofToken(proofToken);
          } else {
            setEmailVerificationStatus('verificado');
            setEmail(verifiedVal);
            setEmailProofToken(proofToken);
          }
        }}
      />

      {/* Modal de Termos de Adesão do Quiosque (Provisório - Pendente de Aprovação Jurídica) */}
      <KioskAdesaoTermsModal
        isOpen={isTermsModalOpen}
        hasViewed={hasViewedTerms}
        onClose={() =>
          setTermsConsent((prev) => ({
            ...prev,
            isTermsModalOpen: false,
          }))
        }
        onConfirmRead={() => {
          setTermsGuardMessage(null);
          setSubmitError(null);
          setTermsConsent((prev) => markKioskTermsViewed(prev));
        }}
      />
    </div>
  );
};
