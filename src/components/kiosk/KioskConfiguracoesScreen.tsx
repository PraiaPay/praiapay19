import React, { useState } from 'react';
import {
  ArrowLeft,
  Settings,
  UtensilsCrossed,
  Umbrella,
  Building2,
  Users,
  ChevronRight,
  CheckCircle2,
  UserCheck,
  UserX,
  Store,
  QrCode,
  Lock,
  Wallet,
} from 'lucide-react';
import { KioskProfile, MenuItem } from '../../data/kiosksData';
import { KioskMenuManagementScreen } from '../KioskMenuManagementScreen';
import { KioskUmbrellasConfigScreen } from '../KioskUmbrellasConfigScreen';
import { KioskRegistrationScreen } from '../KioskRegistrationScreen';
import { KioskStaffManagementScreen } from './KioskStaffManagementScreen';
import { KioskQrCodesManagementScreen } from './KioskQrCodesManagementScreen';
import { KioskFinanceiroScreen } from './KioskFinanceiroScreen';

import type { UpdateKioskProfilePayload } from '../../services/operationsApiClient';

interface KioskConfiguracoesScreenProps {
  kiosks: KioskProfile[];
  activeKiosk: KioskProfile;
  onBack: () => void;
  onSelectKiosk: (kioskId: string) => void;
  onUpdateKiosk: (updated: KioskProfile) => void;
  onSaveKioskProfile?: (
    kioskId: string,
    payload: UpdateKioskProfilePayload
  ) => Promise<{ success: boolean; kiosk?: KioskProfile; errorMessage?: string }>;
  onRegisterNewKiosk?: (newKiosk: KioskProfile) => void;
  onUpdateMenu: (updatedMenu: MenuItem[]) => void;
  onUpdateTotalUmbrellas?: (total: number) => Promise<{ success: boolean; errorMessage?: string } | void> | void;
  onToggleMenuStock: (menuItemId: string) => void;
  onToggleAttendantAvailability?: (attendantId: string) => void;
  onSelectUmbrella?: (umbrellaNumber: number) => void;
  onOpenAccessModal?: () => void;
  currentRole?: string | null;
}

type ConfigSubScreen = 'menu' | 'financeiro' | 'cardapio' | 'guardasois' | 'qr_codes' | 'cadastro' | 'atendentes';

