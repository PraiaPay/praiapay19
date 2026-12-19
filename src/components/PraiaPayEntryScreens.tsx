import React from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  LogIn,
  Store,
  Umbrella,
  UserPlus,
} from 'lucide-react';

interface PraiaPayBrandMarkProps {
  size?: 'lg' | 'md';
}

const PraiaPayBrandMark: React.FC<PraiaPayBrandMarkProps> = ({ size = 'lg' }) => {
  const iconDim = size === 'lg' ? 'w-16 h-16 sm:w-20 sm:h-20' : 'w-12 h-12 sm:w-14 sm:h-14';
  const wordmarkSize = size === 'lg' ? 'text-4xl sm:text-5xl' : 'text-2xl sm:text-3xl';

  return (
    <div className="flex flex-col items-center text-center gap-3">
      <div
        className={`${iconDim} rounded-[22%] bg-[#0284C7] shadow-md flex items-center justify-center shrink-0 overflow-hidden`}
        aria-hidden="true"
      >
        <svg viewBox="0 0 512 512" className="w-full h-full">
          <defs>
            <linearGradient id="ppEntryOcean" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#0284C7" />
              <stop offset="100%" stopColor="#0369A1" />
            </linearGradient>
            <linearGradient id="ppEntrySun" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#F59E0B" />
              <stop offset="100%" stopColor="#D97706" />
            </linearGradient>
          </defs>
          <rect width="512" height="512" fill="url(#ppEntryOcean)" />
          <path
            d="M256 120 C180 120 140 180 130 220 C170 205 210 215 256 195 C302 215 342 205 382 220 C372 180 332 120 256 120 Z"
            fill="#FFFFFF"
          />
          <path
            d="M256 120 C225 120 205 160 195 210 C215 205 235 200 256 195 C277 200 297 205 317 210 C307 160 287 120 256 120 Z"
            fill="url(#ppEntrySun)"
          />
          <path
            d="M251 195 L251 360 L240 360 C235 360 235 375 240 375 L272 375 C277 375 277 360 272 360 L261 360 L261 195 Z"
            fill="#FFFFFF"
          />
          <path
            d="M120 390 C160 375 200 405 240 390 C280 375 320 405 360 390 C400 375 420 385 430 390"
            stroke="#FFFFFF"
            strokeWidth="14"
            strokeLinecap="round"
            fill="none"
          />
        </svg>
      </div>
      <span
        className={`${wordmarkSize} font-display font-bold tracking-tight text-slate-950 leading-none`}
      >
        PraiaPay
      </span>
    </div>
  );
};

export interface PraiaPayWelcomeScreenProps {
  onSelectClient: () => void;
  onSelectKiosk: () => void;
}

/**
 * Tela inicial pública do PraiaPay (/).
 * Design de alto contraste, tipografia grande e alvos de toque amplos para uso sob sol forte.
 * Contém exclusivamente as duas opções principais: "Sou Cliente" e "Sou do Quiosque".
 */
