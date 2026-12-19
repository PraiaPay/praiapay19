import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, CheckCircle2, FileText, ShieldAlert, X } from 'lucide-react';

export const KIOSK_ADESAO_TERMS_STATUS = 'PENDENTE DE APROVAÇÃO JURÍDICA';
export const KIOSK_ADESAO_TERMS_BANNER =
  'DOCUMENTO PROVISÓRIO — PENDENTE DE APROVAÇÃO JURÍDICA';
export const KIOSK_ADESAO_TERMS_VERSION = 'PROVISORIO-PENDENTE-APROVACAO-JURIDICA';

export interface ProvisionalTermSection {
  id: string;
  title: string;
  body: string;
}

export const KIOSK_ADESAO_PROVISIONAL_SECTIONS: ProvisionalTermSection[] = [
  {
    id: 'status-provisorio',
    title: '1. Natureza Provisória do Documento (Pendente de Aprovação Jurídica)',
    body: 'Este documento possui caráter exclusivamente provisório e informativo, servindo apenas para validar a etapa de leitura e ciência no fluxo de solicitação de cadastro de quiosques. O texto jurídico definitivo ainda está PENDENTE DE APROVAÇÃO JURÍDICA e este rascunho não deve ser considerado um termo oficial aprovado.',
  },
  {
    id: 'fluxo-solicitacao',
    title: '2. Solicitação de Pré-Cadastro e Análise Administrativa',
    body: 'O envio deste formulário registra uma solicitação de pré-cadastro que entra na fila de análise administrativa da plataforma PraiaPay. A ativação operacional do quiosque, bem como a geração das credenciais iniciais de acesso e do PIN de gerência, ocorre somente após a aprovação administrativa da solicitação.',
  },
  {
    id: 'condicoes-comerciais',
    title: '3. Condições Comerciais Apresentadas no Cadastro (Texto Provisório)',
    body: 'Conforme resumido na tela de adesão para posterior formalização jurídica: (a) período de degustação de 30 (trinta) dias gratuitos sem custo inicial de adesão; (b) aplicação da taxa de 2,0% sobre produtos vendidos após os 30 dias; (c) isenção da taxa do aplicativo sobre a taxa de serviço de 10% destinada aos garçons; e (d) uso da maquininha de cartão própria do quiosque pelo atendente na areia.',
  },
  {
    id: 'dados-verificacao',
    title: '4. Veracidade dos Dados e Verificação de Contatos',
    body: 'Os dados informados nas etapas anteriores (CPF ou CNPJ, nome fantasia, razão social ou titular, localização na orla, quantidade de guarda-sóis e contatos do responsável) são utilizados para identificação do estabelecimento e análise cadastral. A verificação prévia de WhatsApp ou e-mail comprova apenas a titularidade de comunicação e não substitui a homologação cadastral pela plataforma.',
  },
  {
    id: 'uso-operacional',
    title: '5. Segurança Operacional e Privacidade (Resumo Provisório)',
    body: 'As informações fornecidas são utilizadas para o processamento da fila de análise, emissão do protocolo de acompanhamento e futura operação dos guarda-sóis e comandas no painel do quiosque. As diretrizes jurídicas completas de privacidade e tratamento de dados aguardam consolidação no texto oficial pendente de aprovação jurídica.',
  },
  {
    id: 'registro-leitura',
    title: '6. Ciência Prévia para Prosseguimento do Cadastro',
    body: 'Ao concluir a leitura deste documento provisório e marcar manualmente a caixa de seleção na tela anterior, o usuário confirma que visualizou estas informações provisórias (pendentes de aprovação jurídica) para prosseguir com o envio da solicitação de cadastro do quiosque.',
  },
];

export interface KioskTermsConsentState {
  hasViewedTerms: boolean;
  acceptedTerms: boolean;
  isTermsModalOpen: boolean;
}

export function createInitialKioskTermsConsentState(): KioskTermsConsentState {
  return {
    hasViewedTerms: false,
    acceptedTerms: false,
    isTermsModalOpen: false,
  };
}

export function canEnableKioskTermsCheckbox(state: KioskTermsConsentState): boolean {
  return state.hasViewedTerms === true;
}

export function canSubmitKioskWithTerms(state: KioskTermsConsentState): boolean {
  return state.hasViewedTerms === true && state.acceptedTerms === true;
}

export function toggleKioskTermsAccepted(
  state: KioskTermsConsentState,
  nextChecked: boolean
): KioskTermsConsentState {
  if (!state.hasViewedTerms) {
    return {
      ...state,
      acceptedTerms: false,
    };
  }
  return {
    ...state,
    acceptedTerms: Boolean(nextChecked),
  };
}

export function markKioskTermsViewed(state: KioskTermsConsentState): KioskTermsConsentState {
  return {
    ...state,
    hasViewedTerms: true,
    isTermsModalOpen: false,
    // Mantém acceptedTerms inalterado (nunca aceita automaticamente ao fechar/ler)
    acceptedTerms: state.acceptedTerms,
  };
}

export interface KioskAdesaoTermsModalProps {
  isOpen: boolean;
  hasViewed?: boolean;
  onClose: () => void;
  onConfirmRead: () => void;
}