export const KioskConfiguracoesScreen: React.FC<KioskConfiguracoesScreenProps> = ({
  kiosks,
  activeKiosk,
  onBack,
  onSelectKiosk,
  onUpdateKiosk,
  onSaveKioskProfile,
  onRegisterNewKiosk,
  onUpdateMenu,
  onUpdateTotalUmbrellas,
  onToggleMenuStock,
  onToggleAttendantAvailability,
  onSelectUmbrella,
  onOpenAccessModal,
  currentRole,
}) => {
  const [subScreen, setSubScreen] = useState<ConfigSubScreen>('menu');

  if (currentRole !== undefined && currentRole !== 'proprietario') {
    return (
      <div
        data-testid="settings-owner-only-guard"
        role="alert"
        className="w-full h-full flex flex-col items-center justify-center p-6 bg-slate-50 text-slate-950 text-center space-y-4 select-none"
      >
        <div className="w-12 h-12 rounded-2xl bg-rose-100 border-2 border-rose-400 text-rose-800 flex items-center justify-center">
          <Lock className="w-6 h-6" />
        </div>
        <div className="space-y-1 max-w-xs">
          <h2 className="text-base font-black text-slate-950">
            Acesso exclusivo ao proprietário do quiosque
          </h2>
          <p className="text-xs font-semibold text-slate-700">
            Entre com a conta oficial do proprietário para acessar as configurações.
          </p>
        </div>
        <div className="flex flex-col gap-2 w-full max-w-xs">
          {onOpenAccessModal && (
            <button
              type="button"
              onClick={onOpenAccessModal}
              className="min-h-[44px] w-full px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 border-2 border-amber-600 text-slate-950 text-xs font-black cursor-pointer"
            >
              Entrar como Proprietário
            </button>
          )}
          <button
            type="button"
            onClick={onBack}
            className="min-h-[44px] w-full px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer"
          >
            Voltar ao Painel
          </button>
        </div>
      </div>
    );
  }

  // Sub-screens render directly with a back button to the config menu!
  if (subScreen === 'financeiro') {
    return (
      <div className="w-full h-full flex flex-col justify-between overflow-hidden bg-slate-50">
        <div className="p-3 bg-white border-b border-slate-200 flex items-center justify-between shrink-0">
          <button
            type="button"
            onClick={() => setSubScreen('menu')}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 active:scale-95 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Configurações</span>
          </button>
          <span className="text-xs font-black text-slate-900">Financeiro</span>
          <div className="w-12" />
        </div>
        <div className="flex-1 overflow-y-auto no-scrollbar p-3">
          <KioskFinanceiroScreen
            activeKiosk={activeKiosk}
            onOpenAccessModal={onOpenAccessModal}
          />
        </div>
      </div>
    );
  }

  if (subScreen === 'cardapio') {
    return (
      <div className="w-full h-full flex flex-col justify-between overflow-hidden bg-slate-50">
        <div className="p-3 bg-white border-b border-slate-200 flex items-center justify-between shrink-0">
          <button
            type="button"
            onClick={() => setSubScreen('menu')}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 active:scale-95 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Configurações</span>
          </button>
          <span className="text-xs font-black text-slate-900">Cardápio & Produtos</span>
          <div className="w-12" />
        </div>
        <div className="flex-1 overflow-y-auto no-scrollbar p-3">
          <KioskMenuManagementScreen
            activeKiosk={activeKiosk}
            onUpdateMenu={onUpdateMenu}
            onToggleStock={onToggleMenuStock}
          />
        </div>
      </div>
    );
  }

  if (subScreen === 'guardasois') {
    return (
      <div className="w-full h-full flex flex-col justify-between overflow-hidden bg-slate-50">
        <div className="p-3 bg-white border-b border-slate-200 flex items-center justify-between shrink-0">
          <button
            type="button"
            onClick={() => setSubScreen('menu')}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 active:scale-95 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Configurações</span>
          </button>
          <span className="text-xs font-black text-slate-900">Configuração de Guarda-Sóis</span>
          <div className="w-12" />
        </div>
        <div className="flex-1 overflow-y-auto no-scrollbar p-3">
          <KioskUmbrellasConfigScreen
            activeKiosk={activeKiosk}
            onUpdateTotalUmbrellas={
              onUpdateTotalUmbrellas ??
              (async () => ({
                success: false,
                errorMessage: 'Serviço de atualização de guarda-sóis indisponível.',
              }))
            }
            onSelectUmbrella={onSelectUmbrella}
            onOpenQrManagement={() => setSubScreen('qr_codes')}
            onOpenAccessModal={onOpenAccessModal}
          />
        </div>
      </div>
    );
  }

  if (subScreen === 'qr_codes') {
    return (
      <div className="w-full h-full flex flex-col justify-between overflow-hidden bg-slate-50">
        <div className="p-3 bg-white border-b border-slate-200 flex items-center justify-between shrink-0">
          <button
            type="button"
            onClick={() => setSubScreen('menu')}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 active:scale-95 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Configurações</span>
          </button>
          <span className="text-xs font-black text-slate-900">QR Codes dos Guarda-Sóis</span>
          <div className="w-12" />
        </div>
        <div className="flex-1 overflow-y-auto no-scrollbar p-3">
          <KioskQrCodesManagementScreen
            activeKiosk={activeKiosk}
            onUpdateKiosk={onUpdateKiosk}
            onOpenAccessModal={onOpenAccessModal}
          />
        </div>
      </div>
    );
  }

  if (subScreen === 'cadastro') {
    return (
      <div className="w-full h-full flex flex-col justify-between overflow-hidden bg-slate-50">
        <div className="p-3 bg-white border-b border-slate-200 flex items-center justify-between shrink-0">
          <button
            type="button"
            onClick={() => setSubScreen('menu')}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 active:scale-95 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Configurações</span>
          </button>
          <span className="text-xs font-black text-slate-900">Cadastro do Quiosque</span>
          <div className="w-12" />
        </div>
        <div className="flex-1 overflow-y-auto no-scrollbar p-3">
          <KioskRegistrationScreen
            activeKiosk={activeKiosk}
            onUpdateKiosk={onUpdateKiosk}
            onSaveKioskProfile={onSaveKioskProfile}
            onUpdateTotalUmbrellas={onUpdateTotalUmbrellas}
            onRegisterNewKiosk={onRegisterNewKiosk}
            onOpenAccessModal={onOpenAccessModal}
          />
        </div>
      </div>
    );
  }

  if (subScreen === 'atendentes') {
    return (
      <div className="w-full h-full flex flex-col justify-between overflow-hidden bg-slate-100">
        <div className="p-3 bg-white border-b-2 border-slate-300 flex items-center justify-between shrink-0">
          <button
            type="button"
            onClick={() => setSubScreen('menu')}
            className="min-h-[44px] flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 text-sm font-bold text-slate-900 active:scale-95 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Configurações</span>
          </button>
          <span className="text-sm font-black text-slate-950">Equipe & Aparelhos</span>
          <div className="w-12" />
        </div>
        <div className="flex-1 overflow-y-auto">
          <KioskStaffManagementScreen
            activeKiosk={activeKiosk}
            onRefresh={() => {}}
          />
        </div>
      </div>
    );
  }

  // Config Menu Principal
  return (
    <div className="w-full h-full flex flex-col justify-between p-3 sm:p-4 bg-slate-50 text-slate-900 overflow-hidden select-none">
      {/* 1. CABEÇALHO */}
      <div className="shrink-0 space-y-1.5">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white hover:bg-slate-200 border border-slate-200 text-xs font-bold text-slate-700 active:scale-95 transition-all cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Painel</span>
          </button>

          <span className="text-xs font-black text-slate-900">
            Configurações & Gestão
          </span>

          <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-slate-200 text-slate-700 font-bold">
            Quiosque
          </span>
        </div>

        {/* Quiosque Ativo Selector */}
        <div className="p-2 bg-white rounded-xl border border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-1.5 min-w-0">
            <Store className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            <span className="text-[11px] font-semibold text-slate-500 truncate">
              Quiosque:
            </span>
          </div>
          <select
            value={activeKiosk.id}
            onChange={(e) => onSelectKiosk(e.target.value)}
            className="text-xs font-bold text-slate-900 bg-transparent border-none focus:outline-none cursor-pointer max-w-[180px] truncate"
            aria-label="Selecionar quiosque"
          >
            {kiosks.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name} ({k.beach})
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* 2. ÁREA CENTRAL: LISTA DE MÓDULOS */}
      <div className="flex-1 my-2 overflow-y-auto no-scrollbar flex flex-col gap-2 min-h-0">
        {/* Item 0: Financeiro (Módulo Completo) */}
        <button
          type="button"
          data-testid="config-financeiro-btn"
          onClick={() => setSubScreen('financeiro')}
          className="p-3 bg-white hover:bg-emerald-50/70 rounded-2xl border border-emerald-200 flex items-center justify-between shadow-2xs active:scale-[0.98] transition-all cursor-pointer text-left shrink-0"
        >
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-800 flex items-center justify-center font-bold">
              <Wallet className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-xs font-bold text-slate-900">Financeiro</h3>
              <p className="text-[10px] text-slate-500">
                Recebimentos, taxas por modalidade, relatórios, histórico e exportação
              </p>
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-slate-400" />
        </button>

        {/* Item 1: Cardápio */}
        <button
          type="button"
          onClick={() => setSubScreen('cardapio')}
          className="p-3 bg-white hover:bg-slate-100 rounded-2xl border border-slate-200 flex items-center justify-between shadow-2xs active:scale-[0.98] transition-all cursor-pointer text-left shrink-0"
        >
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center font-bold">
              <UtensilsCrossed className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-xs font-bold text-slate-900">Cardápio & Produtos</h3>
              <p className="text-[10px] text-slate-500">
                {activeKiosk.menu.length} itens cadastrados · Gestão de estoque
              </p>
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-slate-400" />
        </button>

        {/* Item 2: Guarda-Sóis */}
        <button
          type="button"
          onClick={() => setSubScreen('guardasois')}
          className="p-3 bg-white hover:bg-slate-100 rounded-2xl border border-slate-200 flex items-center justify-between shadow-2xs active:scale-[0.98] transition-all cursor-pointer text-left shrink-0"
        >
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-sky-100 text-sky-700 flex items-center justify-center font-bold">
              <Umbrella className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-xs font-bold text-slate-900">Guarda-Sóis & Mesas</h3>
              <p className="text-[10px] text-slate-500">
                {activeKiosk.totalUmbrellas} unidades configuradas na areia
              </p>
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-slate-400" />
        </button>

        {/* Item 2B: QR Codes dos Guarda-Sóis (Seção Própria) */}
        <button
          type="button"
          data-testid="config-qr-codes-btn"
          onClick={() => setSubScreen('qr_codes')}
          className="p-3 bg-white hover:bg-slate-100 rounded-2xl border border-slate-200 flex items-center justify-between shadow-2xs active:scale-[0.98] transition-all cursor-pointer text-left shrink-0"
        >
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-slate-950 text-sky-400 flex items-center justify-center font-bold">
              <QrCode className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-xs font-bold text-slate-900">QR Codes dos Guarda-Sóis</h3>
              <p className="text-[10px] text-slate-500">
                Gerar, baixar PNG/ZIP, imprimir e rotacionar
              </p>
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-slate-400" />
        </button>

        {/* Item 3: Cadastro & Contrato */}
        <button
          type="button"
          onClick={() => setSubScreen('cadastro')}
          className="p-3 bg-white hover:bg-slate-100 rounded-2xl border border-slate-200 flex items-center justify-between shadow-2xs active:scale-[0.98] transition-all cursor-pointer text-left"
        >
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-100 text-indigo-700 flex items-center justify-center font-bold">
              <Building2 className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <h3 className="text-xs font-bold text-slate-900">Editar Quiosque Atual</h3>
                <span className="text-[9px] px-1.5 py-0.2 bg-emerald-100 text-emerald-800 font-bold rounded-full">
                  Ativo
                </span>
              </div>
              <p className="text-[10px] text-slate-500">
                CNPJ, endereço, dados bancários e contrato de 2%
              </p>
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-slate-400" />
        </button>

        {/* Item 4: Atendentes da Areia */}
        <button
          type="button"
          onClick={() => setSubScreen('atendentes')}
          className="p-3 bg-white hover:bg-slate-100 rounded-2xl border border-slate-200 flex items-center justify-between shadow-2xs active:scale-[0.98] transition-all cursor-pointer text-left"
        >
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-800 flex items-center justify-center font-bold">
              <Users className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-xs font-bold text-slate-900">Atendentes da Areia</h3>
              <p className="text-[10px] text-slate-500">
                {(activeKiosk.attendants || []).length} garçons cadastrados
              </p>
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-slate-400" />
        </button>
      </div>

      {/* 3. RODAPÉ COM BOTÃO FIXO (SEM ROLAGEM) */}
      <div className="shrink-0 pt-2 border-t border-slate-200">
        <button
          type="button"
          onClick={onBack}
          className="w-full min-h-[42px] py-2 px-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1 cursor-pointer transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Voltar ao Painel</span>
        </button>
      </div>
    </div>
  );
};
