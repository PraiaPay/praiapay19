import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Ban,
  ShieldAlert,
  Search,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Clock,
  RotateCcw,
  Plus,
  X,
  UserX,
  ScrollText,
  Lock,
} from 'lucide-react';
import {
  adminApiClient,
  type AdminAuditLogRecord,
  type CustomerRestrictionAction,
  type CustomerRestrictionRecord,
  type CustomerRestrictionStatus,
  type CustomerSearchResultItem,
  type PlatformAdminRole,
} from '../services/adminApiClient';
import { getBrazilDateTimeStr } from '../utils/brazilTime';

interface AdminCustomerRestrictionsPanelProps {
  adminRole: PlatformAdminRole;
  onGlobalFeedback?: (
    feedback: { type: 'success' | 'error' | 'warning'; message: string } | null
  ) => void;
}

interface ActionModalTarget {
  mode: 'existing' | 'manual';
  action: CustomerRestrictionAction;
  customerName: string;
  phone: string;
  phoneHash: string;
  phoneMasked: string;
  cpf: string;
  cpfHash: string;
  cpfMasked: string;
  currentStatus: CustomerRestrictionStatus;
}

const STATUS_META: Record<
  CustomerRestrictionStatus,
  { label: string; className: string }
> = {
  ativo: {
    label: 'Ativo',
    className: 'bg-emerald-50 text-emerald-900 border-emerald-400',
  },
  bloqueado: {
    label: 'Bloqueado',
    className: 'bg-rose-50 text-rose-900 border-rose-400',
  },
  suspenso: {
    label: 'Suspenso',
    className: 'bg-amber-50 text-amber-950 border-amber-400',
  },
};

const ACTION_META: Record<
  CustomerRestrictionAction,
  {
    title: string;
    buttonLabel: string;
    confirmLabel: string;
    buttonClass: string;
    description: string;
  }
> = {
  bloquear: {
    title: 'Bloquear cliente globalmente',
    buttonLabel: 'Bloquear',
    confirmLabel: 'Confirmar bloqueio',
    buttonClass:
      'bg-rose-700 hover:bg-rose-800 text-white border-rose-800',
    description:
      'Impede o uso do PraiaPay em todos os quiosques, dispositivos e QR Codes até decisão de desbloqueio pelo superadmin. Comandas, pedidos, pagamentos e histórico existentes serão preservados.',
  },
  suspender: {
    title: 'Suspender cliente globalmente',
    buttonLabel: 'Suspender',
    confirmLabel: 'Confirmar suspensão',
    buttonClass:
      'bg-amber-700 hover:bg-amber-800 text-white border-amber-800',
    description:
      'Suspende o acesso do cliente em todos os quiosques até decisão de reativação pelo superadmin. Comandas existentes permanecem visíveis para o atendente finalizar o atendimento.',
  },
  desbloquear: {
    title: 'Desbloquear cliente',
    buttonLabel: 'Desbloquear',
    confirmLabel: 'Confirmar desbloqueio',
    buttonClass:
      'bg-emerald-700 hover:bg-emerald-800 text-white border-emerald-800',
    description:
      'Restabelece o acesso global do cliente ao aplicativo em todos os quiosques.',
  },
  reativar: {
    title: 'Reativar cliente',
    buttonLabel: 'Reativar',
    confirmLabel: 'Confirmar reativação',
    buttonClass:
      'bg-emerald-700 hover:bg-emerald-800 text-white border-emerald-800',
    description:
      'Encerra a suspensão e restabelece o acesso global do cliente ao aplicativo em todos os quiosques.',
  },
};

const AUDIT_ACTION_LABELS: Record<string, string> = {
  customer_block: 'Bloqueio global',
  customer_suspend: 'Suspensão global',
  customer_unblock: 'Desbloqueio',
  customer_reactivate: 'Reativação',
};

function formatAuditState(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '—';
  const obj = raw as Record<string, unknown>;
  if (typeof obj.status === 'string') return obj.status;
  if (Array.isArray(obj.states)) {
    return obj.states
      .map((s) => {
        if (!s || typeof s !== 'object') return '';
        const item = s as Record<string, unknown>;
        return `${String(item.identifierMasked || item.identifierType || '')}: ${String(item.status || '')}`;
      })
      .filter(Boolean)
      .join(' | ');
  }
  return '—';
}

