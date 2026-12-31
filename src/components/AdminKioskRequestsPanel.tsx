import React, { useCallback, useEffect, useState } from 'react';
import {
  MessageSquare,
  RefreshCw,
  Search,
  CheckCircle2,
  XCircle,
  Clock,
  Eye,
  Send,
  ShieldAlert,
  Store,
  User,
  AlertTriangle,
  ShieldCheck,
} from 'lucide-react';
import type { KioskProfile } from '../data/kiosksData';
import {
  adminApiClient,
  type PlatformAdminRole,
} from '../services/adminApiClient';
import {
  KIOSK_PROFILE_FIELD_LABELS,
  KIOSK_SUPPORT_EVENT_LABELS,
  KIOSK_SUPPORT_STATUS_LABELS,
  KIOSK_SUPPORT_TYPE_LABELS,
  type EditableKioskProfileField,
  type KioskSupportRequestRecord,
  type KioskSupportRequestStatus,
} from '../utils/kioskSupportRequests';
import { getBrazilDateTimeStr } from '../utils/brazilTime';

interface AdminKioskRequestsPanelProps {
  adminRole: PlatformAdminRole;
  kiosks: KioskProfile[];
  onUnreadCountChange?: (count: number) => void;
  onKioskProfileApproved?: () => void;
  onGlobalFeedback?: (
    feedback: { type: 'success' | 'error' | 'warning'; message: string } | null
  ) => void;
}

const STATUS_BADGE_CLASSES: Record<KioskSupportRequestStatus, string> = {
  pendente: 'bg-amber-50 text-amber-950 border-amber-400',
  em_analise: 'bg-sky-50 text-sky-950 border-sky-400',
  respondida: 'bg-indigo-50 text-indigo-950 border-indigo-400',
  concluida: 'bg-emerald-50 text-emerald-950 border-emerald-400',
  recusada: 'bg-rose-50 text-rose-950 border-rose-400',
};

const FILTER_OPTIONS: Array<{ value: KioskSupportRequestStatus | 'todos'; label: string }> = [
  { value: 'todos', label: 'Todas' },
  { value: 'pendente', label: 'Pendente' },
  { value: 'em_analise', label: 'Em análise' },
  { value: 'respondida', label: 'Respondida' },
  { value: 'concluida', label: 'Concluída' },
  { value: 'recusada', label: 'Recusada' },
];

