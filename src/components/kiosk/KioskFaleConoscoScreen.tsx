import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Send,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Clock,
  MessageSquare,
  ShieldCheck,
  Store,
  User,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import type { KioskProfile } from '../../data/kiosksData';
import { operationsApiClient } from '../../services/operationsApiClient';
import {
  KIOSK_PROFILE_FIELD_LABELS,
  KIOSK_SUPPORT_EVENT_LABELS,
  KIOSK_SUPPORT_STATUS_LABELS,
  KIOSK_SUPPORT_TYPE_LABELS,
  type EditableKioskProfileField,
  type KioskSupportRequestRecord,
  type KioskSupportRequestStatus,
  type KioskSupportRequestType,
} from '../../utils/kioskSupportRequests';
import { getBrazilDateTimeStr } from '../../utils/brazilTime';

interface KioskFaleConoscoScreenProps {
  activeKiosk: KioskProfile;
  ownerName?: string | null;
  onOpenAccessModal?: () => void;
}

const STATUS_BADGE_STYLES: Record<KioskSupportRequestStatus, string> = {
  pendente: 'bg-amber-100 text-amber-950 border-amber-400',
  em_analise: 'bg-sky-100 text-sky-950 border-sky-400',
  respondida: 'bg-indigo-100 text-indigo-950 border-indigo-400',
  concluida: 'bg-emerald-100 text-emerald-950 border-emerald-400',
  recusada: 'bg-rose-100 text-rose-950 border-rose-400',
};

const QUICK_CHANGE_FIELDS: EditableKioskProfileField[] = [
  'name',
  'legalName',
  'documentNumber',
  'beach',
  'street',
  'number',
  'neighborhood',
  'city',
  'state',
  'cep',
  'whatsapp',
  'phone',
  'email',
  'managerName',
];