export const PraiaPayWelcomeScreen: React.FC<PraiaPayWelcomeScreenProps> = ({
  onSelectClient,
  onSelectKiosk,
}) => {
  return (
    <main
      data-testid="praiapay-welcome-screen"
      className="min-h-[100dvh] w-full bg-[#F8FAFC] text-slate-950 flex flex-col justify-between px-5 py-8 sm:px-8 sm:py-12 overflow-x-hidden"
    >
      <div className="flex-1 w-full max-w-3xl mx-auto flex flex-col justify-center gap-10 sm:gap-12">
        <header className="flex flex-col items-center text-center gap-4">
          <PraiaPayBrandMark size="lg" />
          <div className="space-y-2 max-w-xl">
            <h1 className="text-3xl sm:text-4xl font-display font-bold text-slate-950 leading-tight">
              Bem-vindo ao PraiaPay
            </h1>
            <p className="text-lg sm:text-xl font-medium text-slate-700 leading-snug">
              Escolha como deseja entrar para continuar.
            </p>
          </div>
        </header>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 sm:gap-6 w-full">
          <button
            type="button"
            data-testid="entry-client-btn"
            onClick={onSelectClient}
            className="group w-full min-h-[148px] sm:min-h-[188px] p-6 sm:p-7 rounded-3xl bg-[#0369A1] hover:bg-[#075985] active:scale-[0.985] text-white border-2 border-[#0C4A6E] shadow-lg transition-all duration-150 flex flex-col justify-between text-left cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-sky-400"
          >
            <div className="flex items-start justify-between gap-4 w-full">
              <div className="w-14 h-14 rounded-2xl bg-white text-[#0369A1] flex items-center justify-center shrink-0">
                <Umbrella className="w-8 h-8 stroke-[2.25]" />
              </div>
              <ArrowRight className="w-7 h-7 text-white shrink-0 mt-1 transition-transform duration-150 group-hover:translate-x-1" />
            </div>
            <div className="space-y-1.5 pt-5">
              <span className="block text-2xl sm:text-3xl font-bold leading-tight text-white">
                Sou Cliente
              </span>
              <span className="block text-base sm:text-lg font-medium leading-snug text-sky-50">
                Fazer pedidos, acompanhar a comanda e pagar no guarda-sol
              </span>
            </div>
          </button>

          <button
            type="button"
            data-testid="entry-kiosk-btn"
            onClick={onSelectKiosk}
            className="group w-full min-h-[148px] sm:min-h-[188px] p-6 sm:p-7 rounded-3xl bg-[#F59E0B] hover:bg-[#D97706] active:scale-[0.985] text-slate-950 border-2 border-[#B45309] shadow-lg transition-all duration-150 flex flex-col justify-between text-left cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-300"
          >
            <div className="flex items-start justify-between gap-4 w-full">
              <div className="w-14 h-14 rounded-2xl bg-slate-950 text-[#F59E0B] flex items-center justify-center shrink-0">
                <Store className="w-8 h-8 stroke-[2.25]" />
              </div>
              <ArrowRight className="w-7 h-7 text-slate-950 shrink-0 mt-1 transition-transform duration-150 group-hover:translate-x-1" />
            </div>
            <div className="space-y-1.5 pt-5">
              <span className="block text-2xl sm:text-3xl font-bold leading-tight text-slate-950">
                Sou do Quiosque
              </span>
              <span className="block text-base sm:text-lg font-medium leading-snug text-slate-900">
                Entrar no painel da equipe ou cadastrar seu quiosque
              </span>
            </div>
          </button>
        </div>
      </div>

      <footer className="w-full max-w-3xl mx-auto pt-8 text-center">
        <p className="text-sm font-medium text-slate-600">
          PraiaPay · Pedidos e atendimento direto na areia
        </p>
      </footer>
    </main>
  );
};

export interface PraiaPayKioskEntryScreenProps {
  onBack: () => void;
  onExistingKioskLogin: () => void;
  onNewKioskRegister: () => void;
  pendingSubmission?: { protocol: string; kioskName: string } | null;
}

/**
 * Segunda tela do fluxo "Sou do Quiosque".
 * Reutiliza os fluxos existentes de login do operador e de pré-cadastro sujeito à aprovação administrativa.
 */
