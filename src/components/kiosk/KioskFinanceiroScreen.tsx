import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  TrendingUp,
  TrendingDown,
  DollarSign,
  Percent,
  CreditCard,
  Banknote,
  QrCode,
  FileDown,
  FileText,
  RefreshCw,
  Filter,
  Search,
  CheckCircle2,
  Clock,
  XCircle,
  RotateCcw,
  Save,
  Info,
  X,
  BarChart3,
  History,
  SlidersHorizontal,
  Receipt,
  AlertTriangle,
  Lock,
} from 'lucide-react';
import type {
  KioskProfile,
  PosPaymentModality,
  PaymentEntryStatus,
  FinancialPeriodPreset,
  FinancialReportSummary,
  FinancialTransactionEntry,
  FinancialRateHistoryEntry,
  FinancialDailySeriesPoint,
  FinancialModalityBreakdown,
} from '../../data/kiosksData';
import { operationsApiClient } from '../../services/operationsApiClient';

type FinanceTab = 'visao_geral' | 'relatorios' | 'historico' | 'taxas';

interface KioskFinanceiroScreenProps {
  activeKiosk: KioskProfile;
  onOpenAccessModal?: () => void;
}

const PERIOD_OPTIONS: Array<{ value: FinancialPeriodPreset; label: string }> = [
  { value: 'hoje', label: 'Hoje' },
  { value: 'ontem', label: 'Ontem' },
  { value: 'ultimos_7_dias', label: 'Últimos 7 dias' },
  { value: 'ultimos_30_dias', label: 'Últimos 30 dias' },
  { value: 'este_mes', label: 'Este mês' },
  { value: 'mes_anterior', label: 'Mês anterior' },
  { value: 'personalizado', label: 'Personalizado' },
];

const MODALITY_FILTER_OPTIONS: Array<{ value: PosPaymentModality | 'todas'; label: string }> = [
  { value: 'todas', label: 'Todas modalidades' },
  { value: 'credito', label: 'Crédito' },
  { value: 'debito', label: 'Débito' },
  { value: 'pix', label: 'Pix' },
  { value: 'dinheiro', label: 'Dinheiro' },
];

const STATUS_FILTER_OPTIONS: Array<{ value: PaymentEntryStatus | 'todos'; label: string }> = [
  { value: 'todos', label: 'Todos status' },
  { value: 'confirmado', label: 'Confirmado' },
  { value: 'pendente', label: 'Pendente' },
  { value: 'cancelado', label: 'Cancelado' },
  { value: 'estornado', label: 'Estornado' },
];

const MODALITY_META: Record<
  PosPaymentModality,
  {
    label: string;
    colorHex: string;
    badgeBg: string;
    badgeText: string;
    borderClass: string;
    iconBg: string;
  }
> = {
  credito: {
    label: 'Crédito',
    colorHex: '#0284c7',
    badgeBg: 'bg-sky-100',
    badgeText: 'text-sky-900',
    borderClass: 'border-sky-300',
    iconBg: 'bg-sky-100 text-sky-800',
  },
  debito: {
    label: 'Débito',
    colorHex: '#4f46e5',
    badgeBg: 'bg-indigo-100',
    badgeText: 'text-indigo-900',
    borderClass: 'border-indigo-300',
    iconBg: 'bg-indigo-100 text-indigo-800',
  },
  pix: {
    label: 'Pix',
    colorHex: '#0d9488',
    badgeBg: 'bg-teal-100',
    badgeText: 'text-teal-900',
    borderClass: 'border-teal-300',
    iconBg: 'bg-teal-100 text-teal-800',
  },
  dinheiro: {
    label: 'Dinheiro',
    colorHex: '#15803d',
    badgeBg: 'bg-emerald-100',
    badgeText: 'text-emerald-900',
    borderClass: 'border-emerald-300',
    iconBg: 'bg-emerald-100 text-emerald-800',
  },
};

function ModalityIcon({ modality, className = 'w-4 h-4' }: { modality: PosPaymentModality; className?: string }) {
  if (modality === 'dinheiro') return <Banknote className={className} />;
  if (modality === 'pix') return <QrCode className={className} />;
  return <CreditCard className={className} />;
}