export const KioskFaleConoscoScreen: React.FC<KioskFaleConoscoScreenProps> = ({
  activeKiosk,
  ownerName,
  onOpenAccessModal,
}) => {
  const [requestType, setRequestType] = useState<KioskSupportRequestType>('geral');
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [changeField, setChangeField] = useState<EditableKioskProfileField>('name');
  const [changeValue, setChangeValue] = useState('');
  const [proposedChanges, setProposedChanges] = useState<Record<string, string>>({});

  const [requests, setRequests] = useState<KioskSupportRequestRecord[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loadErrorMsg, setLoadErrorMsg] = useState<string | null>(null);
  const [loadAuthRequired, setLoadAuthRequired] = useState(false);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  const sessionMeta = operationsApiClient.getOperatorSessionMeta(activeKiosk.id);
  const displayOwnerName = ownerName || sessionMeta?.operatorName || 'Proprietário autenticado';

  const loadRequests = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setIsLoading(true);
    setLoadErrorMsg(null);
    setLoadAuthRequired(false);
    try {
      const res = await operationsApiClient.listSupportRequests(activeKiosk.id);
      if (seq !== loadSeqRef.current) return;
      if (!res.success || !Array.isArray(res.data)) {
        setLoadErrorMsg(res.errorMessage || 'Não foi possível carregar suas solicitações.');
        setLoadAuthRequired(res.statusCode === 401);
        return;
      }
      setRequests(res.data);
    } finally {
      if (seq === loadSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [activeKiosk.id]);

  useEffect(() => {
    setRequests([]);
    setExpandedId(null);
    setLoadErrorMsg(null);
    setLoadAuthRequired(false);
    void loadRequests();
  }, [loadRequests]);

  const handleAddProposedField = () => {
    const cleanVal = changeValue.trim();
    if (!cleanVal) return;
    setProposedChanges((prev) => ({ ...prev, [changeField]: cleanVal }));
    setChangeValue('');
  };

  const handleRemoveProposedField = (field: string) => {
    setProposedChanges((prev) => {
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    const cleanSubject = subject.trim();
    const cleanDesc = description.trim();
    if (cleanSubject.length < 3) {
      setErrorMsg('Informe o assunto da solicitação (mínimo 3 caracteres).');
      return;
    }
    if (cleanDesc.length < 10) {
      setErrorMsg('Descreva detalhadamente sua solicitação (mínimo 10 caracteres).');
      return;
    }

    let finalChanges: Record<string, string> | undefined;
    if (requestType === 'alteracao_cadastro') {
      const merged = { ...proposedChanges };
      if (changeValue.trim()) {
        merged[changeField] = changeValue.trim();
      }
      if (Object.keys(merged).length === 0) {
        setErrorMsg('Adicione pelo menos um campo cadastral que deseja alterar.');
        return;
      }
      finalChanges = merged;
    }

    setIsSubmitting(true);
    try {
      const res = await operationsApiClient.submitSupportRequest(activeKiosk.id, {
        requestType,
        subject: cleanSubject,
        description: cleanDesc,
        proposedChanges: finalChanges,
      });

      if (!res.success || !res.data) {
        setErrorMsg(res.errorMessage || 'Erro ao enviar solicitação para a administração.');
        if (res.statusCode === 401 && onOpenAccessModal) {
          onOpenAccessModal();
        }
        return;
      }

      setSubject('');
      setDescription('');
      setChangeValue('');
      setProposedChanges({});
      setRequestType('geral');
      setSuccessMsg(
        `Solicitação enviada com sucesso! Protocolo: ${res.data.protocol}. Nenhuma alteração cadastral é aplicada sem aprovação explícita da administração.`
      );
      setRequests((prev) => [res.data!, ...prev]);
      setLoadErrorMsg(null);
      setLoadAuthRequired(false);
      setExpandedId(res.data.id);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div data-testid="kiosk-fale-conosco-screen" className="space-y-4 pb-4">
      {/* Contexto automático identificado pela sessão */}
      <div className="p-3 rounded-2xl bg-sky-50 border border-sky-200 space-y-2">
        <div className="flex items-start gap-2">
          <ShieldCheck className="w-4 h-4 text-sky-800 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <h2 className="text-xs font-black text-slate-950">
              Canal Direto com a Administração PraiaPay
            </h2>
            <p className="text-[11px] text-slate-700 leading-snug mt-0.5">
              Envie dúvidas, solicitações operacionais ou pedidos de alteração cadastral.
              Alterações nos dados do quiosque passam por análise e aprovação explícita do administrador.
            </p>
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px] pt-1 border-t border-sky-200/80">
          <div className="flex items-center gap-1.5 text-slate-800 min-w-0">
            <Store className="w-3.5 h-3.5 text-sky-700 shrink-0" />
            <span className="font-semibold truncate">{activeKiosk.name}</span>
          </div>
          <div className="flex items-center gap-1.5 text-slate-800 min-w-0">
            <User className="w-3.5 h-3.5 text-sky-700 shrink-0" />
            <span className="font-semibold truncate">{displayOwnerName}</span>
          </div>
        </div>
      </div>

      {/* Formulário */}
      <form
        onSubmit={handleSubmit}
        data-testid="fale-conosco-form"
        className="p-3.5 rounded-2xl bg-white border border-slate-200 shadow-2xs space-y-3"
      >
        <h3 className="text-xs font-black text-slate-950">Nova Solicitação</h3>

        {errorMsg && (
          <div
            role="alert"
            className="p-2.5 rounded-xl bg-rose-50 border border-rose-300 text-rose-900 text-xs font-semibold flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}

        {successMsg && (
          <div
            role="status"
            className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-950 text-xs font-semibold flex items-start gap-2"
          >
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{successMsg}</span>
          </div>
        )}

        <div className="space-y-1">
          <label className="text-[11px] font-bold text-slate-700 block">
            Tipo de solicitação
          </label>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setRequestType('geral')}
              className={`min-h-[38px] px-2.5 py-1.5 rounded-xl text-[11px] font-bold border transition-colors cursor-pointer ${
                requestType === 'geral'
                  ? 'bg-sky-700 text-white border-sky-800'
                  : 'bg-slate-50 text-slate-800 border-slate-300 hover:bg-slate-100'
              }`}
            >
              Dúvida / Solicitação
            </button>
            <button
              type="button"
              onClick={() => setRequestType('alteracao_cadastro')}
              className={`min-h-[38px] px-2.5 py-1.5 rounded-xl text-[11px] font-bold border transition-colors cursor-pointer ${
                requestType === 'alteracao_cadastro'
                  ? 'bg-sky-700 text-white border-sky-800'
                  : 'bg-slate-50 text-slate-800 border-slate-300 hover:bg-slate-100'
              }`}
            >
              Alteração Cadastral
            </button>
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor="fc-subject" className="text-[11px] font-bold text-slate-700 block">
            Assunto da solicitação *
          </label>
          <input
            id="fc-subject"
            data-testid="fale-conosco-subject"
            type="text"
            maxLength={160}
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="Ex.: Alteração de endereço ou dúvida operacional"
            className="w-full min-h-[40px] px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-sky-500"
            required
          />
        </div>

        {requestType === 'alteracao_cadastro' && (
          <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-300 space-y-2">
            <p className="text-[11px] font-bold text-amber-950">
              Campos para alteração (aplicados somente após aprovação do administrador)
            </p>
            <div className="flex flex-col sm:flex-row gap-1.5">
              <select
                value={changeField}
                onChange={(e) => setChangeField(e.target.value as EditableKioskProfileField)}
                className="min-h-[36px] px-2 py-1 rounded-lg border border-amber-400 bg-white text-[11px] font-semibold text-slate-900"
              >
                {QUICK_CHANGE_FIELDS.map((field) => (
                  <option key={field} value={field}>
                    {KIOSK_PROFILE_FIELD_LABELS[field]}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={changeValue}
                onChange={(e) => setChangeValue(e.target.value)}
                placeholder="Novo valor solicitado"
                className="flex-1 min-h-[36px] px-2.5 py-1 rounded-lg border border-amber-400 bg-white text-[11px] text-slate-900"
              />
              <button
                type="button"
                onClick={handleAddProposedField}
                className="min-h-[36px] px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold cursor-pointer shrink-0"
              >
                Adicionar
              </button>
            </div>
            {Object.keys(proposedChanges).length > 0 && (
              <div className="space-y-1 pt-1">
                {Object.entries(proposedChanges).map(([key, val]) => (
                  <div
                    key={key}
                    className="flex items-center justify-between gap-2 px-2 py-1 rounded-lg bg-white border border-amber-200 text-[11px]"
                  >
                    <span className="truncate text-slate-900">
                      <strong>{KIOSK_PROFILE_FIELD_LABELS[key as EditableKioskProfileField] || key}:</strong>{' '}
                      {val}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleRemoveProposedField(key)}
                      className="text-rose-700 font-bold text-[10px] cursor-pointer shrink-0"
                    >
                      Remover
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="space-y-1">
          <label htmlFor="fc-description" className="text-[11px] font-bold text-slate-700 block">
            Descrição detalhada *
          </label>
          <textarea
            id="fc-description"
            data-testid="fale-conosco-description"
            rows={4}
            maxLength={4000}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Explique com detalhes o que você precisa..."
            className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-sky-500 resize-y"
            required
          />
        </div>

        <button
          type="submit"
          data-testid="fale-conosco-submit-btn"
          disabled={isSubmitting}
          className="w-full min-h-[42px] px-4 py-2 rounded-xl bg-sky-700 hover:bg-sky-800 disabled:opacity-60 text-white text-xs font-black flex items-center justify-center gap-2 cursor-pointer transition-colors"
        >
          <Send className="w-3.5 h-3.5" />
          <span>{isSubmitting ? 'Enviando...' : 'Enviar solicitação'}</span>
        </button>
      </form>

      {/* Histórico de solicitações do próprio quiosque */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-black text-slate-950 flex items-center gap-1.5">
            <MessageSquare className="w-3.5 h-3.5 text-sky-700" />
            <span>Solicitações deste Quiosque ({requests.length})</span>
          </h3>
          <button
            type="button"
            onClick={() => void loadRequests()}
            disabled={isLoading}
            className="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-[11px] font-bold text-slate-800 hover:bg-slate-100 flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Atualizar</span>
          </button>
        </div>

        {loadErrorMsg ? (
          <div
            role="alert"
            data-testid="fale-conosco-load-error"
            className="p-3.5 rounded-2xl bg-rose-50 border border-rose-300 text-rose-900 text-xs font-semibold space-y-2"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{loadErrorMsg}</span>
            </div>
            {loadAuthRequired && onOpenAccessModal && (
              <button
                type="button"
                onClick={onOpenAccessModal}
                className="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 border border-amber-600 text-slate-950 text-[11px] font-black cursor-pointer"
              >
                Entrar como Proprietário
              </button>
            )}
          </div>
        ) : isLoading && requests.length === 0 ? (
          <div className="p-4 rounded-2xl bg-white border border-slate-200 text-center text-xs text-slate-500">
            Carregando solicitações...
          </div>
        ) : requests.length === 0 ? (
          <div
            data-testid="fale-conosco-empty"
            className="p-4 rounded-2xl bg-white border border-slate-200 text-center text-xs text-slate-600"
          >
            Nenhuma solicitação enviada por este quiosque ainda.
          </div>
        ) : (
          <div className="space-y-2" data-testid="fale-conosco-list">
            {requests.map((req) => {
              const isOpen = expandedId === req.id;
              return (
                <div
                  key={req.id}
                  data-testid={`fale-conosco-item-${req.id}`}
                  className="rounded-2xl bg-white border border-slate-200 shadow-2xs overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={() => setExpandedId(isOpen ? null : req.id)}
                    className="w-full p-3 text-left flex items-start justify-between gap-2 hover:bg-slate-50 cursor-pointer"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[10px] font-mono font-bold text-slate-600">
                          {req.protocol}
                        </span>
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${STATUS_BADGE_STYLES[req.status]}`}
                        >
                          {KIOSK_SUPPORT_STATUS_LABELS[req.status]}
                        </span>
                        {req.requestType === 'alteracao_cadastro' && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-800 border border-slate-300">
                            {KIOSK_SUPPORT_TYPE_LABELS[req.requestType]}
                          </span>
                        )}
                      </div>
                      <p className="text-xs font-bold text-slate-950 break-words">
                        {req.subject}
                      </p>
                      <p className="text-[10px] text-slate-500 flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        <span>{getBrazilDateTimeStr(req.createdAt)}</span>
                      </p>
                    </div>
                    {isOpen ? (
                      <ChevronUp className="w-4 h-4 text-slate-500 shrink-0 mt-1" />
                    ) : (
                      <ChevronDown className="w-4 h-4 text-slate-500 shrink-0 mt-1" />
                    )}
                  </button>

                  {isOpen && (
                    <div className="px-3 pb-3 pt-1 border-t border-slate-100 space-y-2.5 text-xs">
                      <p className="text-slate-700 whitespace-pre-wrap break-words">
                        {req.description}
                      </p>

                      {req.proposedChanges && Object.keys(req.proposedChanges).length > 0 && (
                        <div className="p-2 rounded-xl bg-amber-50 border border-amber-200 space-y-1">
                          <p className="text-[10px] font-black text-amber-950 uppercase">
                            Alterações solicitadas
                          </p>
                          {Object.entries(req.proposedChanges).map(([k, v]) => (
                            <p key={k} className="text-[11px] text-slate-900 break-words">
                              <strong>
                                {KIOSK_PROFILE_FIELD_LABELS[k as EditableKioskProfileField] || k}:
                              </strong>{' '}
                              {v}
                            </p>
                          ))}
                          {req.approvedAt && req.approvedByAdminName && (
                            <p className="text-[10px] font-bold text-emerald-800 pt-1">
                              Aprovada por {req.approvedByAdminName} em {getBrazilDateTimeStr(req.approvedAt)}
                            </p>
                          )}
                        </div>
                      )}

                      {req.status === 'recusada' && req.rejectionReason && (
                        <div className="p-2 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 text-[11px]">
                          <strong>Motivo da recusa:</strong> {req.rejectionReason}
                        </div>
                      )}

                      {req.events.length > 0 && (
                        <div className="space-y-1.5">
                          <p className="text-[10px] font-black text-slate-600 uppercase">
                            Histórico & Respostas
                          </p>
                          {req.events.map((ev) => (
                            <div
                              key={ev.id}
                              className={`p-2 rounded-xl border text-[11px] space-y-0.5 ${
                                ev.actorType === 'superadmin'
                                  ? 'bg-sky-50 border-sky-200'
                                  : 'bg-slate-50 border-slate-200'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <span className="font-bold text-slate-900">
                                  {KIOSK_SUPPORT_EVENT_LABELS[ev.eventType]} · {ev.actorName}
                                </span>
                                <span className="text-[10px] text-slate-500">
                                  {getBrazilDateTimeStr(ev.createdAt)}
                                </span>
                              </div>
                              {ev.message && (
                                <p className="text-slate-700 whitespace-pre-wrap break-words">
                                  {ev.message}
                                </p>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