export const PraiaPayKioskEntryScreen: React.FC<PraiaPayKioskEntryScreenProps> = ({
  onBack,
  onExistingKioskLogin,
  onNewKioskRegister,
  pendingSubmission = null,
}) => {
  return (
    <main
      data-testid="praiapay-kiosk-entry-screen"
      className="min-h-[100dvh] w-full bg-[#F8FAFC] text-slate-950 flex flex-col justify-between px-5 py-6 sm:px-8 sm:py-10 overflow-x-hidden"
    >
      <div className="w-full max-w-3xl mx-auto">
        <button
          type="button"
          data-testid="kiosk-entry-back-btn"
          onClick={onBack}
          className="min-h-[48px] px-4 py-2.5 rounded-2xl bg-white hover:bg-slate-100 border-2 border-slate-300 text-slate-950 text-base font-bold inline-flex items-center gap-2 transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-slate-400"
        >
          <ArrowLeft className="w-5 h-5 stroke-[2.5]" />
          <span>Voltar</span>
        </button>
      </div>

      <div className="flex-1 w-full max-w-3xl mx-auto flex flex-col justify-center gap-8 sm:gap-10 py-6">
        <header className="flex flex-col items-center text-center gap-3">
          <PraiaPayBrandMark size="md" />
          <div className="space-y-2 max-w-xl">
            <h1 className="text-3xl sm:text-4xl font-display font-bold text-slate-950 leading-tight">
              Acesso do Quiosque
            </h1>
            <p className="text-lg sm:text-xl font-medium text-slate-700 leading-snug">
              Informe se o seu quiosque já está cadastrado no PraiaPay.
            </p>
          </div>
        </header>

        {pendingSubmission && (
          <div
            data-testid="kiosk-entry-pending-notice"
            role="status"
            className="w-full p-5 rounded-3xl bg-white border-2 border-emerald-700 text-slate-950 flex items-start gap-3.5 shadow-sm"
          >
            <CheckCircle2 className="w-7 h-7 text-emerald-700 shrink-0 mt-0.5" />
            <div className="space-y-1 text-left">
              <p className="text-lg font-bold text-slate-950">
                Solicitação enviada para análise
              </p>
              <p className="text-base font-medium text-slate-800 leading-snug">
                O cadastro de <strong>{pendingSubmission.kioskName}</strong> recebeu o protocolo{' '}
                <strong className="font-mono">{pendingSubmission.protocol}</strong>. O acesso
                operacional será liberado após a aprovação administrativa.
              </p>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 sm:gap-6 w-full">
          <button
            type="button"
            data-testid="kiosk-entry-login-btn"
            onClick={onExistingKioskLogin}
            className="group w-full min-h-[156px] sm:min-h-[192px] p-6 sm:p-7 rounded-3xl bg-slate-950 hover:bg-slate-800 active:scale-[0.985] text-white border-2 border-slate-950 shadow-lg transition-all duration-150 flex flex-col justify-between text-left cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-sky-400"
          >
            <div className="flex items-start justify-between gap-4 w-full">
              <div className="w-14 h-14 rounded-2xl bg-white text-slate-950 flex items-center justify-center shrink-0">
                <LogIn className="w-8 h-8 stroke-[2.25]" />
              </div>
              <ArrowRight className="w-7 h-7 text-white shrink-0 mt-1 transition-transform duration-150 group-hover:translate-x-1" />
            </div>
            <div className="space-y-1.5 pt-5">
              <span className="block text-2xl sm:text-2xl font-bold leading-tight text-white">
                Já tenho cadastro — Entrar
              </span>
              <span className="block text-base font-medium leading-snug text-slate-200">
                Acesse com usuário e senha do proprietário ou PIN da equipe
              </span>
            </div>
          </button>

          <button
            type="button"
            data-testid="kiosk-entry-register-btn"
            onClick={onNewKioskRegister}
            className="group w-full min-h-[156px] sm:min-h-[192px] p-6 sm:p-7 rounded-3xl bg-[#F59E0B] hover:bg-[#D97706] active:scale-[0.985] text-slate-950 border-2 border-[#B45309] shadow-lg transition-all duration-150 flex flex-col justify-between text-left cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-300"
          >
            <div className="flex items-start justify-between gap-4 w-full">
              <div className="w-14 h-14 rounded-2xl bg-slate-950 text-[#F59E0B] flex items-center justify-center shrink-0">
                <UserPlus className="w-8 h-8 stroke-[2.25]" />
              </div>
              <ArrowRight className="w-7 h-7 text-slate-950 shrink-0 mt-1 transition-transform duration-150 group-hover:translate-x-1" />
            </div>
            <div className="space-y-1.5 pt-5">
              <span className="block text-2xl sm:text-2xl font-bold leading-tight text-slate-950">
                Primeiro acesso — Cadastrar meu quiosque
              </span>
              <span className="block text-base font-medium leading-snug text-slate-900">
                Envie sua solicitação; a liberação ocorre após aprovação administrativa
              </span>
            </div>
          </button>
        </div>
      </div>

      <footer className="w-full max-w-3xl mx-auto pt-4 text-center">
        <p className="text-sm font-medium text-slate-600">
          Novos quiosques passam por validação administrativa antes de liberar a operação.
        </p>
      </footer>
    </main>
  );
};