export const AdminCustomerRestrictionsPanel: React.FC<AdminCustomerRestrictionsPanelProps> = ({
  adminRole,
  onGlobalFeedback,
}) => {
  const isSuperadmin = adminRole === 'superadmin';

  const [searchInput, setSearchInput] = useState('');
  const [hasSearched, setHasSearched] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<CustomerSearchResultItem[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [restrictions, setRestrictions] = useState<CustomerRestrictionRecord[]>([]);
  const [statusFilter, setStatusFilter] = useState<CustomerRestrictionStatus | 'todos'>('todos');
  const [listFilterQuery, setListFilterQuery] = useState('');
  const [isLoadingList, setIsLoadingList] = useState(false);

  const [auditLogs, setAuditLogs] = useState<AdminAuditLogRecord[]>([]);
  const [isLoadingAudit, setIsLoadingAudit] = useState(false);

  const [localFeedback, setLocalFeedback] = useState<{
    type: 'success' | 'error' | 'warning';
    message: string;
  } | null>(null);

  const [modalTarget, setModalTarget] = useState<ActionModalTarget | null>(null);
  const [justification, setJustification] = useState('');
  const [modalError, setModalError] = useState<string | null>(null);
  const [isSubmittingAction, setIsSubmittingAction] = useState(false);

  const emitFeedback = useCallback(
    (feedback: { type: 'success' | 'error' | 'warning'; message: string } | null) => {
      setLocalFeedback(feedback);
      if (onGlobalFeedback) onGlobalFeedback(feedback);
    },
    [onGlobalFeedback]
  );

  const loadRestrictionsAndAudit = useCallback(
    async (overrideStatus?: CustomerRestrictionStatus | 'todos') => {
      if (!isSuperadmin) return;
      const targetStatus = overrideStatus ?? statusFilter;
      setIsLoadingList(true);
      setIsLoadingAudit(true);

      const [listRes, auditRes] = await Promise.all([
        adminApiClient.getCustomerRestrictions({
          status: targetStatus,
          limit: 100,
        }),
        adminApiClient.getCustomerRestrictionAuditLogs(100),
      ]);

      setIsLoadingList(false);
      setIsLoadingAudit(false);

      if (listRes.success && listRes.data) {
        setRestrictions(listRes.data.restrictions || []);
      } else if (!listRes.sessionExpired) {
        emitFeedback({
          type: 'error',
          message: listRes.errorMessage || 'Não foi possível carregar as restrições de clientes.',
        });
      }

      if (auditRes.success && auditRes.data) {
        setAuditLogs(auditRes.data.logs || []);
      }
    },
    [isSuperadmin, statusFilter, emitFeedback]
  );

  useEffect(() => {
    if (isSuperadmin) {
      void loadRestrictionsAndAudit();
    }
  }, [isSuperadmin, loadRestrictionsAndAudit]);

  const handleSearch = async (event?: React.FormEvent) => {
    if (event) event.preventDefault();
    const cleaned = searchInput.trim();
    const digits = cleaned.replace(/\D/g, '');
    if (digits.length < 10) {
      setSearchError(
        'Informe um CPF (11 dígitos) ou telefone (10 ou 11 dígitos), com ou sem formatação.'
      );
      setHasSearched(false);
      setSearchResults([]);
      return;
    }

    setSearchError(null);
    setIsSearching(true);
    const res = await adminApiClient.searchCustomers(cleaned);
    setIsSearching(false);
    setHasSearched(true);

    if (res.success && res.data) {
      setSearchResults(res.data.customers || []);
    } else {
      setSearchResults([]);
      setSearchError(res.errorMessage || 'Erro ao pesquisar cliente.');
    }
  };

  const openModalForSearchResult = (
    customer: CustomerSearchResultItem,
    action: CustomerRestrictionAction
  ) => {
    setModalError(null);
    setJustification('');
    setModalTarget({
      mode: 'existing',
      action,
      customerName: customer.customerName || '',
      phone: '',
      phoneHash: customer.phoneHash || '',
      phoneMasked: customer.phoneMasked || '',
      cpf: '',
      cpfHash: customer.cpfHash || '',
      cpfMasked: customer.cpfMasked || '',
      currentStatus: customer.restrictionStatus,
    });
  };

  const openModalForRestriction = (
    record: CustomerRestrictionRecord,
    action: CustomerRestrictionAction
  ) => {
    setModalError(null);
    setJustification('');
    setModalTarget({
      mode: 'existing',
      action,
      customerName: record.customerName || '',
      phone: '',
      phoneHash:
        record.phoneHash || (record.identifierType === 'phone' ? record.identifierHash : ''),
      phoneMasked:
        record.phoneMasked || (record.identifierType === 'phone' ? record.identifierMasked : ''),
      cpf: '',
      cpfHash:
        record.cpfHash || (record.identifierType === 'cpf' ? record.identifierHash : ''),
      cpfMasked:
        record.cpfMasked || (record.identifierType === 'cpf' ? record.identifierMasked : ''),
      currentStatus: record.status,
    });
  };

  const openManualModal = () => {
    setModalError(null);
    setJustification('');
    setModalTarget({
      mode: 'manual',
      action: 'bloquear',
      customerName: '',
      phone: '',
      phoneHash: '',
      phoneMasked: '',
      cpf: '',
      cpfHash: '',
      cpfMasked: '',
      currentStatus: 'ativo',
    });
  };

  const closeModal = () => {
    if (isSubmittingAction) return;
    setModalTarget(null);
    setJustification('');
    setModalError(null);
  };

  const handleConfirmAction = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!modalTarget) return;

    const cleanJustification = justification.trim();
    if (cleanJustification.length < 5) {
      setModalError('A justificativa é obrigatória e deve ter pelo menos 5 caracteres.');
      return;
    }

    if (modalTarget.mode === 'manual') {
      const hasPhone = modalTarget.phone.replace(/\D/g, '').length >= 10;
      const hasCpf = modalTarget.cpf.replace(/\D/g, '').length === 11;
      if (!hasPhone && !hasCpf) {
        setModalError('Informe um CPF válido (11 dígitos) e/ou telefone válido (10 ou 11 dígitos).');
        return;
      }
    }

    setModalError(null);
    setIsSubmittingAction(true);

    const res = await adminApiClient.applyCustomerRestrictionAction({
      action: modalTarget.action,
      phone: modalTarget.mode === 'manual' ? modalTarget.phone || null : null,
      phoneHash: modalTarget.phoneHash || null,
      phoneMasked: modalTarget.phoneMasked || null,
      cpf: modalTarget.mode === 'manual' ? modalTarget.cpf || null : null,
      cpfHash: modalTarget.cpfHash || null,
      cpfMasked: modalTarget.cpfMasked || null,
      customerName: modalTarget.customerName || null,
      justification: cleanJustification,
    });

    setIsSubmittingAction(false);

    if (!res.success) {
      setModalError(res.errorMessage || 'Falha ao aplicar restrição ao cliente.');
      return;
    }

    emitFeedback({
      type: 'success',
      message: res.message || 'Restrição global atualizada com sucesso.',
    });

    setModalTarget(null);
    setJustification('');
    setModalError(null);

    await loadRestrictionsAndAudit();
    if (hasSearched && searchInput.trim().replace(/\D/g, '').length >= 10) {
      const refreshedSearch = await adminApiClient.searchCustomers(searchInput.trim());
      if (refreshedSearch.success && refreshedSearch.data) {
        setSearchResults(refreshedSearch.data.customers || []);
      }
    }
  };

  const filteredRestrictions = useMemo(() => {
    const q = listFilterQuery.trim().toLowerCase();
    const digits = q.replace(/\D/g, '');
    if (!q) return restrictions;

    return restrictions.filter((item) => {
      const nameMatch = (item.customerName || '').toLowerCase().includes(q);
      const maskedMatch =
        item.identifierMasked.toLowerCase().includes(q) ||
        (item.phoneMasked || '').toLowerCase().includes(q) ||
        (item.cpfMasked || '').toLowerCase().includes(q);
      const reasonMatch = (item.reason || '').toLowerCase().includes(q);
      const digitsMatch =
        digits.length >= 2 &&
        (item.identifierMasked.replace(/\D/g, '').includes(digits) ||
          (item.phoneMasked || '').replace(/\D/g, '').includes(digits) ||
          (item.cpfMasked || '').replace(/\D/g, '').includes(digits));
      return nameMatch || maskedMatch || reasonMatch || digitsMatch;
    });
  }, [restrictions, listFilterQuery]);

  if (!isSuperadmin) {
    return (
      <div
        data-testid="customers-permission-denied"
        role="alert"
        className="p-6 rounded-xl bg-amber-50 border-2 border-amber-400 flex items-start gap-3 text-sm text-amber-950"
      >
        <ShieldAlert className="w-5 h-5 text-amber-800 shrink-0 mt-0.5" />
        <div>
          <p className="font-bold text-slate-950">
            Acesso exclusivo do superadmin
          </p>
          <p className="mt-1">
            A consulta, o bloqueio, a suspensão, o desbloqueio e a reativação global de clientes
            são permitidos somente para contas com perfil superadmin.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6" data-testid="admin-customers-section">
      {/* Cabeçalho */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-black text-slate-950 flex items-center gap-2">
            <UserX className="w-5 h-5 text-rose-700 shrink-0" />
            <span>Bloqueio e Suspensão Global de Clientes</span>
          </h1>
          <p className="text-sm text-slate-700 mt-1 max-w-3xl">
            Pesquise clientes por CPF ou telefone e aplique restrições válidas em todos os
            quiosques, dispositivos e QR Codes. Dados sensíveis são exibidos mascarados conforme a
            LGPD e comandas existentes nunca são apagadas automaticamente.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="customers-refresh-btn"
            onClick={() => void loadRestrictionsAndAudit()}
            disabled={isLoadingList || isLoadingAudit}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-300 text-xs font-bold text-slate-950 flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-4 h-4 ${isLoadingList ? 'animate-spin' : ''}`} />
            <span>Atualizar</span>
          </button>

          <button
            type="button"
            data-testid="customers-manual-restriction-btn"
            onClick={openManualModal}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-rose-700 hover:bg-rose-800 border-2 border-rose-800 text-xs font-black text-white flex items-center gap-2 transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Nova Restrição por CPF / Telefone</span>
          </button>
        </div>
      </div>

      {/* Feedback local inline */}
      {localFeedback && (
        <div
          role="alert"
          data-testid="customers-feedback"
          className={`p-4 rounded-xl border-2 flex items-start justify-between gap-3 text-sm font-bold ${
            localFeedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-500 text-emerald-950'
              : localFeedback.type === 'warning'
              ? 'bg-amber-50 border-amber-500 text-amber-950'
              : 'bg-rose-50 border-rose-500 text-rose-950'
          }`}
        >
          <span className="flex items-start gap-2">
            {localFeedback.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-5 h-5 text-rose-700 shrink-0 mt-0.5" />
            )}
            <span>{localFeedback.message}</span>
          </span>
          <button
            type="button"
            aria-label="Fechar aviso"
            onClick={() => setLocalFeedback(null)}
            className="p-1 rounded-lg hover:bg-black/5 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 1. Pesquisa de clientes por CPF ou telefone */}
      <section className="bg-white rounded-2xl border-2 border-slate-300 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-black text-slate-950">Pesquisar Cliente</h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Aceita CPF ou telefone com ou sem pontuação, espaços ou código +55.
            </p>
          </div>
          <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
            <Lock className="w-3.5 h-3.5 text-sky-700" />
            Consulta restrita ao superadmin
          </span>
        </div>

        <form onSubmit={handleSearch} className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              data-testid="customer-search-input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Digite CPF ou telefone (ex: 123.456.789-00 ou (21) 99999-9999)"
              className="w-full min-h-[44px] pl-10 pr-4 py-2.5 rounded-xl bg-slate-50 border-2 border-slate-300 focus:border-sky-700 focus:outline-none text-sm font-semibold text-slate-950"
            />
          </div>
          <button
            type="submit"
            data-testid="customer-search-submit"
            disabled={isSearching}
            className="min-h-[44px] px-5 py-2.5 rounded-xl bg-sky-700 hover:bg-sky-800 border-2 border-sky-800 text-sm font-black text-white flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
          >
            <Search className="w-4 h-4" />
            <span>{isSearching ? 'Pesquisando...' : 'Buscar'}</span>
          </button>
        </form>

        {searchError && (
          <div
            role="alert"
            className="p-3 rounded-xl bg-rose-50 border border-rose-400 text-xs font-bold text-rose-900"
          >
            {searchError}
          </div>
        )}

        {hasSearched && !isSearching && !searchError && searchResults.length === 0 && (
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-300 text-sm text-slate-700 flex flex-wrap items-center justify-between gap-3">
            <span>
              Nenhum cadastro encontrado com esse CPF ou telefone. Se necessário, você ainda pode
              aplicar uma restrição preventiva.
            </span>
            <button
              type="button"
              onClick={() => {
                const digits = searchInput.replace(/\D/g, '');
                const normalizedNoDdi =
                  (digits.length === 12 || digits.length === 13) && digits.startsWith('55')
                    ? digits.slice(2)
                    : digits;
                setModalError(null);
                setJustification('');
                setModalTarget({
                  mode: 'manual',
                  action: 'bloquear',
                  customerName: '',
                  phone: normalizedNoDdi.length === 10 || (normalizedNoDdi.length === 11 && normalizedNoDdi[2] === '9') ? normalizedNoDdi : '',
                  phoneHash: '',
                  phoneMasked: '',
                  cpf: normalizedNoDdi.length === 11 && normalizedNoDdi[2] !== '9' ? normalizedNoDdi : '',
                  cpfHash: '',
                  cpfMasked: '',
                  currentStatus: 'ativo',
                });
              }}
              className="min-h-[40px] px-3.5 py-2 rounded-xl bg-rose-700 hover:bg-rose-800 text-xs font-black text-white cursor-pointer"
            >
              Bloquear preventivamente
            </button>
          </div>
        )}

        {searchResults.length > 0 && (
          <div className="space-y-3" data-testid="customer-search-results">
            {searchResults.map((customer) => {
              const statusMeta = STATUS_META[customer.restrictionStatus];
              return (
                <article
                  key={customer.key}
                  className="p-4 rounded-xl bg-slate-50 border-2 border-slate-300 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4"
                >
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-black text-slate-950">
                        {customer.customerName || 'Cliente sem nome registrado'}
                      </span>
                      <span
                        className={`text-xs font-black px-2.5 py-0.5 border rounded-md ${statusMeta.className}`}
                      >
                        {statusMeta.label}
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs font-semibold text-slate-700">
                      <span>Telefone: {customer.phoneMasked || 'Não informado'}</span>
                      <span>CPF: {customer.cpfMasked || 'Não registrado'}</span>
                      <span>Comandas ativas: {customer.activeComandasCount}</span>
                      <span>Comandas encerradas: {customer.closedReceiptsCount}</span>
                      {customer.lastKioskName && (
                        <span>Último quiosque: {customer.lastKioskName}</span>
                      )}
                    </div>

                    {customer.restrictionReason && (
                      <p className="text-xs text-slate-800">
                        <span className="font-bold">Motivo atual:</span>{' '}
                        {customer.restrictionReason}
                        {customer.restrictionUpdatedAt
                          ? ` (${getBrazilDateTimeStr(customer.restrictionUpdatedAt)})`
                          : ''}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {customer.restrictionStatus !== 'bloqueado' && (
                      <button
                        type="button"
                        data-testid={`customer-action-bloquear-${customer.key}`}
                        onClick={() => openModalForSearchResult(customer, 'bloquear')}
                        className="min-h-[40px] px-3.5 py-2 rounded-xl bg-rose-700 hover:bg-rose-800 border border-rose-800 text-xs font-black text-white flex items-center gap-1.5 cursor-pointer"
                      >
                        <Ban className="w-3.5 h-3.5" />
                        <span>Bloquear</span>
                      </button>
                    )}

                    {customer.restrictionStatus !== 'suspenso' && (
                      <button
                        type="button"
                        data-testid={`customer-action-suspender-${customer.key}`}
                        onClick={() => openModalForSearchResult(customer, 'suspender')}
                        className="min-h-[40px] px-3.5 py-2 rounded-xl bg-amber-700 hover:bg-amber-800 border border-amber-800 text-xs font-black text-white flex items-center gap-1.5 cursor-pointer"
                      >
                        <ShieldAlert className="w-3.5 h-3.5" />
                        <span>Suspender</span>
                      </button>
                    )}

                    {customer.restrictionStatus === 'bloqueado' && (
                      <button
                        type="button"
                        data-testid={`customer-action-desbloquear-${customer.key}`}
                        onClick={() => openModalForSearchResult(customer, 'desbloquear')}
                        className="min-h-[40px] px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 border border-emerald-800 text-xs font-black text-white flex items-center gap-1.5 cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Desbloquear</span>
                      </button>
                    )}

                    {customer.restrictionStatus === 'suspenso' && (
                      <button
                        type="button"
                        data-testid={`customer-action-reativar-${customer.key}`}
                        onClick={() => openModalForSearchResult(customer, 'reativar')}
                        className="min-h-[40px] px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 border border-emerald-800 text-xs font-black text-white flex items-center gap-1.5 cursor-pointer"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Reativar</span>
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. Lista de restrições globais */}
      <section className="bg-white rounded-2xl border-2 border-slate-300 p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div>
            <h2 className="text-base font-black text-slate-950">Restrições Globais Registradas</h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Todas as regras são validadas exclusivamente no backend antes de OTP, check-in e
              pedidos.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filtrar por status da restrição"
              data-testid="restrictions-status-filter"
              value={statusFilter}
              onChange={(e) => {
                const next = e.target.value as CustomerRestrictionStatus | 'todos';
                setStatusFilter(next);
                void loadRestrictionsAndAudit(next);
              }}
              className="min-h-[40px] px-3 py-2 rounded-xl bg-slate-50 border-2 border-slate-300 text-xs font-bold text-slate-950"
            >
              <option value="todos">Todos os status</option>
              <option value="bloqueado">Bloqueados</option>
              <option value="suspenso">Suspensos</option>
              <option value="ativo">Liberados (Ativos)</option>
            </select>

            <input
              type="text"
              value={listFilterQuery}
              onChange={(e) => setListFilterQuery(e.target.value)}
              placeholder="Filtrar por nome, motivo ou máscara"
              className="min-h-[40px] px-3 py-2 rounded-xl bg-slate-50 border-2 border-slate-300 text-xs font-semibold text-slate-950 w-60"
            />
          </div>
        </div>

        {isLoadingList ? (
          <div className="p-6 text-center text-sm font-bold text-slate-600">
            Carregando restrições...
          </div>
        ) : filteredRestrictions.length === 0 ? (
          <div className="p-6 rounded-xl bg-slate-50 border border-slate-300 text-center text-sm text-slate-700">
            Nenhuma restrição encontrada para o filtro selecionado.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b-2 border-slate-300 text-slate-700 uppercase tracking-wide">
                  <th className="py-2.5 pr-3 font-black">Identificador</th>
                  <th className="py-2.5 pr-3 font-black">Cliente</th>
                  <th className="py-2.5 pr-3 font-black">Status</th>
                  <th className="py-2.5 pr-3 font-black">Justificativa</th>
                  <th className="py-2.5 pr-3 font-black">Atualizado por</th>
                  <th className="py-2.5 pr-3 font-black">Data/Hora</th>
                  <th className="py-2.5 font-black text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {filteredRestrictions.map((record) => {
                  const meta = STATUS_META[record.status];
                  return (
                    <tr key={record.id} className="align-top">
                      <td className="py-3 pr-3 font-mono font-bold text-slate-950 whitespace-nowrap">
                        <div>
                          {record.identifierType === 'cpf' ? 'CPF' : 'Tel'}:{' '}
                          {record.identifierMasked}
                        </div>
                        {record.identifierType === 'phone' && record.cpfMasked && (
                          <div className="text-[11px] font-semibold text-slate-600">
                            CPF: {record.cpfMasked}
                          </div>
                        )}
                        {record.identifierType === 'cpf' && record.phoneMasked && (
                          <div className="text-[11px] font-semibold text-slate-600">
                            Tel: {record.phoneMasked}
                          </div>
                        )}
                      </td>
                      <td className="py-3 pr-3 font-semibold text-slate-900">
                        {record.customerName || '—'}
                      </td>
                      <td className="py-3 pr-3 whitespace-nowrap">
                        <span
                          className={`inline-block font-black px-2 py-0.5 border rounded-md ${meta.className}`}
                        >
                          {meta.label}
                        </span>
                      </td>
                      <td className="py-3 pr-3 text-slate-800 max-w-xs break-words">
                        {record.reason}
                      </td>
                      <td className="py-3 pr-3 text-slate-700 whitespace-nowrap">
                        <div className="font-bold text-slate-900">
                          {record.updatedByAdminName}
                        </div>
                        <div className="text-[11px]">{record.updatedByAdminEmail}</div>
                      </td>
                      <td className="py-3 pr-3 font-mono text-slate-700 whitespace-nowrap">
                        {getBrazilDateTimeStr(record.updatedAt)}
                      </td>
                      <td className="py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {record.status === 'bloqueado' && (
                            <button
                              type="button"
                              onClick={() => openModalForRestriction(record, 'desbloquear')}
                              className="px-2.5 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white font-black cursor-pointer"
                            >
                              Desbloquear
                            </button>
                          )}
                          {record.status === 'suspenso' && (
                            <>
                              <button
                                type="button"
                                onClick={() => openModalForRestriction(record, 'reativar')}
                                className="px-2.5 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white font-black cursor-pointer"
                              >
                                Reativar
                              </button>
                              <button
                                type="button"
                                onClick={() => openModalForRestriction(record, 'bloquear')}
                                className="px-2.5 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white font-black cursor-pointer"
                              >
                                Bloquear
                              </button>
                            </>
                          )}
                          {record.status === 'ativo' && (
                            <>
                              <button
                                type="button"
                                onClick={() => openModalForRestriction(record, 'suspender')}
                                className="px-2.5 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-black cursor-pointer"
                              >
                                Suspender
                              </button>
                              <button
                                type="button"
                                onClick={() => openModalForRestriction(record, 'bloquear')}
                                className="px-2.5 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white font-black cursor-pointer"
                              >
                                Bloquear
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 3. Trilha de Auditoria específica */}
      <section className="bg-white rounded-2xl border-2 border-slate-300 p-5 space-y-4">
        <div className="flex items-center gap-2">
          <ScrollText className="w-5 h-5 text-sky-800 shrink-0" />
          <div>
            <h2 className="text-base font-black text-slate-950">
              Auditoria de Restrições de Clientes
            </h2>
            <p className="text-xs text-slate-600">
              Registro imutável com responsável, ação, justificativa, transição de estado e
              identificador mascarado (sem CPF/telefone em texto claro).
            </p>
          </div>
        </div>

        {isLoadingAudit ? (
          <div className="p-6 text-center text-sm font-bold text-slate-600">
            Carregando auditoria...
          </div>
        ) : auditLogs.length === 0 ? (
          <div className="p-6 rounded-xl bg-slate-50 border border-slate-300 text-center text-sm text-slate-700">
            Nenhuma operação de bloqueio ou suspensão registrada ainda.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b-2 border-slate-300 text-slate-700 uppercase tracking-wide">
                  <th className="py-2.5 pr-3 font-black">Data/Hora</th>
                  <th className="py-2.5 pr-3 font-black">Administrador</th>
                  <th className="py-2.5 pr-3 font-black">Ação</th>
                  <th className="py-2.5 pr-3 font-black">Anterior → Novo</th>
                  <th className="py-2.5 font-black">Justificativa</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {auditLogs.map((log) => (
                  <tr key={log.id} className="align-top">
                    <td className="py-3 pr-3 font-mono text-slate-700 whitespace-nowrap">
                      <span className="inline-flex items-center gap-1">
                        <Clock className="w-3.5 h-3.5 text-slate-500" />
                        {getBrazilDateTimeStr(log.createdAt)}
                      </span>
                    </td>
                    <td className="py-3 pr-3 whitespace-nowrap">
                      <div className="font-bold text-slate-950">{log.adminName}</div>
                      <div className="text-[11px] text-slate-600">{log.adminEmail}</div>
                    </td>
                    <td className="py-3 pr-3 font-bold text-slate-900 whitespace-nowrap">
                      {AUDIT_ACTION_LABELS[log.action] || log.action}
                    </td>
                    <td className="py-3 pr-3 text-slate-800 max-w-md break-words">
                      <span className="font-semibold">
                        {formatAuditState(log.previousState)}
                      </span>{' '}
                      →{' '}
                      <span className="font-black text-slate-950">
                        {formatAuditState(log.newState)}
                      </span>
                    </td>
                    <td className="py-3 text-slate-800 max-w-sm break-words">
                      {log.justification || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Modal de confirmação com justificativa obrigatória */}
      {modalTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="customer-restriction-modal-title"
          data-testid="customer-restriction-modal"
        >
          <div className="bg-white rounded-2xl border-2 border-slate-300 shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
            <div className="p-5 border-b-2 border-slate-200 flex items-start justify-between gap-3">
              <div>
                <h3
                  id="customer-restriction-modal-title"
                  className="text-lg font-black text-slate-950"
                >
                  {ACTION_META[modalTarget.action].title}
                </h3>
                <p className="text-xs text-slate-700 mt-1">
                  {ACTION_META[modalTarget.action].description}
                </p>
              </div>
              <button
                type="button"
                aria-label="Fechar modal"
                onClick={closeModal}
                className="p-1.5 rounded-lg hover:bg-slate-200 text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleConfirmAction} className="p-5 space-y-4">
              {modalTarget.mode === 'manual' ? (
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-black text-slate-900 mb-1">
                      Tipo de ação
                    </label>
                    <select
                      value={modalTarget.action}
                      onChange={(e) =>
                        setModalTarget({
                          ...modalTarget,
                          action: e.target.value as CustomerRestrictionAction,
                        })
                      }
                      className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-slate-50 border-2 border-slate-300 text-sm font-bold text-slate-950"
                    >
                      <option value="bloquear">Bloquear cliente</option>
                      <option value="suspender">Suspender cliente</option>
                      <option value="desbloquear">Desbloquear cliente</option>
                      <option value="reativar">Reativar cliente</option>
                    </select>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-black text-slate-900 mb-1">
                        CPF (opcional se informar telefone)
                      </label>
                      <input
                        type="text"
                        data-testid="modal-customer-cpf-input"
                        value={modalTarget.cpf}
                        onChange={(e) =>
                          setModalTarget({ ...modalTarget, cpf: e.target.value })
                        }
                        placeholder="000.000.000-00"
                        className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-slate-50 border-2 border-slate-300 text-sm font-semibold text-slate-950"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-black text-slate-900 mb-1">
                        Telefone (opcional se informar CPF)
                      </label>
                      <input
                        type="text"
                        data-testid="modal-customer-phone-input"
                        value={modalTarget.phone}
                        onChange={(e) =>
                          setModalTarget({ ...modalTarget, phone: e.target.value })
                        }
                        placeholder="(21) 99999-9999"
                        className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-slate-50 border-2 border-slate-300 text-sm font-semibold text-slate-950"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-black text-slate-900 mb-1">
                      Nome de referência (opcional)
                    </label>
                    <input
                      type="text"
                      value={modalTarget.customerName}
                      onChange={(e) =>
                        setModalTarget({ ...modalTarget, customerName: e.target.value })
                      }
                      placeholder="Nome exibido no cadastro"
                      className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-slate-50 border-2 border-slate-300 text-sm font-semibold text-slate-950"
                    />
                  </div>
                </div>
              ) : (
                <div className="p-3.5 rounded-xl bg-slate-50 border-2 border-slate-200 text-xs space-y-1">
                  <div className="font-black text-slate-950 text-sm">
                    {modalTarget.customerName || 'Cliente identificado'}
                  </div>
                  <div className="text-slate-700 font-semibold">
                    Telefone: {modalTarget.phoneMasked || 'Não informado'} | CPF:{' '}
                    {modalTarget.cpfMasked || 'Não registrado'}
                  </div>
                  <div className="text-slate-700">
                    Estado atual:{' '}
                    <strong className="uppercase">{modalTarget.currentStatus}</strong>
                  </div>
                </div>
              )}

              <div>
                <label
                  htmlFor="customer-restriction-justification"
                  className="block text-xs font-black text-slate-900 mb-1"
                >
                  Justificativa obrigatória (mín. 5 caracteres)
                </label>
                <textarea
                  id="customer-restriction-justification"
                  data-testid="modal-restriction-justification"
                  rows={3}
                  maxLength={500}
                  value={justification}
                  onChange={(e) => setJustification(e.target.value)}
                  placeholder="Descreva objetivamente o motivo desta decisão administrativa..."
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border-2 border-slate-300 focus:border-sky-700 focus:outline-none text-sm font-semibold text-slate-950"
                />
                <div className="text-[11px] text-slate-600 mt-1 text-right">
                  {justification.trim().length}/500
                </div>
              </div>

              {modalError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-rose-50 border border-rose-400 text-xs font-bold text-rose-900"
                >
                  {modalError}
                </div>
              )}

              <div className="flex flex-wrap justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={closeModal}
                  disabled={isSubmittingAction}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 text-xs font-bold text-slate-900 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  data-testid="modal-restriction-confirm-btn"
                  disabled={isSubmittingAction}
                  className={`min-h-[44px] px-5 py-2 rounded-xl border-2 text-xs font-black cursor-pointer disabled:opacity-60 ${ACTION_META[modalTarget.action].buttonClass}`}
                >
                  {isSubmittingAction
                    ? 'Salvando...'
                    : ACTION_META[modalTarget.action].confirmLabel}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