function formatBrl(value: number): string {
  return `R$ ${Number(value || 0).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatPct(value: number): string {
  return `${Number(value || 0).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}%`;
}

function formatShortDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''));
  if (!m) return isoDate;
  return `${m[3]}/${m[2]}`;
}

function formatFullIsoDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''));
  if (!m) return isoDate;
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function formatTimestampPtBr(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '--';
  try {
    return new Date(ms).toLocaleString('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

function getStatusBadge(status: PaymentEntryStatus) {
  switch (status) {
    case 'confirmado':
      return {
        label: 'Confirmado',
        className: 'bg-emerald-100 text-emerald-900 border-emerald-300',
        icon: <CheckCircle2 className="w-3 h-3" />,
      };
    case 'pendente':
      return {
        label: 'Pendente',
        className: 'bg-amber-100 text-amber-900 border-amber-300',
        icon: <Clock className="w-3 h-3" />,
      };
    case 'cancelado':
      return {
        label: 'Cancelado',
        className: 'bg-slate-200 text-slate-800 border-slate-300',
        icon: <XCircle className="w-3 h-3" />,
      };
    case 'estornado':
      return {
        label: 'Estornado',
        className: 'bg-rose-100 text-rose-900 border-rose-300',
        icon: <RotateCcw className="w-3 h-3" />,
      };
  }
}

function ChangeBadge({ value }: { value: number | null }) {
  if (value === null || !Number.isFinite(value)) return null;
  const isPositive = value > 0;
  const isNegative = value < 0;
  return (
    <span
      className={`inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded-md tabular-nums whitespace-nowrap shrink-0 ${
        isPositive
          ? 'bg-emerald-100 text-emerald-900'
          : isNegative
          ? 'bg-rose-100 text-rose-900'
          : 'bg-slate-200 text-slate-700'
      }`}
    >
      {isPositive && <TrendingUp className="w-3 h-3 shrink-0" />}
      {isNegative && <TrendingDown className="w-3 h-3 shrink-0" />}
      {isPositive ? '+' : ''}
      {value.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%
    </span>
  );
}

/**
 * Gráfico de barras responsivo (SVG puro, zero dependências externas)
 * mostrando evolução diária de faturamento bruto vs líquido estimado.
 */
const RevenueEvolutionChart: React.FC<{ data: FinancialDailySeriesPoint[] }> = ({ data }) => {
  const visibleData = useMemo(() => {
    if (data.length <= 31) return data;
    return data.slice(-31);
  }, [data]);

  const maxGross = Math.max(
    1,
    ...visibleData.map((d) => Math.max(d.grossAmount, d.netAmount))
  );
  const totalGross = visibleData.reduce((acc, d) => acc + d.grossAmount, 0);

  if (visibleData.length === 0 || totalGross === 0) {
    return (
      <div className="h-44 flex flex-col items-center justify-center text-center text-slate-500 text-xs bg-slate-50 rounded-xl border border-dashed border-slate-300 px-4">
        <BarChart3 className="w-7 h-7 text-slate-400 mb-1.5" />
        <p className="font-semibold text-slate-700">Sem recebimentos confirmados no período</p>
        <p className="text-[11px] text-slate-500 mt-0.5">
          O gráfico será exibido automaticamente assim que houver pagamentos confirmados.
        </p>
      </div>
    );
  }

  const chartH = 138;
  const chartW = Math.max(320, visibleData.length * 24);
  const barGroupW = chartW / visibleData.length;
  const barW = Math.max(4, Math.min(12, barGroupW * 0.34));
  const labelStep = Math.max(1, Math.ceil(visibleData.length / 8));

  return (
    <div className="w-full min-w-0 space-y-2.5">
      <div className="flex items-center justify-between gap-x-3 gap-y-1 text-[11px] font-semibold text-slate-600 flex-wrap">
        <div className="flex items-center flex-wrap gap-x-3 gap-y-1">
          <span className="flex items-center gap-1.5 whitespace-nowrap">
            <span className="w-2.5 h-2.5 rounded-xs bg-sky-600 inline-block shrink-0" />
            Bruto
          </span>
          <span className="flex items-center gap-1.5 whitespace-nowrap">
            <span className="w-2.5 h-2.5 rounded-xs bg-emerald-600 inline-block shrink-0" />
            Líquido estimado
          </span>
        </div>
        <span className="font-mono tabular-nums text-slate-500 whitespace-nowrap">
          Topo: {formatBrl(maxGross)}
        </span>
      </div>

      <div className="w-full overflow-x-auto no-scrollbar">
        <svg
          viewBox={`0 0 ${chartW} ${chartH + 26}`}
          className="w-full min-w-[260px] h-44 block"
          role="img"
          aria-label="Evolução diária do faturamento bruto e líquido estimado"
        >
          {/* Linhas guia horizontais */}
          {[0.25, 0.5, 0.75, 1].map((frac) => {
            const lineY = chartH - chartH * frac;
            return (
              <line
                key={frac}
                x1={0}
                y1={lineY}
                x2={chartW}
                y2={lineY}
                stroke="#e2e8f0"
                strokeWidth="1"
                strokeDasharray="3 3"
              />
            );
          })}
          <line x1={0} y1={chartH} x2={chartW} y2={chartH} stroke="#94a3b8" strokeWidth="1" />

          {visibleData.map((point, idx) => {
            const cx = idx * barGroupW + barGroupW / 2;
            const grossH = Math.max(point.grossAmount > 0 ? 3 : 0, (point.grossAmount / maxGross) * (chartH - 6));
            const netH = Math.max(point.netAmount > 0 ? 3 : 0, (point.netAmount / maxGross) * (chartH - 6));
            const showLabel = idx % labelStep === 0 || idx === visibleData.length - 1;
            return (
              <g key={point.date}>
                <title>
                  {`${formatFullIsoDate(point.date)} — Bruto: ${formatBrl(point.grossAmount)} | Líquido est.: ${formatBrl(point.netAmount)} (${point.transactionsCount} pgto)`}
                </title>
                <rect
                  x={cx - barW - 1}
                  y={chartH - grossH}
                  width={barW}
                  height={grossH}
                  rx="2"
                  fill="#0284c7"
                />
                <rect
                  x={cx + 1}
                  y={chartH - netH}
                  width={barW}
                  height={netH}
                  rx="2"
                  fill="#059669"
                />
                {showLabel && (
                  <text
                    x={cx}
                    y={chartH + 16}
                    textAnchor="middle"
                    fontSize="9"
                    fill="#475569"
                    fontWeight="600"
                  >
                    {formatShortDate(point.date)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
};

/**
 * Gráfico Donut responsivo (SVG puro) mostrando participação percentual por modalidade.
 */
const ModalityShareDonut: React.FC<{ items: FinancialModalityBreakdown[]; totalGross: number }> = ({
  items,
  totalGross,
}) => {
  const radius = 52;
  const strokeWidth = 18;
  const circumference = 2 * Math.PI * radius;

  let cumulativeOffset = 0;
  const segments = items
    .filter((i) => i.grossAmount > 0)
    .map((item) => {
      const frac = totalGross > 0 ? item.grossAmount / totalGross : 0;
      const dashLen = frac * circumference;
      const offset = cumulativeOffset;
      cumulativeOffset += dashLen;
      return {
        ...item,
        dashArray: `${dashLen} ${circumference - dashLen}`,
        dashOffset: -offset,
        color: MODALITY_META[item.modality].colorHex,
      };
    });

  return (
    <div className="flex flex-col @lg:flex-row items-center gap-4 min-w-0">
      <div className="relative w-32 h-32 shrink-0 flex items-center justify-center">
        <svg viewBox="0 0 140 140" className="w-full h-full -rotate-90" role="img" aria-label="Participação por modalidade">
          <circle
            cx="70"
            cy="70"
            r={radius}
            fill="none"
            stroke="#e2e8f0"
            strokeWidth={strokeWidth}
          />
          {segments.map((seg) => (
            <circle
              key={seg.modality}
              cx="70"
              cy="70"
              r={radius}
              fill="none"
              stroke={seg.color}
              strokeWidth={strokeWidth}
              strokeDasharray={seg.dashArray}
              strokeDashoffset={seg.dashOffset}
            >
              <title>{`${seg.label}: ${formatBrl(seg.grossAmount)} (${seg.sharePercent.toFixed(1)}%)`}</title>
            </circle>
          ))}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none px-3">
          <span className="text-[10px] font-semibold text-slate-500 leading-none mb-0.5">Bruto</span>
          <span className="text-[11px] font-black font-mono tabular-nums text-slate-900 leading-tight break-words max-w-full">
            {totalGross > 0 ? formatBrl(totalGross) : 'R$ 0,00'}
          </span>
        </div>
      </div>

      <div className="flex-1 w-full min-w-0 space-y-2.5">
        {items.map((item) => {
          const meta = MODALITY_META[item.modality];
          return (
            <div key={item.modality} className="space-y-1 min-w-0">
              <div className="flex items-baseline justify-between flex-wrap gap-x-2 gap-y-0.5 text-xs min-w-0">
                <span className="flex items-center gap-1.5 font-bold text-slate-800 min-w-0">
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: meta.colorHex }}
                  />
                  <span className="break-words">{item.label}</span>
                </span>
                <span className="font-mono tabular-nums font-bold text-slate-900 whitespace-nowrap">
                  {formatBrl(item.grossAmount)}{' '}
                  <span className="text-slate-500 font-semibold text-[11px]">
                    ({item.sharePercent.toFixed(1).replace('.', ',')}%)
                  </span>
                </span>
              </div>
              <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                <div
                  className="h-full rounded-full transition-all duration-300"
                  style={{
                    width: `${Math.min(100, Math.max(0, item.sharePercent))}%`,
                    backgroundColor: meta.colorHex,
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export const KioskFinanceiroScreen: React.FC<KioskFinanceiroScreenProps> = ({
  activeKiosk,
  onOpenAccessModal,
}) => {
  const [activeTab, setActiveTab] = useState<FinanceTab>('visao_geral');

  // Filtros combináveis (aplicados a KPIs, gráficos, relatórios, histórico e exportação)
  const [periodPreset, setPeriodPreset] = useState<FinancialPeriodPreset>('este_mes');
  const [customStartDate, setCustomStartDate] = useState<string>('');
  const [customEndDate, setCustomEndDate] = useState<string>('');
  const [modalityFilter, setModalityFilter] = useState<PosPaymentModality | 'todas'>('todas');
  const [statusFilter, setStatusFilter] = useState<PaymentEntryStatus | 'todos'>('todos');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [appliedSearch, setAppliedSearch] = useState<string>('');

  // Dados vindos exclusivamente do backend
  const [report, setReport] = useState<FinancialReportSummary | null>(null);
  const [rateHistory, setRateHistory] = useState<FinancialRateHistoryEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState<boolean>(false);

  // Estado do formulário editável de taxas
  const [rateInputs, setRateInputs] = useState<Record<PosPaymentModality, string>>({
    credito: '0,00',
    debito: '0,00',
    pix: '0,00',
    dinheiro: '0,00',
  });
  const [savingRates, setSavingRates] = useState<boolean>(false);
  const [ratesFeedback, setRatesFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Exportação CSV / PDF
  const [exportingFormat, setExportingFormat] = useState<'csv' | 'pdf' | null>(null);
  const [exportFeedback, setExportFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Modal de detalhes da transação
  const [selectedTx, setSelectedTx] = useState<FinancialTransactionEntry | null>(null);
  const [statusReason, setStatusReason] = useState<string>('');
  const [updatingStatus, setUpdatingStatus] = useState<boolean>(false);
  const [txActionError, setTxActionError] = useState<string | null>(null);

  const loadFinanceData = useCallback(async () => {
    if (periodPreset === 'personalizado' && (!customStartDate || !customEndDate)) {
      return;
    }

    setLoading(true);
    setErrorMessage(null);
    setAuthRequired(false);

    const [summaryRes, ratesRes] = await Promise.all([
      operationsApiClient.getKioskFinancialSummary(activeKiosk.id, {
        periodPreset,
        startDate: periodPreset === 'personalizado' ? customStartDate : undefined,
        endDate: periodPreset === 'personalizado' ? customEndDate : undefined,
        modality: modalityFilter,
        status: statusFilter,
        search: appliedSearch || undefined,
      }),
      operationsApiClient.getKioskPaymentRates(activeKiosk.id),
    ]);

    setLoading(false);

    if (!summaryRes.success || !summaryRes.data?.report) {
      if (summaryRes.statusCode === 401 || summaryRes.statusCode === 403) {
        setAuthRequired(true);
      }
      setErrorMessage(summaryRes.errorMessage || 'Não foi possível carregar os dados financeiros.');
      return;
    }

    setReport(summaryRes.data.report);

    if (ratesRes.success && ratesRes.data) {
      const r = ratesRes.data.rates;
      setRateInputs({
        credito: Number(r.credito || 0).toFixed(2).replace('.', ','),
        debito: Number(r.debito || 0).toFixed(2).replace('.', ','),
        pix: Number(r.pix || 0).toFixed(2).replace('.', ','),
        dinheiro: Number(r.dinheiro || 0).toFixed(2).replace('.', ','),
      });
      setRateHistory(ratesRes.data.history || []);
    }
  }, [activeKiosk.id, periodPreset, customStartDate, customEndDate, modalityFilter, statusFilter, appliedSearch]);

  useEffect(() => {
    void loadFinanceData();
  }, [loadFinanceData]);

  // Debounce leve da busca por comanda
  useEffect(() => {
    const timer = setTimeout(() => {
      setAppliedSearch(searchTerm.trim());
    }, 300);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  const handleSaveRates = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingRates) return;
    setRatesFeedback(null);

    const parseRate = (raw: string): number | null => {
      const cleaned = String(raw || '').trim().replace(',', '.');
      if (cleaned === '') return 0;
      const num = Number(cleaned);
      if (!Number.isFinite(num) || num < 0 || num > 100) return null;
      return Math.round(num * 100) / 100;
    };

    const credito = parseRate(rateInputs.credito);
    const debito = parseRate(rateInputs.debito);
    const pix = parseRate(rateInputs.pix);
    const dinheiro = parseRate(rateInputs.dinheiro);

    if (credito === null || debito === null || pix === null || dinheiro === null) {
      setRatesFeedback({
        type: 'err',
        text: 'Informe percentuais válidos entre 0% e 100% com até 2 casas decimais.',
      });
      return;
    }

    setSavingRates(true);
    const res = await operationsApiClient.updateKioskPaymentRates(activeKiosk.id, {
      credito,
      debito,
      pix,
      dinheiro,
    });
    setSavingRates(false);

    if (!res.success || !res.data) {
      setRatesFeedback({
        type: 'err',
        text: res.errorMessage || 'Não foi possível salvar as taxas no servidor.',
      });
      return;
    }

    setRateHistory(res.data.history || []);
    setRatesFeedback({
      type: 'ok',
      text: 'Taxas salvas com sucesso! Elas serão aplicadas nos próximos pagamentos sem alterar registros históricos.',
    });
    await loadFinanceData();
  };

  const handleExport = async (format: 'csv' | 'pdf') => {
    if (exportingFormat) return;
    setExportingFormat(format);
    setExportFeedback(null);

    const res = await operationsApiClient.downloadKioskFinancialExport(activeKiosk.id, format, {
      periodPreset,
      startDate: periodPreset === 'personalizado' ? customStartDate : undefined,
      endDate: periodPreset === 'personalizado' ? customEndDate : undefined,
      modality: modalityFilter,
      status: statusFilter,
      search: appliedSearch || undefined,
    });

    setExportingFormat(null);

    if (!res.success || !res.blob) {
      setExportFeedback({
        type: 'err',
        text: res.errorMessage || `Falha ao exportar ${format.toUpperCase()}.`,
      });
      return;
    }

    const url = URL.createObjectURL(res.blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = res.fileName || `praiapay-financeiro.${format}`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);

    setExportFeedback({
      type: 'ok',
      text: `Relatório ${format.toUpperCase()} gerado com os filtros ativos.`,
    });
  };

  const handleUpdateTransactionStatus = async (newStatus: PaymentEntryStatus) => {
    if (!selectedTx || updatingStatus) return;
    setUpdatingStatus(true);
    setTxActionError(null);
    const res = await operationsApiClient.updateFinancialTransactionStatus(
      activeKiosk.id,
      selectedTx.id,
      newStatus,
      statusReason.trim() || undefined
    );
    setUpdatingStatus(false);

    if (!res.success || !res.data?.transaction) {
      setTxActionError(res.errorMessage || 'Não foi possível atualizar o status do pagamento.');
      return;
    }
    setSelectedTx(res.data.transaction);
    setStatusReason('');
    await loadFinanceData();
  };

  if (authRequired) {
    return (
      <div
        data-testid="finance-owner-auth-required"
        className="w-full p-6 bg-white rounded-2xl border-2 border-rose-300 text-center space-y-3"
      >
        <div className="w-11 h-11 mx-auto rounded-xl bg-rose-100 text-rose-800 flex items-center justify-center">
          <Lock className="w-5 h-5" />
        </div>
        <h3 className="text-sm font-black text-slate-900">Acesso financeiro restrito ao proprietário</h3>
        <p className="text-xs text-slate-600 max-w-sm mx-auto">
          {errorMessage || 'Entre com a conta oficial do proprietário deste quiosque para visualizar o financeiro e configurar taxas.'}
        </p>
        {onOpenAccessModal && (
          <button
            type="button"
            onClick={onOpenAccessModal}
            className="min-h-[42px] px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 border border-amber-600 text-slate-950 text-xs font-black cursor-pointer"
          >
            Entrar como Proprietário
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="kiosk-financeiro-module"
      className="@container w-full min-w-0 space-y-3.5 pb-6 text-slate-900 overflow-x-hidden"
    >
      {/* Navegação interna das seções do Financeiro */}
      <div className="bg-white rounded-2xl border border-slate-200 p-1.5 grid grid-cols-2 @2xl:grid-cols-4 gap-1.5 shadow-2xs">
        {[
          { id: 'visao_geral' as FinanceTab, label: 'Visão Geral', icon: BarChart3 },
          { id: 'relatorios' as FinanceTab, label: 'Relatórios', icon: FileText },
          { id: 'historico' as FinanceTab, label: 'Histórico', icon: History },
          { id: 'taxas' as FinanceTab, label: 'Taxas', icon: SlidersHorizontal },
        ].map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              data-testid={`finance-tab-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`min-h-[40px] px-3 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer leading-tight text-center ${
                isActive
                  ? 'bg-slate-900 text-white shadow-2xs'
                  : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" />
              <span className="whitespace-normal break-words">{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Barra de filtros combináveis (oculta apenas na aba de edição de taxas) */}
      {activeTab !== 'taxas' && (
        <div
          data-testid="finance-filters-panel"
          className="bg-white rounded-2xl border border-slate-200 p-3.5 space-y-3 shadow-2xs min-w-0"
        >
          <div className="flex flex-col @lg:flex-row @lg:items-center @lg:justify-between gap-2.5">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-1.5 text-xs font-black text-slate-900">
                <Filter className="w-3.5 h-3.5 text-sky-700 shrink-0" />
                <span>Filtros Financeiros</span>
              </div>
              {report && (
                <p className="text-[11px] font-mono tabular-nums font-medium text-slate-500 break-words">
                  {formatFullIsoDate(report.startDate)} – {formatFullIsoDate(report.endDate)}
                </p>
              )}
            </div>
            <div className="flex items-center flex-wrap gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="finance-export-csv-btn"
                disabled={exportingFormat !== null || loading}
                onClick={() => void handleExport('csv')}
                className="min-h-[34px] px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-[11px] font-bold text-slate-800 flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                <FileDown className="w-3.5 h-3.5 shrink-0" />
                <span>{exportingFormat === 'csv' ? 'CSV...' : 'CSV'}</span>
              </button>
              <button
                type="button"
                data-testid="finance-export-pdf-btn"
                disabled={exportingFormat !== null || loading}
                onClick={() => void handleExport('pdf')}
                className="min-h-[34px] px-3 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-600 text-[11px] font-bold text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                <FileDown className="w-3.5 h-3.5 shrink-0" />
                <span>{exportingFormat === 'pdf' ? 'PDF...' : 'PDF'}</span>
              </button>
              <button
                type="button"
                aria-label="Atualizar dados financeiros"
                onClick={() => void loadFinanceData()}
                className="min-h-[34px] w-9 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 flex items-center justify-center text-slate-700 cursor-pointer shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 @lg:grid-cols-2 @4xl:grid-cols-4 gap-2.5">
            <div className="min-w-0">
              <label className="text-[11px] font-semibold text-slate-600 block mb-1">Período</label>
              <select
                data-testid="finance-filter-period"
                value={periodPreset}
                onChange={(e) => setPeriodPreset(e.target.value as FinancialPeriodPreset)}
                className="w-full min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-semibold text-slate-900 focus:outline-none focus:border-sky-600"
              >
                {PERIOD_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="min-w-0">
              <label className="text-[11px] font-semibold text-slate-600 block mb-1">Modalidade</label>
              <select
                data-testid="finance-filter-modality"
                value={modalityFilter}
                onChange={(e) => setModalityFilter(e.target.value as PosPaymentModality | 'todas')}
                className="w-full min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-semibold text-slate-900 focus:outline-none focus:border-sky-600"
              >
                {MODALITY_FILTER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="min-w-0">
              <label className="text-[11px] font-semibold text-slate-600 block mb-1">Status</label>
              <select
                data-testid="finance-filter-status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as PaymentEntryStatus | 'todos')}
                className="w-full min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-semibold text-slate-900 focus:outline-none focus:border-sky-600"
              >
                {STATUS_FILTER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="min-w-0">
              <label className="text-[11px] font-semibold text-slate-600 block mb-1">Comanda / ID</label>
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  data-testid="finance-filter-search"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Ex: GS #5 ou ID"
                  className="w-full min-h-[38px] pl-8 pr-3 py-1.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-semibold text-slate-900 focus:outline-none focus:border-sky-600"
                />
              </div>
            </div>
          </div>

          {periodPreset === 'personalizado' && (
            <div className="grid grid-cols-1 @lg:grid-cols-2 gap-2.5 pt-1">
              <div className="min-w-0">
                <label className="text-[11px] font-semibold text-slate-600 block mb-1">Data inicial</label>
                <input
                  type="date"
                  data-testid="finance-filter-start-date"
                  value={customStartDate}
                  onChange={(e) => setCustomStartDate(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-semibold text-slate-900"
                />
              </div>
              <div className="min-w-0">
                <label className="text-[11px] font-semibold text-slate-600 block mb-1">Data final</label>
                <input
                  type="date"
                  data-testid="finance-filter-end-date"
                  value={customEndDate}
                  onChange={(e) => setCustomEndDate(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-semibold text-slate-900"
                />
              </div>
            </div>
          )}

          {exportFeedback && (
            <div
              className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border ${
                exportFeedback.type === 'ok'
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                  : 'bg-rose-50 border-rose-300 text-rose-900'
              }`}
            >
              {exportFeedback.text}
            </div>
          )}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-xs font-semibold text-rose-900 flex items-center gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* ================================================================= */}
      {/* ABA 1: VISÃO GERAL                                                 */}
      {/* ================================================================= */}
      {activeTab === 'visao_geral' && (
        <div className="space-y-3.5 min-w-0">
          {loading && !report ? (
            <div className="p-8 bg-white rounded-2xl border border-slate-200 text-center text-xs font-semibold text-slate-500">
              Carregando painel financeiro do servidor...
            </div>
          ) : report ? (
            <>
              {/* KPIs principais */}
              <div className="grid grid-cols-1 @2xl:grid-cols-3 gap-3">
                <div className="p-4 bg-white rounded-2xl border border-sky-200 shadow-2xs flex flex-col justify-between gap-2 min-w-0">
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <span className="text-xs font-bold leading-snug text-sky-900 break-words min-w-0">
                      Faturamento Bruto Recebido
                    </span>
                    <DollarSign className="w-4 h-4 text-sky-600 shrink-0 mt-0.5" />
                  </div>
                  <div
                    data-testid="finance-kpi-gross"
                    className="text-2xl font-black font-mono tabular-nums tracking-tight leading-tight text-slate-950 break-words"
                  >
                    {formatBrl(report.totals.grossRevenue)}
                  </div>
                  <div className="flex items-center flex-wrap gap-1.5 text-[11px] text-slate-600 font-medium leading-snug">
                    <ChangeBadge value={report.comparison.grossChangePercent} />
                    <span>vs período anterior</span>
                  </div>
                </div>

                <div className="p-4 bg-white rounded-2xl border border-amber-200 shadow-2xs flex flex-col justify-between gap-2 min-w-0">
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <span className="text-xs font-bold leading-snug text-amber-900 break-words min-w-0">
                      Taxas Estimadas (Operadoras)
                    </span>
                    <Percent className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  </div>
                  <div
                    data-testid="finance-kpi-fees"
                    className="text-2xl font-black font-mono tabular-nums tracking-tight leading-tight text-amber-900 break-words"
                  >
                    {formatBrl(report.totals.estimatedFees)}
                  </div>
                  <p className="text-[11px] text-slate-500 font-medium leading-snug break-words">
                    Cálculo estimado pela taxa de cada pagamento
                  </p>
                </div>

                <div className="p-4 bg-emerald-50 rounded-2xl border-2 border-emerald-300 shadow-2xs flex flex-col justify-between gap-2 min-w-0">
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <span className="text-xs font-bold leading-snug text-emerald-950 break-words min-w-0">
                      Líquido Estimado
                    </span>
                    <TrendingUp className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                  </div>
                  <div
                    data-testid="finance-kpi-net"
                    className="text-2xl font-black font-mono tabular-nums tracking-tight leading-tight text-emerald-950 break-words"
                  >
                    {formatBrl(report.totals.estimatedNetRevenue)}
                  </div>
                  <div className="flex items-center flex-wrap gap-1.5 text-[11px] text-emerald-900 font-medium leading-snug">
                    <ChangeBadge value={report.comparison.netChangePercent} />
                    <span>estimativa líquida</span>
                  </div>
                </div>
              </div>

              {/* Indicador separado: Comissão do PraiaPay (2% sobre produtos) */}
              <div
                data-testid="finance-kpi-praiapay-commission-card"
                className="p-4 bg-indigo-50/70 rounded-2xl border border-indigo-300 shadow-2xs flex flex-col @xl:flex-row @xl:items-center @xl:justify-between gap-3 min-w-0"
              >
                <div className="space-y-1.5 min-w-0">
                  <div className="flex items-start gap-2 min-w-0">
                    <Receipt className="w-4 h-4 text-indigo-700 shrink-0 mt-0.5" />
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
                      <span className="text-xs font-black text-indigo-950 leading-snug">
                        Comissão do PraiaPay
                      </span>
                      <span className="text-[11px] font-semibold text-indigo-800 whitespace-nowrap">
                        · {Number(report.totals.platformCommissionPercentage || 2).toLocaleString('pt-BR', {
                          minimumFractionDigits: 0,
                          maximumFractionDigits: 2,
                        })}% sobre produtos
                      </span>
                    </div>
                  </div>
                  <p className="text-[11px] text-indigo-900/90 font-medium leading-relaxed break-words">
                    Base de cálculo:{' '}
                    <span className="font-mono tabular-nums font-bold text-indigo-950">
                      {formatBrl(report.totals.platformCommissionBaseSubtotal)}
                    </span>{' '}
                    em produtos · separada das taxas das operadoras e dos 10% opcionais de serviço
                  </p>
                </div>
                <div className="flex flex-wrap @xl:flex-col items-baseline @xl:items-end justify-between @xl:justify-start gap-2 @xl:gap-1 shrink-0 pt-2.5 border-t border-indigo-200/80 @xl:pt-0 @xl:border-t-0">
                  <span
                    data-testid="finance-kpi-praiapay-commission"
                    className="text-2xl font-black font-mono tabular-nums tracking-tight leading-tight text-indigo-950 whitespace-nowrap"
                  >
                    {formatBrl(report.totals.platformCommissionAmount)}
                  </span>
                  <div className="flex items-center gap-1.5 text-[11px] text-indigo-900 font-medium">
                    <ChangeBadge value={report.comparison.platformCommissionChangePercent} />
                    <span className="whitespace-nowrap">no período</span>
                  </div>
                </div>
              </div>

              {/* KPIs secundários */}
              <div className="grid grid-cols-1 @xs:grid-cols-2 @3xl:grid-cols-4 gap-2.5">
                <div className="p-3.5 bg-white rounded-xl border border-slate-200 flex flex-col justify-between gap-1.5 min-w-0">
                  <span className="text-[11px] font-semibold leading-snug text-slate-600 break-words">
                    Pagamentos Confirmados
                  </span>
                  <div className="flex items-center flex-wrap gap-1.5">
                    <span
                      data-testid="finance-kpi-count"
                      className="text-lg font-black font-mono tabular-nums leading-tight text-slate-900"
                    >
                      {report.totals.transactionsCount}
                    </span>
                    <ChangeBadge value={report.comparison.transactionsChangePercent} />
                  </div>
                </div>

                <div className="p-3.5 bg-white rounded-xl border border-slate-200 flex flex-col justify-between gap-1.5 min-w-0">
                  <span className="text-[11px] font-semibold leading-snug text-slate-600 break-words">
                    Ticket Médio
                  </span>
                  <span
                    data-testid="finance-kpi-ticket"
                    className="text-lg font-black font-mono tabular-nums leading-tight text-slate-900 break-words"
                  >
                    {formatBrl(report.totals.averageTicket)}
                  </span>
                </div>

                <div className="p-3.5 bg-white rounded-xl border border-amber-200 flex flex-col justify-between gap-1.5 min-w-0">
                  <span className="text-[11px] font-semibold leading-snug text-amber-800 break-words">
                    Pendentes ({report.totals.pendingCount})
                  </span>
                  <span className="text-base font-black font-mono tabular-nums leading-tight text-amber-900 break-words">
                    {formatBrl(report.totals.pendingAmount)}
                  </span>
                </div>

                <div className="p-3.5 bg-white rounded-xl border border-rose-200 flex flex-col justify-between gap-1.5 min-w-0">
                  <span className="text-[11px] font-semibold leading-snug text-rose-800 break-words">
                    Canc. / Est. ({report.totals.cancelledCount}/{report.totals.refundedCount})
                  </span>
                  <span className="text-base font-black font-mono tabular-nums leading-tight text-rose-900 break-words">
                    {formatBrl(report.totals.cancelledAmount + report.totals.refundedAmount)}
                  </span>
                </div>
              </div>

              {/* Gráficos */}
              <div className="grid grid-cols-1 @3xl:grid-cols-2 gap-3">
                <div className="p-4 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-3 min-w-0">
                  <h3 className="text-sm font-black text-slate-900 leading-snug">
                    Evolução do Faturamento
                  </h3>
                  <RevenueEvolutionChart data={report.dailySeries} />
                </div>

                <div className="p-4 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-3 min-w-0">
                  <h3 className="text-sm font-black text-slate-900 leading-snug">
                    Participação por Modalidade
                  </h3>
                  <ModalityShareDonut
                    items={report.byModality}
                    totalGross={report.totals.grossRevenue}
                  />
                </div>
              </div>

              {/* Cards independentes das 4 modalidades */}
              <div className="grid grid-cols-1 @lg:grid-cols-2 @4xl:grid-cols-4 gap-2.5">
                {report.byModality.map((m) => {
                  const meta = MODALITY_META[m.modality];
                  return (
                    <div
                      key={m.modality}
                      data-testid={`finance-modality-card-${m.modality}`}
                      className={`p-3.5 bg-white rounded-2xl border ${meta.borderClass} shadow-2xs flex flex-col gap-2.5 min-w-0`}
                    >
                      <div className="flex items-start justify-between gap-2 flex-wrap min-w-0">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${meta.iconBg}`}>
                            <ModalityIcon modality={m.modality} className="w-4 h-4" />
                          </div>
                          <div className="min-w-0">
                            <h4 className="text-xs font-black text-slate-900 leading-snug break-words">
                              {m.label}
                            </h4>
                            <span className="text-[11px] text-slate-500 font-medium tabular-nums block leading-tight">
                              {m.confirmedCount} pgto(s) · {m.sharePercent.toFixed(1).replace('.', ',')}%
                            </span>
                          </div>
                        </div>
                        <span className={`text-[10px] font-mono tabular-nums font-bold px-2 py-0.5 rounded-md whitespace-nowrap shrink-0 ${meta.badgeBg} ${meta.badgeText}`}>
                          Taxa {formatPct(m.configuredFeePercentage)}
                        </span>
                      </div>

                      <div className="space-y-1.5 text-xs pt-2 border-t border-slate-100">
                        <div className="flex items-baseline justify-between gap-2 min-w-0">
                          <span className="text-slate-600">Bruto</span>
                          <span className="font-mono tabular-nums font-bold text-slate-900 whitespace-nowrap">
                            {formatBrl(m.grossAmount)}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-2 min-w-0">
                          <span className="text-slate-600">Taxa est.</span>
                          <span className="font-mono tabular-nums font-bold text-amber-800 whitespace-nowrap">
                            - {formatBrl(m.feeAmount)}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-2 pt-1.5 border-t border-slate-100 min-w-0">
                          <span className="font-bold text-emerald-900">Líquido est.</span>
                          <span className="font-mono tabular-nums font-black text-emerald-800 whitespace-nowrap">
                            {formatBrl(m.netAmount)}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Aviso de estimativa e independência financeira */}
              <div className="p-3.5 bg-sky-50 rounded-2xl border border-sky-200 text-[11px] text-sky-950 space-y-1 min-w-0">
                <div className="flex items-start gap-2 font-bold leading-snug">
                  <Info className="w-3.5 h-3.5 text-sky-700 shrink-0 mt-0.5" />
                  <span>Valores líquidos são estimativas gerenciais</span>
                </div>
                <p className="text-sky-900 leading-relaxed break-words">
                  A liquidação efetiva depende das operadoras e instituições financeiras.{' '}
                  {report.totals.platformCommissionNote} {report.totals.serviceFeeNote}
                </p>
              </div>
            </>
          ) : null}
        </div>
      )}

      {/* ================================================================= */}
      {/* ABA 2: RELATÓRIOS FINANCEIROS                                      */}
      {/* ================================================================= */}
      {activeTab === 'relatorios' && report && (
        <div className="space-y-3">
          {/* Relatório Geral + Comparativo entre períodos */}
          <div className="p-3.5 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-2.5">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <h3 className="text-xs font-black text-slate-900">Comparativo entre Períodos</h3>
              <span className="text-[10px] font-mono text-slate-500">
                Anterior: {formatFullIsoDate(report.comparison.previousStartDate)} – {formatFullIsoDate(report.comparison.previousEndDate)}
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-[11px] border-collapse">
                <thead>
                  <tr className="bg-slate-100 text-slate-700 text-left">
                    <th className="p-2 font-bold rounded-tl-lg">Indicador</th>
                    <th className="p-2 font-bold text-right">Período Atual</th>
                    <th className="p-2 font-bold text-right">Período Anterior</th>
                    <th className="p-2 font-bold text-right rounded-tr-lg">Variação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  <tr>
                    <td className="p-2 font-semibold text-slate-800">Faturamento Bruto</td>
                    <td className="p-2 font-mono font-bold text-right">{formatBrl(report.totals.grossRevenue)}</td>
                    <td className="p-2 font-mono text-right text-slate-600">{formatBrl(report.comparison.previousGrossAmount)}</td>
                    <td className="p-2 text-right"><ChangeBadge value={report.comparison.grossChangePercent} /></td>
                  </tr>
                  <tr>
                    <td className="p-2 font-semibold text-slate-800">Taxas Estimadas</td>
                    <td className="p-2 font-mono font-bold text-right text-amber-800">{formatBrl(report.totals.estimatedFees)}</td>
                    <td className="p-2 font-mono text-right text-slate-600">{formatBrl(report.comparison.previousFeeAmount)}</td>
                    <td className="p-2 text-right text-slate-400">—</td>
                  </tr>
                  <tr>
                    <td className="p-2 font-semibold text-slate-800">Líquido Estimado</td>
                    <td className="p-2 font-mono font-bold text-right text-emerald-800">{formatBrl(report.totals.estimatedNetRevenue)}</td>
                    <td className="p-2 font-mono text-right text-slate-600">{formatBrl(report.comparison.previousNetAmount)}</td>
                    <td className="p-2 text-right"><ChangeBadge value={report.comparison.netChangePercent} /></td>
                  </tr>
                  <tr data-testid="finance-report-praiapay-commission" className="bg-indigo-50/60">
                    <td className="p-2 font-bold text-indigo-950">
                      Comissão do PraiaPay (
                      {Number(report.totals.platformCommissionPercentage || 2).toLocaleString('pt-BR', {
                        minimumFractionDigits: 0,
                        maximumFractionDigits: 2,
                      })}% sobre produtos)
                    </td>
                    <td className="p-2 font-mono font-black text-right text-indigo-950">
                      {formatBrl(report.totals.platformCommissionAmount)}
                    </td>
                    <td className="p-2 font-mono text-right text-slate-600">
                      {formatBrl(report.comparison.previousPlatformCommissionAmount)}
                    </td>
                    <td className="p-2 text-right">
                      <ChangeBadge value={report.comparison.platformCommissionChangePercent} />
                    </td>
                  </tr>
                  <tr>
                    <td className="p-2 font-semibold text-slate-800">Qtd. de Transações</td>
                    <td className="p-2 font-mono font-bold text-right">{report.totals.transactionsCount}</td>
                    <td className="p-2 font-mono text-right text-slate-600">{report.comparison.previousTransactionsCount}</td>
                    <td className="p-2 text-right"><ChangeBadge value={report.comparison.transactionsChangePercent} /></td>
                  </tr>
                  <tr>
                    <td className="p-2 font-semibold text-slate-800">Ticket Médio</td>
                    <td className="p-2 font-mono font-bold text-right">{formatBrl(report.totals.averageTicket)}</td>
                    <td className="p-2 font-mono text-right text-slate-600">{formatBrl(report.comparison.previousAverageTicket)}</td>
                    <td className="p-2 text-right"><ChangeBadge value={report.comparison.ticketChangePercent} /></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Relatório por Modalidade */}
          <div className="p-3.5 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-2.5">
            <h3 className="text-xs font-black text-slate-900">
              Relatório por Modalidade (Valores Brutos, Taxas e Líquidos Estimados)
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full text-[11px] border-collapse min-w-[540px]">
                <thead>
                  <tr className="bg-slate-100 text-slate-700 text-left">
                    <th className="p-2 font-bold rounded-tl-lg">Modalidade</th>
                    <th className="p-2 font-bold text-right">Qtd</th>
                    <th className="p-2 font-bold text-right">Bruto</th>
                    <th className="p-2 font-bold text-right">Taxa Média</th>
                    <th className="p-2 font-bold text-right">Taxas Est.</th>
                    <th className="p-2 font-bold text-right">Líquido Est.</th>
                    <th className="p-2 font-bold text-right rounded-tr-lg">Partic.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {report.byModality.map((m) => (
                    <tr key={m.modality}>
                      <td className="p-2 font-bold text-slate-900">{m.label}</td>
                      <td className="p-2 font-mono text-right">{m.confirmedCount}</td>
                      <td className="p-2 font-mono font-bold text-right">{formatBrl(m.grossAmount)}</td>
                      <td className="p-2 font-mono text-right text-slate-600">{formatPct(m.averageFeePercentage)}</td>
                      <td className="p-2 font-mono text-right text-amber-800">{formatBrl(m.feeAmount)}</td>
                      <td className="p-2 font-mono font-bold text-right text-emerald-800">{formatBrl(m.netAmount)}</td>
                      <td className="p-2 font-mono text-right">{m.sharePercent.toFixed(1).replace('.', ',')}%</td>
                    </tr>
                  ))}
                  <tr className="bg-sky-50 font-black">
                    <td className="p-2 text-slate-950">TOTAL CONSOLIDADO</td>
                    <td className="p-2 font-mono text-right">{report.totals.transactionsCount}</td>
                    <td className="p-2 font-mono text-right">{formatBrl(report.totals.grossRevenue)}</td>
                    <td className="p-2 text-right">—</td>
                    <td className="p-2 font-mono text-right text-amber-900">{formatBrl(report.totals.estimatedFees)}</td>
                    <td className="p-2 font-mono text-right text-emerald-900">{formatBrl(report.totals.estimatedNetRevenue)}</td>
                    <td className="p-2 font-mono text-right">
                      {report.totals.grossRevenue > 0 ? '100,0%' : '0,0%'}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Relatório de Pendentes, Cancelados e Estornados */}
          <div className="p-3.5 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-2.5">
            <h3 className="text-xs font-black text-slate-900">
              Situação por Status (Pendentes, Cancelados e Estornados não entram como recebidos)
            </h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {report.byStatus.map((s) => {
                const badge = getStatusBadge(s.status);
                return (
                  <div key={s.status} className={`p-2.5 rounded-xl border ${badge.className}`}>
                    <div className="flex items-center gap-1 text-[10px] font-black uppercase">
                      {badge.icon}
                      <span>{badge.label}</span>
                    </div>
                    <div className="text-sm font-black font-mono mt-1">{formatBrl(s.grossAmount)}</div>
                    <div className="text-[10px] font-semibold opacity-80">{s.count} registro(s)</div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* ABA 3: HISTÓRICO DETALHADO DE PAGAMENTOS                           */}
      {/* ================================================================= */}
      {activeTab === 'historico' && report && (
        <div className="p-3.5 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h3 className="text-xs font-black text-slate-900">
              Histórico Individual de Pagamentos
            </h3>
            <span className="text-[10px] font-mono font-bold text-slate-500">
              {report.totalTransactionsMatching} registro(s) encontrado(s)
            </span>
          </div>

          {report.transactions.length === 0 ? (
            <div className="p-6 text-center rounded-xl bg-slate-50 border border-dashed border-slate-300 text-xs text-slate-600">
              <Receipt className="w-7 h-7 text-slate-400 mx-auto mb-1.5" />
              <p className="font-bold text-slate-800">Nenhum pagamento encontrado</p>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Ajuste os filtros de período, modalidade, status ou comanda.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {report.transactions.map((tx) => {
                const modMeta = MODALITY_META[tx.modality];
                const stBadge = getStatusBadge(tx.status);
                return (
                  <button
                    key={tx.id}
                    type="button"
                    data-testid={`finance-tx-row-${tx.id}`}
                    onClick={() => {
                      setSelectedTx(tx);
                      setTxActionError(null);
                      setStatusReason('');
                    }}
                    className="w-full text-left p-3 rounded-xl bg-slate-50 hover:bg-sky-50/60 border border-slate-200 hover:border-sky-300 transition-all cursor-pointer space-y-1.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-xs font-black text-slate-950 font-mono">
                            GS #{tx.umbrellaNumber}
                          </span>
                          <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold ${modMeta.badgeBg} ${modMeta.badgeText}`}>
                            <ModalityIcon modality={tx.modality} className="w-2.5 h-2.5" />
                            {modMeta.label}
                          </span>
                          <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold border ${stBadge.className}`}>
                            {stBadge.icon}
                            {stBadge.label}
                          </span>
                        </div>
                        <p className="text-[10px] text-slate-500 font-semibold mt-0.5 truncate">
                          {formatTimestampPtBr(tx.createdAt)} · {tx.customerName || 'Cliente'}
                        </p>
                      </div>

                      <div className="text-right shrink-0">
                        <div className="text-xs font-black font-mono text-slate-950">
                          {formatBrl(tx.grossAmount)}
                        </div>
                        <div className="text-[10px] font-mono font-bold text-emerald-800">
                          Líq. est. {formatBrl(tx.netAmount)}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between text-[10px] text-slate-500 pt-1 border-t border-slate-200/70 gap-2 flex-wrap">
                      <span className="font-mono">
                        Taxa aplicada: <strong>{formatPct(tx.feePercentage)}</strong> ({formatBrl(tx.feeAmount)})
                      </span>
                      <span className="font-mono truncate max-w-[160px]">
                        ID: {tx.transactionRef || tx.id}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* ABA 4: CONFIGURAR TAXAS DE PAGAMENTO                               */}
      {/* ================================================================= */}
      {activeTab === 'taxas' && (
        <div className="space-y-3">
          <form
            onSubmit={handleSaveRates}
            data-testid="finance-rates-form"
            className="p-3.5 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-3"
          >
            <div>
              <h3 className="text-sm font-black text-slate-950">Configurar Taxas de Pagamento</h3>
              <p className="text-[11px] text-slate-600 mt-0.5">
                Percentuais individuais deste quiosque aplicados automaticamente nos próximos fechamentos.
                Alterações não afetam pagamentos já registrados.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {(['credito', 'debito', 'pix', 'dinheiro'] as PosPaymentModality[]).map((mod) => {
                const meta = MODALITY_META[mod];
                const previewPct = Number(String(rateInputs[mod] || '0').replace(',', '.'));
                const safePct = Number.isFinite(previewPct) && previewPct >= 0 && previewPct <= 100 ? previewPct : 0;
                const sampleFee = Math.round(10000 * (safePct / 100)) / 100;
                const sampleNet = Math.max(0, 100 - sampleFee);
                return (
                  <div
                    key={mod}
                    className={`p-3 rounded-xl border ${meta.borderClass} bg-slate-50/70 space-y-2`}
                  >
                    <div className="flex items-center justify-between">
                      <label
                        htmlFor={`rate-${mod}`}
                        className="text-xs font-black text-slate-900 flex items-center gap-1.5"
                      >
                        <ModalityIcon modality={mod} className="w-3.5 h-3.5" />
                        <span>Taxa de {meta.label}</span>
                      </label>
                      {mod === 'dinheiro' && (
                        <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-900">
                          Padrão 0%
                        </span>
                      )}
                    </div>

                    <div className="relative">
                      <input
                        id={`rate-${mod}`}
                        type="text"
                        inputMode="decimal"
                        data-testid={`finance-rate-input-${mod}`}
                        value={rateInputs[mod]}
                        onChange={(e) => {
                          setRateInputs((prev) => ({ ...prev, [mod]: e.target.value }));
                          if (ratesFeedback) setRatesFeedback(null);
                        }}
                        placeholder="0,00"
                        className="w-full min-h-[42px] pl-3 pr-8 py-2 rounded-xl bg-white border border-slate-300 font-mono text-sm font-black text-slate-950 focus:outline-none focus:border-sky-600"
                      />
                      <span className="absolute right-3 top-2.5 text-sm font-black text-slate-500">%</span>
                    </div>

                    <p className="text-[10px] text-slate-600 font-mono">
                      Ex. R$ 100,00 → Taxa {formatBrl(sampleFee)} · Líq. est. {formatBrl(sampleNet)}
                    </p>
                  </div>
                );
              })}
            </div>

            {ratesFeedback && (
              <div
                data-testid="finance-rates-feedback"
                role="status"
                className={`p-2.5 rounded-xl text-xs font-bold border ${
                  ratesFeedback.type === 'ok'
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                    : 'bg-rose-50 border-rose-300 text-rose-900'
                }`}
              >
                {ratesFeedback.text}
              </div>
            )}

            <button
              type="submit"
              data-testid="finance-save-rates-btn"
              disabled={savingRates}
              className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Save className="w-4 h-4" />
              <span>{savingRates ? 'Salvando taxas...' : 'Salvar Taxas de Pagamento'}</span>
            </button>
          </form>

          {/* Aviso de separação das taxas */}
          <div className="p-3 bg-amber-50 rounded-2xl border border-amber-200 text-[11px] text-amber-950 space-y-1">
            <p className="font-bold">Regras independentes do PraiaPay:</p>
            <p>
              As taxas acima referem-se apenas às operadoras de pagamento (ou controle gerencial para dinheiro).
              Elas não alteram a <strong>comissão de 2% do PraiaPay</strong> sobre os produtos nem a{' '}
              <strong>taxa opcional de serviço de 10%</strong> do cliente.
            </p>
          </div>

          {/* Histórico de alterações de taxas */}
          <div className="p-3.5 bg-white rounded-2xl border border-slate-200 shadow-2xs space-y-2">
            <h4 className="text-xs font-black text-slate-900">Histórico de Alterações de Taxas</h4>
            {rateHistory.length === 0 ? (
              <p className="text-[11px] text-slate-500">Nenhuma alteração registrada ainda.</p>
            ) : (
              <div className="space-y-1.5 max-h-56 overflow-y-auto no-scrollbar">
                {rateHistory.map((h) => (
                  <div
                    key={h.id}
                    className="p-2 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between gap-2 text-[11px]"
                  >
                    <div>
                      <span className="font-bold text-slate-900">{MODALITY_META[h.modality].label}</span>
                      <span className="text-slate-500 ml-1.5 font-mono">
                        {formatPct(h.previousFeePercentage)} → <strong>{formatPct(h.newFeePercentage)}</strong>
                      </span>
                    </div>
                    <span className="text-[10px] text-slate-500 font-mono shrink-0">
                      {formatTimestampPtBr(h.createdAt)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Modal de Detalhes do Pagamento */}
      {selectedTx && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Detalhes do pagamento"
        >
          <div className="w-full max-w-md bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
            <div className="p-3.5 bg-slate-900 text-white flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-sm font-black">Detalhes do Pagamento</h3>
                <p className="text-[10px] text-slate-300 font-mono">GS #{selectedTx.umbrellaNumber} · {selectedTx.receiptId}</p>
              </div>
              <button
                type="button"
                aria-label="Fechar detalhes"
                onClick={() => setSelectedTx(null)}
                className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 space-y-3 overflow-y-auto text-xs">
              <div className="flex items-center justify-between">
                <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold ${MODALITY_META[selectedTx.modality].badgeBg} ${MODALITY_META[selectedTx.modality].badgeText}`}>
                  <ModalityIcon modality={selectedTx.modality} className="w-3.5 h-3.5" />
                  {MODALITY_META[selectedTx.modality].label}
                </span>
                {(() => {
                  const badge = getStatusBadge(selectedTx.status);
                  return (
                    <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-bold border ${badge.className}`}>
                      {badge.icon}
                      {badge.label}
                    </span>
                  );
                })()}
              </div>

              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-slate-600">Data e horário</span>
                  <span className="font-mono font-bold text-slate-900">{formatTimestampPtBr(selectedTx.createdAt)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600">Cliente</span>
                  <span className="font-bold text-slate-900">{selectedTx.customerName || 'Cliente'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600">ID Transação</span>
                  <span className="font-mono font-semibold text-slate-800 truncate max-w-[190px]">
                    {selectedTx.transactionRef || selectedTx.id}
                  </span>
                </div>
                {selectedTx.closedByAttendantName && (
                  <div className="flex justify-between">
                    <span className="text-slate-600">Encerrado por</span>
                    <span className="font-semibold text-slate-900">{selectedTx.closedByAttendantName}</span>
                  </div>
                )}
              </div>

              <div className="p-3 rounded-xl bg-emerald-50/60 border border-emerald-200 space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-slate-700 font-semibold">Valor Bruto</span>
                  <span className="font-mono font-black text-slate-950">{formatBrl(selectedTx.grossAmount)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-700 font-semibold">Taxa aplicada (histórica)</span>
                  <span className="font-mono font-bold text-amber-800">{formatPct(selectedTx.feePercentage)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-700 font-semibold">Valor da taxa estimada</span>
                  <span className="font-mono font-bold text-amber-800">- {formatBrl(selectedTx.feeAmount)}</span>
                </div>
                <div className="flex justify-between pt-1.5 border-t border-emerald-200">
                  <span className="font-black text-emerald-950">Valor líquido estimado</span>
                  <span className="font-mono font-black text-emerald-800 text-sm">{formatBrl(selectedTx.netAmount)}</span>
                </div>
              </div>

              {selectedTx.statusReason && (
                <div className="p-2.5 rounded-xl bg-slate-100 border border-slate-300 text-[11px] text-slate-800">
                  <strong>Motivo registrado:</strong> {selectedTx.statusReason}
                  {selectedTx.statusUpdatedBy ? ` (${selectedTx.statusUpdatedBy})` : ''}
                </div>
              )}

              {/* Ações de transição de status (preservam histórico original) */}
              {(selectedTx.status === 'pendente' || selectedTx.status === 'confirmado') && (
                <div className="p-3 rounded-xl bg-white border border-slate-200 space-y-2">
                  <label className="text-[10px] font-bold uppercase text-slate-600 block">
                    Motivo (opcional para auditoria)
                  </label>
                  <input
                    type="text"
                    value={statusReason}
                    onChange={(e) => setStatusReason(e.target.value)}
                    placeholder="Ex: Estorno solicitado pelo cliente"
                    className="w-full px-2.5 py-2 rounded-lg bg-slate-50 border border-slate-300 text-xs"
                  />
                  {txActionError && (
                    <p className="text-[11px] font-bold text-rose-800">{txActionError}</p>
                  )}
                  <div className="flex gap-2">
                    {selectedTx.status === 'pendente' && (
                      <>
                        <button
                          type="button"
                          disabled={updatingStatus}
                          onClick={() => void handleUpdateTransactionStatus('confirmado')}
                          className="flex-1 min-h-[38px] rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                        >
                          Confirmar
                        </button>
                        <button
                          type="button"
                          disabled={updatingStatus}
                          onClick={() => void handleUpdateTransactionStatus('cancelado')}
                          className="flex-1 min-h-[38px] rounded-lg bg-slate-700 hover:bg-slate-600 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                        >
                          Cancelar
                        </button>
                      </>
                    )}
                    {selectedTx.status === 'confirmado' && (
                      <button
                        type="button"
                        disabled={updatingStatus}
                        onClick={() => void handleUpdateTransactionStatus('estornado')}
                        className="flex-1 min-h-[38px] rounded-lg bg-rose-700 hover:bg-rose-600 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Registrar Estorno (preserva histórico)</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