export const KioskAdesaoTermsModal: React.FC<KioskAdesaoTermsModalProps> = ({
  isOpen,
  hasViewed = false,
  onClose,
  onConfirmRead,
}) => {
  const scrollAreaRef = useRef<HTMLDivElement | null>(null);
  const [isScrollable, setIsScrollable] = useState<boolean>(false);
  const [hasReachedBottom, setHasReachedBottom] = useState<boolean>(false);

  const evaluateScrollPosition = useCallback(() => {
    const el = scrollAreaRef.current;
    if (!el) return;

    const scrollable = el.scrollHeight > el.clientHeight + 16;
    setIsScrollable(scrollable);

    if (!scrollable) {
      setHasReachedBottom(true);
      return;
    }

    const reachedEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 28;
    if (reachedEnd) {
      setHasReachedBottom(true);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;

    setHasReachedBottom(Boolean(hasViewed));
    const frameId =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(() => evaluateScrollPosition())
        : undefined;

    if (!frameId) {
      evaluateScrollPosition();
    }

    const handleResize = () => evaluateScrollPosition();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', handleResize);
      window.addEventListener('keydown', handleKeyDown);
    }

    return () => {
      if (frameId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(frameId);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', handleResize);
        window.removeEventListener('keydown', handleKeyDown);
      }
    };
  }, [isOpen, hasViewed, evaluateScrollPosition, onClose]);

  if (!isOpen) return null;

  const canConfirmRead = !isScrollable || hasReachedBottom;

  const modalMarkup = (
    <div
      data-testid="kiosk-adesao-terms-backdrop"
      onClick={onClose}
      className="fixed inset-0 z-[100] bg-slate-950/75 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4 overscroll-contain"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="kiosk-terms-modal-title"
        data-testid="kiosk-adesao-terms-modal"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[92dvh] sm:max-h-[85dvh] rounded-t-3xl sm:rounded-3xl bg-white text-slate-900 shadow-2xl border border-slate-200 flex flex-col overflow-hidden"
      >
        {/* Cabeçalho fixo */}
        <div className="shrink-0 px-4 sm:px-6 py-3.5 border-b border-slate-200 bg-slate-50 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0 mt-0.5">
              <FileText className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <span
                data-testid="kiosk-terms-pending-badge"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 border border-amber-300 text-[10px] font-black uppercase tracking-wide text-amber-900"
              >
                <ShieldAlert className="w-3 h-3 shrink-0" />
                <span>{KIOSK_ADESAO_TERMS_STATUS}</span>
              </span>
              <h2
                id="kiosk-terms-modal-title"
                className="text-sm sm:text-base font-black text-slate-950 leading-snug mt-1"
              >
                Termos de Adesão do Quiosque (Documento Provisório)
              </h2>
            </div>
          </div>

          <button
            type="button"
            data-testid="kiosk-terms-close-btn"
            onClick={onClose}
            aria-label="Fechar Termos de Adesão"
            className="min-w-[40px] min-h-[40px] rounded-full bg-slate-200/80 hover:bg-slate-300 text-slate-700 flex items-center justify-center shrink-0 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Alerta explícito de documento não oficial */}
        <div
          data-testid="kiosk-terms-provisional-warning"
          className="shrink-0 mx-4 sm:mx-6 mt-3 p-3 rounded-2xl bg-amber-50 border border-amber-300 text-amber-950 text-xs flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <div className="leading-snug">
            <p className="font-black text-[11px] uppercase tracking-wide text-amber-900">
              {KIOSK_ADESAO_TERMS_BANNER}
            </p>
            <p className="text-[11px] text-amber-900 mt-0.5">
              Este texto é provisório apenas para validação da tela de leitura e ciência no cadastro.
              Não constitui termo jurídico oficial aprovado.
            </p>
          </div>
        </div>

        {/* Corpo com rolagem própria para Desktop e iPhone */}
        <div
          ref={scrollAreaRef}
          data-testid="kiosk-terms-scroll-area"
          onScroll={evaluateScrollPosition}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 sm:px-6 py-4 space-y-3 text-slate-700 select-text"
        >
          {KIOSK_ADESAO_PROVISIONAL_SECTIONS.map((section) => (
            <section
              key={section.id}
              className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-1.5"
            >
              <h3 className="text-xs sm:text-sm font-bold text-slate-950 leading-snug">
                {section.title}
              </h3>
              <p className="text-xs sm:text-[13px] text-slate-700 leading-relaxed">
                {section.body}
              </p>
            </section>
          ))}
        </div>

        {/* Rodapé fixo com confirmação explícita de leitura (sem aceitar automaticamente) */}
        <div className="shrink-0 px-4 sm:px-6 pt-3 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:pb-4 border-t border-slate-200 bg-slate-50 space-y-2.5">
          <div className="flex items-center gap-2 text-[11px]">
            {canConfirmRead ? (
              <>
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span className="font-semibold text-emerald-800">
                  Visualização concluída. Clique abaixo para liberar o campo de aceite na tela anterior.
                </span>
              </>
            ) : (
              <>
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                <span className="font-semibold text-amber-800">
                  Role até o final do documento provisório para habilitar a conclusão da leitura.
                </span>
              </>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] py-2.5 px-4 rounded-xl bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-xs font-bold cursor-pointer transition-colors"
            >
              Fechar sem concluir
            </button>
            <button
              type="button"
              data-testid="kiosk-terms-confirm-read-btn"
              disabled={!canConfirmRead}
              onClick={onConfirmRead}
              className={`min-h-[44px] py-2.5 px-4 rounded-xl text-xs font-black flex items-center justify-center gap-1.5 transition-all ${
                canConfirmRead
                  ? 'bg-slate-900 hover:bg-slate-800 text-white cursor-pointer active:scale-[0.98]'
                  : 'bg-slate-200 text-slate-500 cursor-not-allowed'
              }`}
            >
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>Concluir leitura e habilitar aceite</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(modalMarkup, document.body);
  }

  return modalMarkup;
};
