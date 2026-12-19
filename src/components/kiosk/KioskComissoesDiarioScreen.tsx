import React, { useState, useEffect, useCallback } from 'react';
import {
  ArrowLeft,
  DollarSign,
  CheckCircle2,
  AlertTriangle,
  FileText,
  ShieldCheck,
  Clock,
  UserCheck,
  RefreshCw,
  Calendar,
  Lock,
} from 'lucide-react';
import { KioskProfile } from '../../data/kiosksData';
import {
  operationsApiClient,
  DailyClosingSummaryData,
  DailyCashClosingEntry,
} from '../../services/operationsApiClient';

interface KioskComissoesDiarioScreenProps {
  activeKiosk: KioskProfile;
  onBack: () => void;
  onDailyClosing?: (
    kioskId: string,
    action: 'encerrar_dia',
    notes?: string
  ) => Promise<void> | void;
  onOpenAuditReport?: () => void;
}

function formatMoney(val: number): string {
  return Number(val || 0).toFixed(2).replace('.', ',');
}

function formatTimeFromMs(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return '--:--';
  try {
    return new Date(ms).toLocaleTimeString('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'America/Sao_Paulo',
    });
  } catch {
    return '--:--';
  }
}

export const KioskComissoesDiarioScreen: React.FC<KioskComissoesDiarioScreenProps> = ({
  activeKiosk,
  onBack,
  onDailyClosing,
  onOpenAuditReport,
}) => {
  const [summary, setSummary] = useState<DailyClosingSummaryData | null>(null);
  const [closings, setClosings] = useState<DailyCashClosingEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [notes, setNotes] = useState<string>('');

  const sessionMeta = operationsApiClient.getOperatorSessionMeta(activeKiosk.id);
  const hasOperatorToken = Boolean(operationsApiClient.getOperatorToken(activeKiosk.id));
  const hasClosingPermission =
    hasOperatorToken &&
    (!sessionMeta || ['proprietario', 'gerente'].includes(sessionMeta.role));

  const loadPersistedDailyClosing = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);

    const res = await operationsApiClient.getDailyClosingSummary(activeKiosk.id);
    setLoading(false);

    if (!res.success || !res.data) {
      setSummary(null);
      setClosings([]);
      setErrorMessage(res.errorMessage || 'Não foi possível carregar o fechamento diário persistido.');
      return;
    }

    setSummary(res.data.summary);
    setClosings(res.data.closings || []);
  }, [activeKiosk.id]);

  useEffect(() => {
    loadPersistedDailyClosing();
  }, [loadPersistedDailyClosing]);

  const handleRecordDailyClosing = async () => {
    if (submitting) return;
    setSubmitting(true);
    setErrorMessage(null);
    setActionFeedback(null);

    try {
      const cleanNotes = notes.trim() || undefined;
      if (onDailyClosing) {
        await onDailyClosing(activeKiosk.id, 'encerrar_dia', cleanNotes);
        await loadPersistedDailyClosing();
        setNotes('');
        setActionFeedback('Fechamento diário de caixa gravado no banco de dados.');
      } else {
        const res = await operationsApiClient.recordDailyCashClosing(activeKiosk.id, {
          notes: cleanNotes,
        });
        if (!res.success || !res.data) {
          setErrorMessage(res.errorMessage || 'Falha ao gravar fechamento diário no servidor.');
          setSubmitting(false);
          return;
        }
        setSummary(res.data.summary);
        setClosings(res.data.closings || []);
        setNotes('');
        setActionFeedback(res.data.message || 'Fechamento diário registrado com sucesso.');
      }
      setTimeout(() => setActionFeedback(null), 4000);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Erro ao registrar fechamento diário de caixa.');
    } finally {
      setSubmitting(false);
    }
  };

  const fallbackRecord = activeKiosk.dailyClosing;
  const displayDate = summary?.displayDate || fallbackRecord?.displayDate || fallbackRecord?.date || '--/--/----';
  const salesCount = summary ? summary.daySalesCount : Number(fallbackRecord?.salesCount || 0);
  const daySalesSubtotal = summary ? summary.daySalesSubtotal : Number(fallbackRecord?.daySalesSubtotal || 0);
  const dayTipsCollected = summary ? summary.dayTipsCollected : Number(fallbackRecord?.dayTipsCollected || 0);
  const commissionPercentage = summary
    ? summary.commissionPercentage
    : Number(fallbackRecord?.commissionPercentage || 2.0);
  const commissionDue = summary ? summary.dayCommissionDue : Number(fallbackRecord?.commissionDue || 0);
  const pendingSalesCount = summary ? summary.pendingSalesCount : Number(fallbackRecord?.pendingSalesCount || 0);
  const status = summary ? summary.status : fallbackRecord?.status === 'fechado' ? 'fechado' : 'aberto';
  const latestClosing = summary?.latestClosing || null;
  const isClosed = status === 'fechado' && pendingSalesCount === 0;

  return (
    <div className="w-full h-full flex flex-col justify-between p-3 sm:p-4 bg-slate-100 text-slate-900 overflow-hidden select-none">
      {/* 1. CABEÇALHO */}
      <div className="shrink-0 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[44px] flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-300 text-sm font-bold text-slate-900 active:scale-95 transition-all cursor-pointer shrink-0"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Painel</span>
          </button>

          <span className="text-sm font-black text-slate-950 truncate">
            Fechamento Diário de Caixa
          </span>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={loadPersistedDailyClosing}
              disabled={loading}
              className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-300 text-slate-800 flex items-center justify-center cursor-pointer disabled:bg-slate-200 disabled:text-slate-500"
              title="Atualizar dados persistidos"
              aria-label="Atualizar fechamento diário"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <span
              className={`text-xs font-bold px-2.5 py-1 rounded-full border ${
                isClosed
                  ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                  : 'bg-amber-100 text-amber-950 border-amber-300'
              }`}
            >
              {isClosed ? 'Fechado' : 'Aberto'}
            </span>
          </div>
        </div>

        {actionFeedback && (
          <div className="p-2.5 bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-sm">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{actionFeedback}</span>
          </div>
        )}

        {errorMessage && (
          <div className="p-2.5 bg-rose-50 border-2 border-rose-300 text-rose-950 rounded-xl text-xs font-bold flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
            <span>{errorMessage}</span>
          </div>
        )}
      </div>

      {/* 2. ÁREA CENTRAL COM ROLAGEM INTERNA */}
      <div className="flex-1 my-2.5 overflow-y-auto no-scrollbar space-y-3 min-h-0">
        {!hasClosingPermission && (
          <div className="p-3 bg-amber-50 border-2 border-amber-400 rounded-2xl text-xs text-amber-950 flex items-start gap-2">
            <Lock className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold text-sm">Acesso restrito ao responsável</p>
              <p className="text-xs font-medium text-amber-950 mt-0.5">
                {!hasOperatorToken
                  ? 'Autentique-se no painel como proprietário ou gerente deste quiosque para consultar e registrar o fechamento diário.'
                  : 'Atendentes e supervisores não têm permissão para encerrar o caixa diário.'}
              </p>
            </div>
          </div>
        )}

        {/* Card 1: Apuração Real Persistida do Dia */}
        <div className="p-3.5 bg-white rounded-2xl border-2 border-slate-300 shadow-2xs space-y-2.5 text-xs">
          <div className="flex items-center justify-between gap-2 pb-2 border-b-2 border-slate-100">
            <div className="flex items-center gap-2 min-w-0">
              <DollarSign className="w-5 h-5 text-emerald-700 shrink-0" />
              <div className="min-w-0">
                <span className="font-bold text-sm text-slate-950 block break-words">
                  {activeKiosk.name}
                </span>
                <span className="text-xs font-medium text-slate-700">
                  {salesCount} {salesCount === 1 ? 'venda concluída' : 'vendas concluídas'} no dia
                </span>
              </div>
            </div>
            <span className="text-xs font-bold text-slate-800 font-mono flex items-center gap-1 shrink-0">
              <Calendar className="w-3.5 h-3.5 text-slate-700" />
              {displayDate}
            </span>
          </div>

          <div className="space-y-2">
            <div className="flex justify-between gap-2 text-slate-800 font-medium">
              <span>Vendas de Produtos (Subtotal):</span>
              <span className="font-mono tabular-nums font-bold text-slate-950 shrink-0">
                R$ {formatMoney(daySalesSubtotal)}
              </span>
            </div>

            <div className="flex justify-between gap-2 text-slate-800 font-medium">
              <span className="flex items-center gap-1.5 flex-wrap">
                <span>Gorjetas / Serviço 10% (Garçons):</span>
                <span className="text-xs px-1.5 py-0.5 bg-emerald-100 text-emerald-900 border border-emerald-300 rounded font-bold">
                  Isento
                </span>
              </span>
              <span className="font-mono tabular-nums font-bold text-slate-800 shrink-0">
                R$ {formatMoney(dayTipsCollected)}
              </span>
            </div>

            <div className="flex justify-between gap-2 text-slate-800 font-medium">
              <span>Base de Cálculo da Comissão:</span>
              <span className="font-mono tabular-nums font-bold text-slate-950 shrink-0">
                R$ {formatMoney(daySalesSubtotal)}
              </span>
            </div>

            <div className="pt-2 border-t-2 border-slate-100 flex justify-between items-center gap-2">
              <div>
                <span className="text-sm font-black text-slate-950 block">
                  Comissão PraiaPay ({commissionPercentage.toFixed(1)}%):
                </span>
                <span className="text-xs font-medium text-slate-700">
                  Calculada estritamente sobre produtos (gorjetas excluídas)
                </span>
              </div>
              <span className="text-xl font-black font-mono tabular-nums text-emerald-800 shrink-0">
                R$ {formatMoney(commissionDue)}
              </span>
            </div>
          </div>
        </div>

        {/* Card 2: Detalhes do Último Registro Persistido / Período Pendente */}
        <div className="p-3.5 bg-slate-900 border-2 border-slate-700 text-white rounded-2xl shadow-2xs space-y-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-100 font-bold flex items-center gap-1.5 text-xs">
              <ShieldCheck className="w-4 h-4 text-sky-300 shrink-0" />
              Situação do Período
            </span>
            <span
              className={`text-xs font-mono px-2.5 py-0.5 rounded-full font-bold shrink-0 ${
                isClosed
                  ? 'bg-emerald-800 text-white border border-emerald-500'
                  : 'bg-amber-700 text-white border border-amber-400'
              }`}
            >
              {isClosed ? 'Caixa Fechado' : `${pendingSalesCount} pendente(s)`}
            </span>
          </div>

          {latestClosing ? (
            <div className="space-y-1.5 text-xs text-slate-200 border-t border-slate-700 pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1 text-slate-200">
                  <UserCheck className="w-3.5 h-3.5 shrink-0" />
                  Responsável:
                </span>
                <span className="font-bold text-white break-words text-right">
                  {latestClosing.closedByOperatorName} ({latestClosing.closedByRole})
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1 text-slate-200">
                  <Clock className="w-3.5 h-3.5 shrink-0" />
                  Período & Horário:
                </span>
                <span className="font-mono text-white text-right">
                  {formatTimeFromMs(latestClosing.periodStart)} – {formatTimeFromMs(latestClosing.periodEnd)} · Fechado às {formatTimeFromMs(latestClosing.closedAt)}
                </span>
              </div>
              {pendingSalesCount > 0 && summary && (
                <div className="mt-1.5 p-2.5 rounded-xl bg-amber-950 border border-amber-500 text-amber-100 text-xs font-medium">
                  Novas vendas após o fechamento: <strong>{pendingSalesCount}</strong> comanda(s) (R$ {formatMoney(summary.pendingSalesSubtotal)} · Comissão 2%: R$ {formatMoney(summary.pendingCommissionDue)}).
                </div>
              )}
            </div>
          ) : (
            <p className="text-xs font-medium text-slate-200">
              Nenhum fechamento consolidado registrado ainda para {displayDate}.
            </p>
          )}

          {onOpenAuditReport && (
            <button
              type="button"
              onClick={onOpenAuditReport}
              className="w-full min-h-[44px] py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600 text-sky-200 text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              <FileText className="w-4 h-4" />
              <span>Ver Resumo Contábil & Regra 2%</span>
            </button>
          )}
        </div>

        {/* Observações opcionais para novo fechamento */}
        {hasClosingPermission && !isClosed && (
          <div className="p-3.5 bg-white rounded-2xl border-2 border-slate-300 space-y-2 text-xs">
            <label className="block text-xs font-bold text-slate-900">
              Observações do Fechamento (Opcional)
            </label>
            <input
              type="text"
              maxLength={500}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Ex: Conferência de turno da tarde sem divergências"
              className="w-full min-h-[44px] px-3 py-2 rounded-xl border-2 border-slate-300 text-sm text-slate-950 placeholder:text-slate-600 focus:outline-none focus:border-slate-900"
            />
          </div>
        )}

        {/* Card 3: Histórico Persistido de Fechamentos */}
        <div className="p-3.5 bg-white rounded-2xl border-2 border-slate-300 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-slate-950 text-xs">
              Histórico de Fechamentos Persistidos
            </span>
            <span className="text-xs font-mono font-bold text-slate-700">
              {closings.length} registro(s)
            </span>
          </div>

          {closings.length === 0 ? (
            <p className="text-xs font-medium text-slate-700 py-1">
              Nenhum fechamento diário gravado no banco para este quiosque.
            </p>
          ) : (
            <div className="space-y-2">
              {closings.map((item) => (
                <div
                  key={item.id}
                  className="p-3 rounded-xl bg-slate-100 border border-slate-300 space-y-1 text-xs"
                >
                  <div className="flex items-center justify-between gap-2 font-bold text-slate-950">
                    <span>
                      {item.displayDate} · {formatTimeFromMs(item.closedAt)}
                    </span>
                    <span className="font-mono text-emerald-800">
                      Comissão: R$ {formatMoney(item.commissionDue)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-slate-800 font-medium">
                    <span>
                      {item.salesCount} venda(s) · Produtos R$ {formatMoney(item.daySalesSubtotal)}
                    </span>
                    <span>Gorjetas R$ {formatMoney(item.dayTipsCollected)}</span>
                  </div>
                  <div className="text-xs font-medium text-slate-700 flex items-center justify-between gap-2">
                    <span className="break-words">
                      Responsável: {item.closedByOperatorName} ({item.closedByRole})
                    </span>
                    <span className="uppercase font-bold text-emerald-800 shrink-0">Fechado</span>
                  </div>
                  {item.notes && (
                    <p className="text-xs text-slate-800 italic border-t border-slate-300 pt-1 break-words">
                      {item.notes}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 3. RODAPÉ COM AÇÃO REAL DE FECHAMENTO */}
      <div className="shrink-0 pt-2 border-t-2 border-slate-200 space-y-2">
        {hasClosingPermission && !isClosed ? (
          <button
            type="button"
            onClick={handleRecordDailyClosing}
            disabled={submitting || loading}
            className="w-full min-h-[48px] py-2.5 px-4 bg-emerald-700 hover:bg-emerald-600 disabled:bg-slate-300 disabled:text-slate-700 text-white rounded-xl text-sm font-bold flex items-center justify-center gap-2 shadow-sm active:scale-[0.98] cursor-pointer transition-colors disabled:cursor-not-allowed"
          >
            <CheckCircle2 className="w-4 h-4" />
            <span>
              {submitting
                ? 'Gravando Fechamento...'
                : latestClosing && pendingSalesCount > 0
                ? 'Registrar Fechamento Complementar do Dia'
                : 'Registrar Fechamento Diário do Caixa'}
            </span>
          </button>
        ) : isClosed ? (
          <div className="p-3 bg-emerald-100 rounded-xl border-2 border-emerald-400 text-center text-xs font-bold text-emerald-950 flex items-center justify-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-800 shrink-0" />
            <span>Caixa diário fechado e persistido no banco!</span>
          </div>
        ) : null}

        <button
          type="button"
          onClick={onBack}
          className="w-full min-h-[44px] py-2 px-3 bg-white hover:bg-slate-200 border-2 border-slate-300 text-slate-900 rounded-xl text-sm font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Voltar ao Painel</span>
        </button>
      </div>
    </div>
  );
};