export const AdminKioskRequestsPanel: React.FC<AdminKioskRequestsPanelProps> = ({
  adminRole,
  kiosks,
  onUnreadCountChange,
  onKioskProfileApproved,
  onGlobalFeedback,
}) => {
  const [requests, setRequests] = useState<KioskSupportRequestRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<KioskSupportRequestStatus | 'todos'>('todos');
  const [searchQuery, setSearchQuery] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);

  const [isLoading, setIsLoading] = useState(false);
  const [isActing, setIsActing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [replyText, setReplyText] = useState('');
  const [showRejectBox, setShowRejectBox] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [approvalNote, setApprovalNote] = useState('');

  const loadRequests = useCallback(async () => {
    if (adminRole !== 'superadmin') return;
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const res = await adminApiClient.getKioskRequests({
        status: statusFilter,
        query: searchQuery.trim() || undefined,
        unreadOnly,
        limit: 100,
      });
      if (!res.success || !res.data) {
        setErrorMessage(res.errorMessage || 'Erro ao carregar solicitações dos quiosques.');
        return;
      }
      setRequests(res.data.requests);
      onUnreadCountChange?.(res.data.unreadCount);
      setSelectedId((prev) => {
        if (prev && res.data!.requests.some((r) => r.id === prev)) return prev;
        return res.data!.requests[0]?.id ?? null;
      });
    } finally {
      setIsLoading(false);
    }
  }, [adminRole, statusFilter, searchQuery, unreadOnly, onUnreadCountChange]);

  useEffect(() => {
    void loadRequests();
  }, [loadRequests]);

  if (adminRole !== 'superadmin') {
    return (
      <div
        data-testid="kiosk-requests-permission-denied"
        className="p-6 rounded-2xl bg-amber-50 border-2 border-amber-400 flex items-start gap-3 text-sm text-amber-950"
      >
        <ShieldAlert className="w-5 h-5 text-amber-800 shrink-0 mt-0.5" />
        <div>
          <p className="font-black text-slate-950">Acesso Exclusivo de Superadministrador</p>
          <p className="mt-1 text-slate-800">
            Somente o perfil Superadministrador pode visualizar, responder e aprovar solicitações
            enviadas pelos quiosques.
          </p>
        </div>
      </div>
    );
  }

  const selectedRequest = requests.find((r) => r.id === selectedId) || null;
  const activeKioskForDiff = selectedRequest
    ? kiosks.find((k) => k.id === selectedRequest.kioskId) || null
    : null;

  const replaceRequestInState = (updated: KioskSupportRequestRecord, unreadCount?: number) => {
    setRequests((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    if (typeof unreadCount === 'number') {
      onUnreadCountChange?.(unreadCount);
    }
  };

  const handleMarkInReview = async () => {
    if (!selectedRequest) return;
    setIsActing(true);
    setErrorMessage(null);
    try {
      const res = await adminApiClient.markKioskRequestInReview(selectedRequest.id);
      if (!res.success || !res.data) {
        setErrorMessage(res.errorMessage || 'Falha ao marcar solicitação em análise.');
        return;
      }
      replaceRequestInState(res.data.request, res.data.unreadCount);
      onGlobalFeedback?.({
        type: 'success',
        message: `Solicitação ${res.data.request.protocol} marcada como "Em análise".`,
      });
    } finally {
      setIsActing(false);
    }
  };

  const handleReply = async (markStatus: 'respondida' | 'concluida') => {
    if (!selectedRequest) return;
    const clean = replyText.trim();
    if (clean.length < 3) {
      setErrorMessage('Escreva uma resposta com pelo menos 3 caracteres.');
      return;
    }
    setIsActing(true);
    setErrorMessage(null);
    try {
      const res = await adminApiClient.replyKioskRequest(selectedRequest.id, {
        message: clean,
        markStatus,
      });
      if (!res.success || !res.data) {
        setErrorMessage(res.errorMessage || 'Falha ao enviar resposta.');
        return;
      }
      replaceRequestInState(res.data.request, res.data.unreadCount);
      setReplyText('');
      onGlobalFeedback?.({
        type: 'success',
        message:
          markStatus === 'concluida'
            ? `Resposta enviada e solicitação ${res.data.request.protocol} concluída.`
            : `Resposta enviada ao proprietário (${res.data.request.protocol}).`,
      });
    } finally {
      setIsActing(false);
    }
  };

  const handleComplete = async () => {
    if (!selectedRequest) return;
    setIsActing(true);
    setErrorMessage(null);
    try {
      const res = await adminApiClient.completeKioskRequest(selectedRequest.id);
      if (!res.success || !res.data) {
        setErrorMessage(res.errorMessage || 'Falha ao concluir solicitação.');
        return;
      }
      replaceRequestInState(res.data.request, res.data.unreadCount);
      onGlobalFeedback?.({
        type: 'success',
        message: `Solicitação ${res.data.request.protocol} marcada como concluída.`,
      });
    } finally {
      setIsActing(false);
    }
  };

  const handleReject = async () => {
    if (!selectedRequest) return;
    const cleanReason = rejectReason.trim();
    if (cleanReason.length < 5) {
      setErrorMessage('Informe o motivo obrigatório da recusa (mínimo 5 caracteres).');
      return;
    }
    setIsActing(true);
    setErrorMessage(null);
    try {
      const res = await adminApiClient.rejectKioskRequest(selectedRequest.id, cleanReason);
      if (!res.success || !res.data) {
        setErrorMessage(res.errorMessage || 'Falha ao recusar solicitação.');
        return;
      }
      replaceRequestInState(res.data.request, res.data.unreadCount);
      setRejectReason('');
      setShowRejectBox(false);
      onGlobalFeedback?.({
        type: 'warning',
        message: `Solicitação ${res.data.request.protocol} recusada com motivo registrado.`,
      });
    } finally {
      setIsActing(false);
    }
  };

  const handleApproveChange = async () => {
    if (!selectedRequest) return;
    setIsActing(true);
    setErrorMessage(null);
    try {
      const res = await adminApiClient.approveKioskProfileChange(
        selectedRequest.id,
        approvalNote.trim() || undefined
      );
      if (!res.success || !res.data) {
        setErrorMessage(res.errorMessage || 'Falha ao aprovar alteração cadastral.');
        return;
      }
      replaceRequestInState(res.data.request, res.data.unreadCount);
      setApprovalNote('');
      onKioskProfileApproved?.();
      onGlobalFeedback?.({
        type: 'success',
        message: `Alteração cadastral da solicitação ${res.data.request.protocol} aprovada e aplicada com sucesso.`,
      });
    } finally {
      setIsActing(false);
    }
  };

  return (
    <div data-testid="admin-kiosk-requests-section" className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-black text-slate-950 flex items-center gap-2">
            <MessageSquare className="w-5 h-5 text-sky-700" />
            <span>Solicitações dos Quiosques</span>
          </h1>
          <p className="text-sm text-slate-700 mt-1">
            Central do Fale Conosco e aprovação explícita de alterações cadastrais enviadas pelos
            proprietários.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadRequests()}
          disabled={isLoading}
          className="min-h-[42px] px-3.5 py-2 rounded-xl bg-white hover:bg-slate-100 border-2 border-slate-300 text-xs font-bold text-slate-900 flex items-center gap-2 cursor-pointer"
        >
          <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
          <span>Atualizar</span>
        </button>
      </div>

      {/* Filtros */}
      <div className="p-3.5 rounded-2xl bg-white border-2 border-slate-300 flex flex-wrap items-center gap-2.5">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar por protocolo, assunto, quiosque ou proprietário..."
            className="w-full min-h-[40px] pl-9 pr-3 py-1.5 rounded-xl border border-slate-300 bg-slate-50 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-sky-500"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as any)}
          className="min-h-[40px] px-3 py-1.5 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-900"
          aria-label="Filtrar por status"
        >
          {FILTER_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        <label className="min-h-[40px] px-3 py-1.5 rounded-xl border border-slate-300 bg-slate-50 text-xs font-bold text-slate-900 flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={unreadOnly}
            onChange={(e) => setUnreadOnly(e.target.checked)}
            className="accent-sky-700"
          />
          <span>Somente novas / não lidas</span>
        </label>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-rose-50 border-2 border-rose-400 text-rose-950 text-xs font-bold flex items-center gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* Split Layout: Lista + Detalhes */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        {/* Lista */}
        <div className="xl:col-span-5 space-y-2">
          {isLoading && requests.length === 0 ? (
            <div className="p-6 rounded-2xl bg-white border-2 border-slate-300 text-center text-sm text-slate-600">
              Carregando solicitações...
            </div>
          ) : requests.length === 0 ? (
            <div className="p-6 rounded-2xl bg-white border-2 border-slate-300 text-center text-sm text-slate-600">
              Nenhuma solicitação encontrada para os filtros selecionados.
            </div>
          ) : (
            requests.map((req) => {
              const isSelected = req.id === selectedId;
              return (
                <button
                  key={req.id}
                  type="button"
                  data-testid={`admin-kiosk-req-card-${req.id}`}
                  onClick={() => {
                    setSelectedId(req.id);
                    setShowRejectBox(false);
                    setRejectReason('');
                    setErrorMessage(null);
                  }}
                  className={`w-full text-left p-3.5 rounded-2xl border-2 transition-colors cursor-pointer space-y-1.5 ${
                    isSelected
                      ? 'bg-sky-50 border-sky-700 shadow-xs'
                      : req.adminUnread
                      ? 'bg-amber-50/70 border-amber-400 hover:bg-amber-50'
                      : 'bg-white border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] font-mono font-bold text-slate-700">
                        {req.protocol}
                      </span>
                      {req.adminUnread && (
                        <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-rose-600 text-white uppercase">
                          Nova
                        </span>
                      )}
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${STATUS_BADGE_CLASSES[req.status]}`}
                      >
                        {KIOSK_SUPPORT_STATUS_LABELS[req.status]}
                      </span>
                    </div>
                    <span className="text-[10px] text-slate-600 font-semibold">
                      {getBrazilDateTimeStr(req.createdAt)}
                    </span>
                  </div>
                  <p className="text-sm font-black text-slate-950 break-words">{req.subject}</p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-700">
                    <span className="flex items-center gap-1">
                      <Store className="w-3.5 h-3.5 text-sky-700" />
                      <strong>{req.kioskName}</strong> ({req.kioskId})
                    </span>
                    <span className="flex items-center gap-1">
                      <User className="w-3.5 h-3.5 text-slate-500" />
                      {req.ownerName}
                    </span>
                  </div>
                  {req.requestType === 'alteracao_cadastro' && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-900 border border-indigo-300">
                      <ShieldCheck className="w-3 h-3" />
                      Alteração Cadastral (exige aprovação)
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>

        {/* Detalhes */}
        <div className="xl:col-span-7">
          {!selectedRequest ? (
            <div className="p-8 rounded-2xl bg-white border-2 border-slate-300 text-center text-sm text-slate-600">
              Selecione uma solicitação à esquerda para ver os detalhes e responder.
            </div>
          ) : (
            <div
              data-testid="admin-kiosk-req-detail"
              className="p-5 rounded-2xl bg-white border-2 border-slate-300 space-y-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-3">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-mono font-black text-slate-700">
                      {selectedRequest.protocol}
                    </span>
                    <span
                      className={`text-xs font-bold px-2.5 py-0.5 rounded-full border ${STATUS_BADGE_CLASSES[selectedRequest.status]}`}
                    >
                      {KIOSK_SUPPORT_STATUS_LABELS[selectedRequest.status]}
                    </span>
                    <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-800 border border-slate-300">
                      {KIOSK_SUPPORT_TYPE_LABELS[selectedRequest.requestType]}
                    </span>
                  </div>
                  <h2 className="text-lg font-black text-slate-950 break-words">
                    {selectedRequest.subject}
                  </h2>
                  <p className="text-xs text-slate-700 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span>
                      <strong>Quiosque:</strong> {selectedRequest.kioskName} (
                      <code className="text-[11px]">{selectedRequest.kioskId}</code>)
                    </span>
                    <span>
                      <strong>Proprietário:</strong> {selectedRequest.ownerName}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Clock className="w-3.5 h-3.5" />
                      {getBrazilDateTimeStr(selectedRequest.createdAt)}
                    </span>
                  </p>
                </div>
              </div>

              <div className="space-y-1.5">
                <h3 className="text-xs font-black text-slate-700 uppercase">Descrição completa</h3>
                <p className="text-sm text-slate-900 whitespace-pre-wrap break-words bg-slate-50 border border-slate-200 rounded-xl p-3">
                  {selectedRequest.description}
                </p>
              </div>

              {/* Bloco de Alteração Cadastral com Comparativo e Aprovação Explícita */}
              {selectedRequest.requestType === 'alteracao_cadastro' &&
                selectedRequest.proposedChanges && (
                  <div className="p-4 rounded-xl bg-amber-50 border-2 border-amber-400 space-y-3">
                    <div className="flex items-start justify-between gap-2 flex-wrap">
                      <div>
                        <h3 className="text-xs font-black text-amber-950 uppercase flex items-center gap-1.5">
                          <ShieldCheck className="w-4 h-4" />
                          <span>Solicitação de Alteração Cadastral</span>
                        </h3>
                        <p className="text-xs text-amber-900 mt-0.5">
                          Os dados ativos do quiosque permanecem inalterados até sua aprovação explícita.
                        </p>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      {Object.entries(selectedRequest.proposedChanges).map(([field, nextVal]) => {
                        const prevVal = selectedRequest.previousSnapshot
                          ? selectedRequest.previousSnapshot[field as EditableKioskProfileField]
                          : activeKioskForDiff
                          ? String((activeKioskForDiff as any)[field] ?? '')
                          : '';
                        return (
                          <div
                            key={field}
                            className="p-2.5 rounded-lg bg-white border border-amber-300 grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs"
                          >
                            <span className="font-black text-slate-900">
                              {KIOSK_PROFILE_FIELD_LABELS[field as EditableKioskProfileField] || field}
                            </span>
                            <span className="text-slate-600 break-words">
                              <strong>Atual:</strong> {prevVal || '—'}
                            </span>
                            <span className="text-emerald-900 font-bold break-words">
                              <strong>Solicitado:</strong> {nextVal}
                            </span>
                          </div>
                        );
                      })}
                    </div>

                    {selectedRequest.approvedAt ? (
                      <p className="text-xs font-bold text-emerald-900 bg-emerald-50 border border-emerald-300 rounded-lg px-3 py-2">
                        Aprovada por {selectedRequest.approvedByAdminName} em{' '}
                        {getBrazilDateTimeStr(selectedRequest.approvedAt)}.
                      </p>
                    ) : (
                      selectedRequest.status !== 'recusada' &&
                      selectedRequest.status !== 'concluida' && (
                        <div className="space-y-2 pt-1">
                          <input
                            type="text"
                            value={approvalNote}
                            onChange={(e) => setApprovalNote(e.target.value)}
                            placeholder="Observação opcional da aprovação..."
                            className="w-full min-h-[38px] px-3 py-1.5 rounded-lg border border-amber-400 bg-white text-xs text-slate-900"
                          />
                          <button
                            type="button"
                            data-testid="admin-approve-change-btn"
                            disabled={isActing}
                            onClick={() => void handleApproveChange()}
                            className="min-h-[42px] px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white text-xs font-black flex items-center gap-2 cursor-pointer"
                          >
                            <CheckCircle2 className="w-4 h-4" />
                            <span>Aprovar e Aplicar Alteração Cadastral</span>
                          </button>
                        </div>
                      )
                    )}
                  </div>
                )}

              {selectedRequest.status === 'recusada' && selectedRequest.rejectionReason && (
                <div className="p-3 rounded-xl bg-rose-50 border-2 border-rose-300 text-xs text-rose-950">
                  <strong>Motivo da recusa registrado:</strong> {selectedRequest.rejectionReason}
                </div>
              )}

              {/* Ações de Fluxo */}
              <div className="flex flex-wrap gap-2">
                {selectedRequest.status === 'pendente' && (
                  <button
                    type="button"
                    data-testid="admin-mark-review-btn"
                    disabled={isActing}
                    onClick={() => void handleMarkInReview()}
                    className="min-h-[40px] px-3.5 py-2 rounded-xl bg-sky-700 hover:bg-sky-800 disabled:opacity-60 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <Eye className="w-4 h-4" />
                    <span>Marcar "Em análise"</span>
                  </button>
                )}
                {selectedRequest.status !== 'concluida' && selectedRequest.status !== 'recusada' && (
                  <>
                    <button
                      type="button"
                      data-testid="admin-complete-request-btn"
                      disabled={isActing}
                      onClick={() => void handleComplete()}
                      className="min-h-[40px] px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Marcar "Concluída"</span>
                    </button>
                    <button
                      type="button"
                      data-testid="admin-open-reject-btn"
                      disabled={isActing}
                      onClick={() => setShowRejectBox((v) => !v)}
                      className="min-h-[40px] px-3.5 py-2 rounded-xl bg-rose-700 hover:bg-rose-800 disabled:opacity-60 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <XCircle className="w-4 h-4" />
                      <span>Recusar</span>
                    </button>
                  </>
                )}
              </div>

              {showRejectBox && (
                <div className="p-3.5 rounded-xl bg-rose-50 border-2 border-rose-300 space-y-2">
                  <label className="text-xs font-black text-rose-950 block">
                    Motivo obrigatório da recusa *
                  </label>
                  <textarea
                    rows={3}
                    data-testid="admin-reject-reason-input"
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    placeholder="Explique por que esta solicitação foi recusada..."
                    className="w-full px-3 py-2 rounded-lg border border-rose-400 bg-white text-xs text-slate-900"
                  />
                  <div className="flex gap-2">
                    <button
                      type="button"
                      data-testid="admin-confirm-reject-btn"
                      disabled={isActing}
                      onClick={() => void handleReject()}
                      className="min-h-[38px] px-4 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-black cursor-pointer"
                    >
                      Confirmar Recusa
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowRejectBox(false);
                        setRejectReason('');
                      }}
                      className="min-h-[38px] px-3 py-1.5 rounded-lg bg-white border border-slate-300 text-slate-800 text-xs font-bold cursor-pointer"
                    >
                      Cancelar
                    </button>
                  </div>
                </div>
              )}

              {/* Resposta ao proprietário */}
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-300 space-y-2">
                <label
                  htmlFor="admin-reply-textarea"
                  className="text-xs font-black text-slate-900 block"
                >
                  Responder ao proprietário
                </label>
                <textarea
                  id="admin-reply-textarea"
                  data-testid="admin-reply-textarea"
                  rows={3}
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  placeholder="Escreva a resposta oficial da administração..."
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-testid="admin-send-reply-btn"
                    disabled={isActing}
                    onClick={() => void handleReply('respondida')}
                    className="min-h-[40px] px-4 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 disabled:opacity-60 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Enviar resposta ("Respondida")</span>
                  </button>
                  <button
                    type="button"
                    disabled={isActing}
                    onClick={() => void handleReply('concluida')}
                    className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Responder e concluir</span>
                  </button>
                </div>
              </div>

              {/* Histórico completo */}
              <div className="space-y-2">
                <h3 className="text-xs font-black text-slate-700 uppercase">
                  Histórico de respostas e movimentações ({selectedRequest.events.length})
                </h3>
                <div className="space-y-2">
                  {selectedRequest.events.map((ev) => (
                    <div
                      key={ev.id}
                      className={`p-3 rounded-xl border text-xs space-y-1 ${
                        ev.actorType === 'superadmin'
                          ? 'bg-sky-50 border-sky-200'
                          : 'bg-slate-50 border-slate-200'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-slate-950">
                          {KIOSK_SUPPORT_EVENT_LABELS[ev.eventType]} · {ev.actorName}
                        </span>
                        <span className="text-[11px] text-slate-600">
                          {getBrazilDateTimeStr(ev.createdAt)}
                        </span>
                      </div>
                      {ev.message && (
                        <p className="text-slate-800 whitespace-pre-wrap break-words">
                          {ev.message}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
