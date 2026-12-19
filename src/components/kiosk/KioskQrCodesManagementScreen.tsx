import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  QrCode,
  Download,
  FileArchive,
  Printer,
  RefreshCw,
  Power,
  PowerOff,
  CheckCircle2,
  AlertTriangle,
  Search,
  Eye,
  X,
  KeyRound,
  ShieldCheck,
  Umbrella,
} from 'lucide-react';
import { KioskProfile, UmbrellaSession } from '../../data/kiosksData';
import { operationsApiClient } from '../../services/operationsApiClient';
import {
  buildQrPngFilename,
  buildQrZipFilename,
  buildUmbrellaQrScanUrl,
  buildZipArchive,
  dataUrlToUint8Array,
  generateQrCodePngDataUrl,
  renderPrintableBadgePngDataUrl,
  triggerUint8ArrayDownload,
} from '../../utils/qrCodeExport';

export interface GeneratedQrPreview {
  umbrellaNumber: number;
  umbrellaId: string;
  qrVersion: number;
  qrActive: boolean;
  qrDataUrl: string;
  badgePngDataUrl?: string;
}

export interface RotationNotice {
  umbrellaNumber: number;
  previousVersion: number;
  newVersion: number;
}

interface KioskQrCodesManagementScreenProps {
  activeKiosk: KioskProfile;
  onUpdateKiosk?: (updated: KioskProfile) => void;
  onOpenAccessModal?: () => void;
  initialGeneratedPreviews?: Record<number, GeneratedQrPreview>;
  initialRotationNotices?: Record<number, RotationNotice>;
  initialPrintSheetItems?: GeneratedQrPreview[] | null;
}

type StatusFilter = 'all' | 'active' | 'inactive';

const PRINT_CARDS_PER_PAGE = 4;

export const KioskQrPrintableSheet: React.FC<{
  kioskName: string;
  kioskBeach?: string;
  kioskCity?: string;
  items: GeneratedQrPreview[];
  visibleOnScreen?: boolean;
}> = ({ kioskName, kioskBeach, kioskCity, items, visibleOnScreen = false }) => {
  if (items.length === 0) return null;

  const renderCard = (item: GeneratedQrPreview) => (
    <div
      key={`print-${item.umbrellaNumber}-v${item.qrVersion}`}
      data-testid={`qr-print-card-${item.umbrellaNumber}`}
      className="qr-print-card bg-white border-4 border-slate-950 rounded-2xl p-4 text-center flex flex-col items-center justify-between gap-2 text-slate-950"
    >
      <div className="w-full bg-slate-950 text-white rounded-xl py-2 px-3">
        <span className="text-[9px] font-black uppercase tracking-widest text-sky-300 block">
          PraiaPay · Autoatendimento
        </span>
        <h4 className="text-xs sm:text-sm font-black uppercase tracking-tight truncate">
          {kioskName}
        </h4>
        {(kioskBeach || kioskCity) && (
          <p className="text-[10px] text-slate-300 truncate">
            {[kioskBeach, kioskCity].filter(Boolean).join(' · ')}
          </p>
        )}
      </div>

      <div className="p-2 bg-white border-2 border-slate-950 rounded-xl">
        <img
          src={item.qrDataUrl}
          alt={`QR Code do Guarda-Sol #${item.umbrellaNumber} do quiosque ${kioskName}`}
          decoding="sync"
          className="w-40 h-40 object-contain block"
        />
      </div>

      <div className="space-y-0.5">
        <div className="text-xl font-black font-mono tabular-nums tracking-tight text-slate-950">
          GUARDA-SOL #{item.umbrellaNumber}
        </div>
        <p className="text-[10px] font-bold text-slate-700">
          Aponte a câmera para abrir sua comanda
        </p>
        <span className="text-[9px] font-mono font-bold text-slate-500 block">
          Versão v{item.qrVersion}
        </span>
      </div>
    </div>
  );

  if (visibleOnScreen) {
    return (
      <div
        data-testid="qr-print-preview-sheet"
        className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-white p-3 rounded-2xl border border-slate-200"
      >
        {items.map((item) => renderCard(item))}
      </div>
    );
  }

  const pages: GeneratedQrPreview[][] = [];
  for (let i = 0; i < items.length; i += PRINT_CARDS_PER_PAGE) {
    pages.push(items.slice(i, i + PRINT_CARDS_PER_PAGE));
  }

  return (
    <div
      id="praiapay-qr-print-sheet"
      data-testid="qr-print-sheet"
      className="hidden print:block bg-white text-slate-950"
    >
      {pages.map((pageItems, pageIndex) => (
        <div
          key={`print-page-${pageIndex + 1}`}
          data-testid={`qr-print-page-${pageIndex + 1}`}
          className={`qr-print-page grid grid-cols-2 gap-4 bg-white ${
            pageIndex < pages.length - 1 ? 'qr-print-page-break' : ''
          }`}
        >
          {pageItems.map((item) => renderCard(item))}
        </div>
      ))}
    </div>
  );
};

export const KioskQrCodesManagementScreen: React.FC<KioskQrCodesManagementScreenProps> = ({
  activeKiosk,
  onUpdateKiosk,
  onOpenAccessModal,
  initialGeneratedPreviews,
  initialRotationNotices,
  initialPrintSheetItems = null,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');

  const [generatedByUmbrella, setGeneratedByUmbrella] = useState<
    Record<number, GeneratedQrPreview>
  >(() => initialGeneratedPreviews || {});
  const [rotationNotices, setRotationNotices] = useState<Record<number, RotationNotice>>(
    () => initialRotationNotices || {}
  );

  const [loadingUmbrella, setLoadingUmbrella] = useState<number | null>(null);
  const [actionLoadingUmbrella, setActionLoadingUmbrella] = useState<number | null>(null);
  const [confirmRotateUmbrella, setConfirmRotateUmbrella] = useState<number | null>(null);
  const [batchLoading, setBatchLoading] = useState<'zip' | 'print' | null>(null);
  const [batchProgress, setBatchProgress] = useState<string | null>(null);

  const [previewModalUmbrella, setPreviewModalUmbrella] = useState<number | null>(null);
  const [printSheetItems, setPrintSheetItems] = useState<GeneratedQrPreview[] | null>(
    initialPrintSheetItems
  );
  const [showPrintPreviewModal, setShowPrintPreviewModal] = useState(false);

  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error' | 'warning';
    message: string;
  } | null>(null);

  const umbrellas = useMemo(() => {
    return [...(activeKiosk?.umbrellas ?? [])].sort(
      (a, b) => a.umbrellaNumber - b.umbrellaNumber
    );
  }, [activeKiosk?.umbrellas]);

  const activeCount = useMemo(
    () => umbrellas.filter((u) => u.qrActive !== false).length,
    [umbrellas]
  );
  const inactiveCount = umbrellas.length - activeCount;

  const filteredUmbrellas = useMemo(() => {
    const cleanQuery = searchTerm.trim().replace(/^#/, '');
    return umbrellas.filter((u) => {
      const isActive = u.qrActive !== false;
      if (statusFilter === 'active' && !isActive) return false;
      if (statusFilter === 'inactive' && isActive) return false;
      if (cleanQuery && !String(u.umbrellaNumber).includes(cleanQuery)) return false;
      return true;
    });
  }, [umbrellas, searchTerm, statusFilter]);

  const [isLoadingUmbrellas, setIsLoadingUmbrellas] = useState(false);

  const hasOperatorSession =
    typeof window === 'undefined'
      ? false
      : Boolean(operationsApiClient.getOperatorToken(activeKiosk.id));

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      !hasOperatorSession ||
      umbrellas.length > 0 ||
      (activeKiosk.totalUmbrellas || 0) <= 0
    ) {
      return;
    }

    let cancelled = false;
    setIsLoadingUmbrellas(true);
    operationsApiClient
      .getUmbrellas(activeKiosk.id)
      .then((res) => {
        if (cancelled) return;
        if (res.success && Array.isArray(res.data) && res.data.length > 0 && onUpdateKiosk) {
          onUpdateKiosk({
            ...activeKiosk,
            umbrellas: res.data,
          });
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingUmbrellas(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeKiosk.id, activeKiosk.totalUmbrellas, hasOperatorSession, umbrellas.length]);

  const patchLocalUmbrellaSecurity = (
    umbrellaNumber: number,
    patch: Partial<UmbrellaSession>
  ) => {
    if (!onUpdateKiosk) return;
    const nextUmbrellas = (activeKiosk.umbrellas ?? []).map((u) =>
      u.umbrellaNumber === umbrellaNumber ? { ...u, ...patch } : u
    );
    onUpdateKiosk({
      ...activeKiosk,
      umbrellas: nextUmbrellas,
    });
  };

  const generateForUmbrella = async (
    umbrella: UmbrellaSession,
    forceRefresh = false
  ): Promise<GeneratedQrPreview | null> => {
    const num = umbrella.umbrellaNumber;
    const currentVersion = umbrella.qrVersion ?? 1;
    const existing = generatedByUmbrella[num];

    if (
      !forceRefresh &&
      existing &&
      existing.qrVersion === currentVersion &&
      existing.qrActive &&
      umbrella.qrActive !== false
    ) {
      return existing;
    }

    const res = await operationsApiClient.getUmbrellaQrToken(activeKiosk.id, num);
    if (!res.success || !res.data) {
      if (res.statusCode === 403 && res.mustChangePassword) {
        operationsApiClient.notifyMandatorySecurityRequirement(activeKiosk.id, {
          mustChangePassword: true,
        });
      } else if (res.statusCode === 403 && res.mustChangePin) {
        operationsApiClient.notifyMandatorySecurityRequirement(activeKiosk.id, {
          mustChangePin: true,
        });
      }
      setFeedback({
        type: 'error',
        message:
          res.errorMessage ||
          `Não foi possível gerar o QR Code do Guarda-Sol #${num}.`,
      });
      return null;
    }

    const scanUrl = buildUmbrellaQrScanUrl(
      typeof window !== 'undefined' ? window.location.origin : undefined,
      res.data.token
    );
    const qrDataUrl = await generateQrCodePngDataUrl(scanUrl, 512);
    const badgePngDataUrl = await renderPrintableBadgePngDataUrl({
      kioskName: activeKiosk.name,
      kioskBeach: activeKiosk.beach,
      kioskCity: activeKiosk.city,
      umbrellaNumber: num,
      qrVersion: res.data.qrVersion,
      qrDataUrl,
    });

    const preview: GeneratedQrPreview = {
      umbrellaNumber: num,
      umbrellaId: res.data.umbrellaId,
      qrVersion: res.data.qrVersion,
      qrActive: res.data.qrActive,
      qrDataUrl,
      badgePngDataUrl,
    };

    setGeneratedByUmbrella((prev) => ({ ...prev, [num]: preview }));
    return preview;
  };

  const handleOpenPreview = async (umbrella: UmbrellaSession) => {
    setFeedback(null);
    setConfirmRotateUmbrella(null);
    if (umbrella.qrActive === false) {
      setPreviewModalUmbrella(umbrella.umbrellaNumber);
      return;
    }

    setLoadingUmbrella(umbrella.umbrellaNumber);
    const generated = await generateForUmbrella(umbrella);
    setLoadingUmbrella(null);
    if (generated) {
      setPreviewModalUmbrella(umbrella.umbrellaNumber);
    }
  };

  const handleDownloadSinglePng = async (umbrella: UmbrellaSession) => {
    setFeedback(null);
    if (umbrella.qrActive === false) {
      setFeedback({
        type: 'warning',
        message: `Guarda-Sol #${umbrella.umbrellaNumber} está desativado. Reative antes de baixar o PNG.`,
      });
      return;
    }

    setLoadingUmbrella(umbrella.umbrellaNumber);
    const generated = await generateForUmbrella(umbrella);
    setLoadingUmbrella(null);
    if (!generated) return;

    const pngBytes = dataUrlToUint8Array(generated.badgePngDataUrl || generated.qrDataUrl);
    const filename = buildQrPngFilename(
      activeKiosk.name,
      generated.umbrellaNumber,
      generated.qrVersion
    );
    triggerUint8ArrayDownload(pngBytes, filename, 'image/png');
    setFeedback({
      type: 'success',
      message: `PNG do Guarda-Sol #${generated.umbrellaNumber} (v${generated.qrVersion}) baixado com sucesso.`,
    });
  };

  const handlePrintSingle = async (umbrella: UmbrellaSession) => {
    setFeedback(null);
    if (umbrella.qrActive === false) {
      setFeedback({
        type: 'warning',
        message: `Guarda-Sol #${umbrella.umbrellaNumber} está desativado. Reative antes de imprimir.`,
      });
      return;
    }

    setLoadingUmbrella(umbrella.umbrellaNumber);
    const generated = await generateForUmbrella(umbrella);
    setLoadingUmbrella(null);
    if (!generated) return;

    setPrintSheetItems([generated]);
    setShowPrintPreviewModal(true);
    setTimeout(() => {
      if (typeof window !== 'undefined' && typeof window.print === 'function') {
        try {
          window.print();
        } catch {}
      }
    }, 150);
  };

  const handleDownloadAllZip = async () => {
    setFeedback(null);
    const activeUmbrellas = umbrellas.filter((u) => u.qrActive !== false);
    if (activeUmbrellas.length === 0) {
      setFeedback({
        type: 'warning',
        message: 'Nenhum guarda-sol ativo disponível para gerar o arquivo ZIP.',
      });
      return;
    }

    setBatchLoading('zip');
    const entries: Array<{ name: string; data: Uint8Array }> = [];
    let failedCount = 0;

    for (let i = 0; i < activeUmbrellas.length; i++) {
      const u = activeUmbrellas[i];
      setBatchProgress(`Gerando QR ${i + 1} de ${activeUmbrellas.length}...`);
      const generated = await generateForUmbrella(u);
      if (generated) {
        entries.push({
          name: buildQrPngFilename(activeKiosk.name, generated.umbrellaNumber, generated.qrVersion),
          data: dataUrlToUint8Array(generated.badgePngDataUrl || generated.qrDataUrl),
        });
      } else {
        failedCount++;
      }
    }

    setBatchLoading(null);
    setBatchProgress(null);

    if (entries.length === 0) {
      setFeedback({
        type: 'error',
        message: 'Não foi possível gerar os QR Codes para o arquivo ZIP.',
      });
      return;
    }

    const zipBytes = buildZipArchive(entries);
    const zipFilename = buildQrZipFilename(activeKiosk.name);
    triggerUint8ArrayDownload(zipBytes, zipFilename, 'application/zip');

    const skippedInactive = umbrellas.length - activeUmbrellas.length;
    const notes: string[] = [];
    if (skippedInactive > 0) notes.push(`${skippedInactive} desativado(s) ignorado(s)`);
    if (failedCount > 0) notes.push(`${failedCount} com falha`);

    setFeedback({
      type: 'success',
      message: `ZIP "${zipFilename}" baixado com ${entries.length} QR Code(s)${
        notes.length ? ` (${notes.join(', ')})` : ''
      }.`,
    });
  };

  const handlePrintBatch = async () => {
    setFeedback(null);
    const activeUmbrellas = umbrellas.filter((u) => u.qrActive !== false);
    if (activeUmbrellas.length === 0) {
      setFeedback({
        type: 'warning',
        message: 'Nenhum guarda-sol ativo disponível para impressão em lote.',
      });
      return;
    }

    setBatchLoading('print');
    const items: GeneratedQrPreview[] = [];

    for (let i = 0; i < activeUmbrellas.length; i++) {
      const u = activeUmbrellas[i];
      setBatchProgress(`Preparando plaqueta ${i + 1} de ${activeUmbrellas.length}...`);
      const generated = await generateForUmbrella(u);
      if (generated) items.push(generated);
    }

    setBatchLoading(null);
    setBatchProgress(null);

    if (items.length === 0) {
      setFeedback({
        type: 'error',
        message: 'Não foi possível preparar as plaquetas para impressão.',
      });
      return;
    }

    setPrintSheetItems(items);
    setShowPrintPreviewModal(true);
    setTimeout(() => {
      if (typeof window !== 'undefined' && typeof window.print === 'function') {
        try {
          window.print();
        } catch {}
      }
    }, 180);
  };

  const handleToggleActive = async (umbrella: UmbrellaSession) => {
    const num = umbrella.umbrellaNumber;
    const nextActive = umbrella.qrActive === false;
    setFeedback(null);
    setConfirmRotateUmbrella(null);
    setActionLoadingUmbrella(num);

    const res = await operationsApiClient.updateUmbrellaQrSecurity(activeKiosk.id, num, {
      qrActive: nextActive,
    });

    if (!res.success || !res.data) {
      setActionLoadingUmbrella(null);
      setFeedback({
        type: 'error',
        message: res.errorMessage || `Falha ao atualizar status do Guarda-Sol #${num}.`,
      });
      return;
    }

    patchLocalUmbrellaSecurity(num, {
      umbrellaId: res.data.umbrellaId,
      qrActive: res.data.qrActive,
      qrVersion: res.data.qrVersion,
    });

    if (!res.data.qrActive) {
      setGeneratedByUmbrella((prev) => {
        const copy = { ...prev };
        delete copy[num];
        return copy;
      });
      setActionLoadingUmbrella(null);
      setFeedback({
        type: 'warning',
        message: `QR Code do Guarda-Sol #${num} foi desativado e não abre novas comandas.`,
      });
      return;
    }

    if (res.data.token) {
      const scanUrl = buildUmbrellaQrScanUrl(
        typeof window !== 'undefined' ? window.location.origin : undefined,
        res.data.token
      );
      const qrDataUrl = await generateQrCodePngDataUrl(scanUrl, 512);
      const badgePngDataUrl = await renderPrintableBadgePngDataUrl({
        kioskName: activeKiosk.name,
        kioskBeach: activeKiosk.beach,
        kioskCity: activeKiosk.city,
        umbrellaNumber: num,
        qrVersion: res.data.qrVersion,
        qrDataUrl,
      });
      setGeneratedByUmbrella((prev) => ({
        ...prev,
        [num]: {
          umbrellaNumber: num,
          umbrellaId: res.data!.umbrellaId,
          qrVersion: res.data!.qrVersion,
          qrActive: true,
          qrDataUrl,
          badgePngDataUrl,
        },
      }));
    }

    setActionLoadingUmbrella(null);
    setFeedback({
      type: 'success',
      message: `QR Code do Guarda-Sol #${num} reativado (v${res.data.qrVersion}).`,
    });
  };

  const handleRotateQr = async (umbrella: UmbrellaSession) => {
    const num = umbrella.umbrellaNumber;
    const prevVersion = umbrella.qrVersion ?? 1;
    setFeedback(null);
    setActionLoadingUmbrella(num);

    const res = await operationsApiClient.updateUmbrellaQrSecurity(activeKiosk.id, num, {
      rotateVersion: true,
    });

    if (!res.success || !res.data) {
      setActionLoadingUmbrella(null);
      setFeedback({
        type: 'error',
        message: res.errorMessage || `Falha ao rotacionar QR Code do Guarda-Sol #${num}.`,
      });
      return;
    }

    setConfirmRotateUmbrella(null);
    patchLocalUmbrellaSecurity(num, {
      umbrellaId: res.data.umbrellaId,
      qrActive: res.data.qrActive,
      qrVersion: res.data.qrVersion,
    });

    if (res.data.token && res.data.qrActive) {
      const scanUrl = buildUmbrellaQrScanUrl(
        typeof window !== 'undefined' ? window.location.origin : undefined,
        res.data.token
      );
      const qrDataUrl = await generateQrCodePngDataUrl(scanUrl, 512);
      const badgePngDataUrl = await renderPrintableBadgePngDataUrl({
        kioskName: activeKiosk.name,
        kioskBeach: activeKiosk.beach,
        kioskCity: activeKiosk.city,
        umbrellaNumber: num,
        qrVersion: res.data.qrVersion,
        qrDataUrl,
      });
      setGeneratedByUmbrella((prev) => ({
        ...prev,
        [num]: {
          umbrellaNumber: num,
          umbrellaId: res.data!.umbrellaId,
          qrVersion: res.data!.qrVersion,
          qrActive: true,
          qrDataUrl,
          badgePngDataUrl,
        },
      }));
    } else {
      setGeneratedByUmbrella((prev) => {
        const copy = { ...prev };
        delete copy[num];
        return copy;
      });
    }

    setRotationNotices((prev) => ({
      ...prev,
      [num]: {
        umbrellaNumber: num,
        previousVersion: prevVersion,
        newVersion: res.data!.qrVersion,
      },
    }));

    setActionLoadingUmbrella(null);
    setFeedback({
      type: 'warning',
      message: `QR Code do Guarda-Sol #${num} rotacionado para v${res.data.qrVersion}. O QR anterior (v${prevVersion}) não é mais válido.`,
    });
  };

  const modalUmbrella =
    previewModalUmbrella !== null
      ? umbrellas.find((u) => u.umbrellaNumber === previewModalUmbrella) || null
      : null;
  const modalPreview =
    previewModalUmbrella !== null ? generatedByUmbrella[previewModalUmbrella] || null : null;
  const modalRotationNotice =
    previewModalUmbrella !== null ? rotationNotices[previewModalUmbrella] || null : null;

  return (
    <div
      data-testid="kiosk-qr-management-screen"
      className="space-y-3 pb-16 text-slate-950 select-none"
    >
      {/* Cabeçalho / Resumo de Segurança */}
      <div className="bg-white rounded-2xl p-3.5 border border-slate-200 shadow-2xs space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-slate-950 text-sky-400 flex items-center justify-center shrink-0">
              <QrCode className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-black text-slate-950 truncate">
                QR Codes por Guarda-Sol
              </h2>
              <p className="text-[11px] text-slate-600 font-semibold truncate">
                {activeKiosk.name} · Tokens assinados sob demanda
              </p>
            </div>
          </div>

          <span className="text-[10px] font-black px-2 py-1 rounded-lg bg-sky-100 text-sky-900 border border-sky-200 flex items-center gap-1 shrink-0">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>HMAC</span>
          </span>
        </div>

        {/* Métricas de Alto Contraste */}
        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="p-2 rounded-xl bg-slate-100 border border-slate-200">
            <span className="text-[10px] font-bold text-slate-600 block">Cadastrados</span>
            <span
              data-testid="qr-total-count"
              className="text-base font-black font-mono tabular-nums text-slate-950"
            >
              {umbrellas.length}
            </span>
          </div>
          <div className="p-2 rounded-xl bg-emerald-50 border border-emerald-200">
            <span className="text-[10px] font-bold text-emerald-800 block">Ativos</span>
            <span
              data-testid="qr-active-count"
              className="text-base font-black font-mono tabular-nums text-emerald-900"
            >
              {activeCount}
            </span>
          </div>
          <div className="p-2 rounded-xl bg-rose-50 border border-rose-200">
            <span className="text-[10px] font-bold text-rose-800 block">Desativados</span>
            <span
              data-testid="qr-inactive-count"
              className="text-base font-black font-mono tabular-nums text-rose-900"
            >
              {inactiveCount}
            </span>
          </div>
        </div>

        {/* Aviso se sem sessão autenticada quando já houver lista carregada */}
        {!hasOperatorSession && umbrellas.length > 0 && onOpenAccessModal && (
          <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-300 flex items-center justify-between gap-2">
            <div className="text-[11px] text-amber-950 font-semibold leading-snug">
              Autentique como proprietário, gerente ou supervisor para gerar ou rotacionar QR Codes.
            </div>
            <button
              type="button"
              onClick={onOpenAccessModal}
              className="min-h-[34px] px-2.5 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-amber-300 text-[11px] font-black flex items-center gap-1 shrink-0 cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span>Entrar</span>
            </button>
          </div>
        )}

        {/* Ações em Lote (ZIP e Impressão) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <button
            type="button"
            data-testid="qr-batch-zip-btn"
            disabled={batchLoading !== null || activeCount === 0}
            onClick={handleDownloadAllZip}
            className="min-h-[42px] px-3 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
          >
            <FileArchive className="w-4 h-4 text-sky-400 shrink-0" />
            <span>
              {batchLoading === 'zip'
                ? batchProgress || 'Gerando ZIP...'
                : `Baixar Todos em ZIP (${activeCount})`}
            </span>
          </button>

          <button
            type="button"
            data-testid="qr-batch-print-btn"
            disabled={batchLoading !== null || activeCount === 0}
            onClick={handlePrintBatch}
            className="min-h-[42px] px-3 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
          >
            <Printer className="w-4 h-4 shrink-0" />
            <span>
              {batchLoading === 'print'
                ? batchProgress || 'Preparando...'
                : `Imprimir em Lote (${activeCount})`}
            </span>
          </button>
        </div>
      </div>

      {/* Feedback Operacional */}
      {feedback && (
        <div
          data-testid="qr-feedback-banner"
          className={`p-3 rounded-2xl border text-xs font-bold flex items-start justify-between gap-2 ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
              : feedback.type === 'warning'
              ? 'bg-amber-50 border-amber-300 text-amber-950'
              : 'bg-rose-50 border-rose-300 text-rose-950'
          }`}
        >
          <div className="flex items-start gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <span>{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="p-0.5 rounded hover:bg-black/5 cursor-pointer"
            aria-label="Fechar aviso"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Filtros e Busca */}
      {umbrellas.length > 0 && (
        <div className="bg-white rounded-2xl p-3 border border-slate-200 space-y-2">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              inputMode="numeric"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Buscar por número do guarda-sol (ex: 14)"
              className="w-full min-h-[38px] pl-9 pr-3 py-1.5 rounded-xl bg-slate-50 border border-slate-300 text-xs font-bold text-slate-950 focus:outline-none focus:border-slate-950"
            />
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            {(
              [
                { id: 'all', label: `Todos (${umbrellas.length})` },
                { id: 'active', label: `Ativos (${activeCount})` },
                { id: 'inactive', label: `Inativos (${inactiveCount})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                className={`min-h-[34px] px-2 py-1 rounded-xl text-[11px] font-black border cursor-pointer transition-colors ${
                  statusFilter === tab.id
                    ? 'bg-slate-950 text-white border-slate-950'
                    : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Lista de Guarda-Sóis Cadastrados ou Orientação de Autenticação */}
      {umbrellas.length === 0 && !hasOperatorSession ? (
        <div
          data-testid="qr-auth-required-state"
          className="bg-white rounded-2xl p-5 border-2 border-amber-300 text-center space-y-3"
        >
          <div className="w-11 h-11 rounded-2xl bg-amber-100 text-amber-900 flex items-center justify-center mx-auto">
            <KeyRound className="w-5 h-5" />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-black text-slate-950">
              Autenticação necessária para carregar os QR Codes
            </h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              Por segurança, a relação de guarda-sóis e os tokens assinados são liberados somente após entrar como proprietário, gerente ou supervisor.
            </p>
          </div>
          {onOpenAccessModal && (
            <button
              type="button"
              data-testid="qr-auth-login-btn"
              onClick={onOpenAccessModal}
              className="w-full min-h-[42px] px-4 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-amber-300 text-xs font-black inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
            >
              <KeyRound className="w-4 h-4" />
              <span>Entrar para Gerenciar QR Codes</span>
            </button>
          )}
        </div>
      ) : umbrellas.length === 0 && isLoadingUmbrellas ? (
        <div className="bg-white rounded-2xl p-6 border border-slate-200 text-center text-xs font-bold text-slate-600">
          Carregando guarda-sóis do quiosque...
        </div>
      ) : umbrellas.length === 0 ? (
        <div
          data-testid="qr-empty-umbrellas"
          className="bg-white rounded-2xl p-6 border border-slate-200 text-center space-y-2"
        >
          <div className="w-11 h-11 rounded-2xl bg-slate-100 text-slate-600 flex items-center justify-center mx-auto">
            <Umbrella className="w-5 h-5" />
          </div>
          <h3 className="text-sm font-black text-slate-950">Nenhum guarda-sol cadastrado</h3>
          <p className="text-xs text-slate-600 leading-relaxed">
            Configure a quantidade de guarda-sóis em &ldquo;Guarda-Sóis &amp; Mesas&rdquo; antes de gerar os QR Codes individuais.
          </p>
        </div>
      ) : filteredUmbrellas.length === 0 ? (
        <div className="bg-white rounded-2xl p-5 border border-slate-200 text-center text-xs font-bold text-slate-600">
          Nenhum guarda-sol encontrado para o filtro aplicado.
        </div>
      ) : (
        <div className="space-y-2.5" data-testid="qr-umbrellas-list">
          {filteredUmbrellas.map((u) => {
            const num = u.umbrellaNumber;
            const isActive = u.qrActive !== false;
            const qrVersion = u.qrVersion ?? 1;
            const preview = generatedByUmbrella[num];
            const rotNotice = rotationNotices[num];
            const isBusy = loadingUmbrella === num || actionLoadingUmbrella === num;
            const isConfirmingRotate = confirmRotateUmbrella === num;

            return (
              <div
                key={`qr-card-${num}`}
                data-testid={`qr-umbrella-card-${num}`}
                className={`bg-white rounded-2xl p-3 border-2 space-y-2.5 ${
                  isActive ? 'border-slate-200' : 'border-rose-200 bg-rose-50/30'
                }`}
              >
                {/* Linha Superior: Número, Versão, Status */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <div
                      className={`w-10 h-10 rounded-xl flex items-center justify-center font-mono font-black text-sm shrink-0 ${
                        isActive ? 'bg-slate-950 text-white' : 'bg-slate-300 text-slate-700'
                      }`}
                    >
                      #{num}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-black text-slate-950">
                          Guarda-Sol #{num}
                        </span>
                        <span
                          data-testid={`qr-version-badge-${num}`}
                          className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-800 border border-slate-300"
                        >
                          v{qrVersion}
                        </span>
                      </div>
                      {u.umbrellaId && (
                        <span className="text-[10px] font-mono text-slate-500 block truncate">
                          ID: {u.umbrellaId.slice(0, 14)}
                        </span>
                      )}
                    </div>
                  </div>

                  <span
                    data-testid={`qr-status-badge-${num}`}
                    className={`text-[10px] font-black px-2 py-1 rounded-lg border shrink-0 ${
                      isActive
                        ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                        : 'bg-rose-100 text-rose-900 border-rose-300'
                    }`}
                  >
                    {isActive ? 'Ativo' : 'Desativado'}
                  </span>
                </div>

                {/* Alerta explícito após rotação */}
                {rotNotice && (
                  <div
                    data-testid={`qr-rotation-warning-${num}`}
                    className="p-2.5 rounded-xl bg-amber-100 border border-amber-400 text-amber-950 text-[11px] font-bold flex items-start gap-2 leading-snug"
                  >
                    <AlertTriangle className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
                    <span>
                      QR Code rotacionado para v{rotNotice.newVersion}. O QR anterior (v
                      {rotNotice.previousVersion}) não é mais válido — substitua a plaqueta física.
                    </span>
                  </div>
                )}

                {/* Prévia compacta quando já gerado sob demanda */}
                {preview && isActive && (
                  <div className="p-2 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <img
                        src={preview.qrDataUrl}
                        alt={`Prévia QR Guarda-Sol #${num}`}
                        className="w-14 h-14 rounded-lg border border-slate-900 bg-white p-1 shrink-0"
                      />
                      <div className="min-w-0">
                        <span className="text-[11px] font-black text-slate-900 block">
                          QR Pronto (v{preview.qrVersion})
                        </span>
                        <span className="text-[10px] text-slate-600 font-semibold block truncate">
                          {activeKiosk.name} · #{num}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setPreviewModalUmbrella(num)}
                      className="min-h-[34px] px-2.5 py-1 rounded-xl bg-white hover:bg-slate-100 border border-slate-300 text-[11px] font-black text-slate-900 cursor-pointer shrink-0"
                    >
                      Ampliar
                    </button>
                  </div>
                )}

                {/* Confirmação inline de rotação */}
                {isConfirmingRotate && (
                  <div
                    data-testid={`qr-rotate-confirm-${num}`}
                    className="p-2.5 rounded-xl bg-slate-950 text-white text-[11px] space-y-2"
                  >
                    <p className="font-bold leading-snug text-amber-300">
                      Ao rotacionar, o QR atual (v{qrVersion}) será invalidado permanentemente e deixará de funcionar na praia. Confirmar?
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid={`qr-confirm-rotate-btn-${num}`}
                        disabled={isBusy}
                        onClick={() => handleRotateQr(u)}
                        className="flex-1 min-h-[34px] px-2.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-black cursor-pointer"
                      >
                        {isBusy ? 'Rotacionando...' : 'Confirmar Rotação'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRotateUmbrella(null)}
                        className="min-h-[34px] px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold cursor-pointer"
                      >
                        Cancelar
                      </button>
                    </div>
                  </div>
                )}

                {/* Botões de Ação por Guarda-Sol */}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                  <button
                    type="button"
                    data-testid={`qr-view-btn-${num}`}
                    disabled={isBusy || !isActive}
                    onClick={() => handleOpenPreview(u)}
                    className="min-h-[36px] px-2 py-1.5 rounded-xl bg-slate-950 hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed text-white text-[11px] font-black flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Eye className="w-3.5 h-3.5 shrink-0" />
                    <span>{loadingUmbrella === num ? 'Gerando...' : 'Visualizar'}</span>
                  </button>

                  <button
                    type="button"
                    data-testid={`qr-png-btn-${num}`}
                    disabled={isBusy || !isActive}
                    onClick={() => handleDownloadSinglePng(u)}
                    className="min-h-[36px] px-2 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-[11px] font-black flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5 shrink-0" />
                    <span>Baixar PNG</span>
                  </button>

                  <button
                    type="button"
                    data-testid={`qr-print-btn-${num}`}
                    disabled={isBusy || !isActive}
                    onClick={() => handlePrintSingle(u)}
                    className="min-h-[36px] px-2 py-1.5 rounded-xl bg-white hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed border border-slate-300 text-slate-900 text-[11px] font-black flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Printer className="w-3.5 h-3.5 shrink-0" />
                    <span>Imprimir</span>
                  </button>

                  <button
                    type="button"
                    data-testid={`qr-toggle-active-btn-${num}`}
                    disabled={isBusy}
                    onClick={() => handleToggleActive(u)}
                    className={`min-h-[36px] px-2 py-1.5 rounded-xl border text-[11px] font-black flex items-center justify-center gap-1 cursor-pointer ${
                      isActive
                        ? 'bg-rose-50 hover:bg-rose-100 border-rose-300 text-rose-900'
                        : 'bg-emerald-600 hover:bg-emerald-500 border-emerald-700 text-white'
                    }`}
                  >
                    {isActive ? (
                      <>
                        <PowerOff className="w-3.5 h-3.5 shrink-0" />
                        <span>Desativar</span>
                      </>
                    ) : (
                      <>
                        <Power className="w-3.5 h-3.5 shrink-0" />
                        <span>Reativar</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    data-testid={`qr-rotate-btn-${num}`}
                    disabled={isBusy}
                    onClick={() =>
                      setConfirmRotateUmbrella(isConfirmingRotate ? null : num)
                    }
                    className="col-span-2 sm:col-span-2 min-h-[36px] px-2 py-1.5 rounded-xl bg-amber-100 hover:bg-amber-200 border border-amber-400 text-amber-950 text-[11px] font-black flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                    <span>Rotacionar QR (Invalidar Anterior)</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Folha Oficial de Impressão (@media print) renderizada diretamente em document.body via Portal */}
      {printSheetItems &&
        printSheetItems.length > 0 &&
        typeof document !== 'undefined' &&
        document.body &&
        createPortal(
          <KioskQrPrintableSheet
            kioskName={activeKiosk.name}
            kioskBeach={activeKiosk.beach}
            kioskCity={activeKiosk.city}
            items={printSheetItems}
            visibleOnScreen={false}
          />,
          document.body
        )}

      {/* Modal de Visualização Individual do QR Code */}
      {modalUmbrella && (
        <div
          data-testid="qr-preview-modal"
          className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-slate-950/75 backdrop-blur-xs"
        >
          <div className="w-full max-w-sm bg-white rounded-3xl p-4 border-2 border-slate-950 shadow-2xl space-y-3 text-slate-950 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-200 pb-2">
              <div>
                <span className="text-[10px] font-black uppercase tracking-wider text-slate-500 block">
                  Plaqueta Oficial
                </span>
                <h3 className="text-sm font-black text-slate-950">
                  {activeKiosk.name} · Guarda-Sol #{modalUmbrella.umbrellaNumber}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setPreviewModalUmbrella(null)}
                className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center cursor-pointer"
                aria-label="Fechar visualização"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {modalRotationNotice && (
              <div className="p-2.5 rounded-xl bg-amber-100 border border-amber-400 text-amber-950 text-[11px] font-bold flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  Rotacionado para v{modalRotationNotice.newVersion}. O QR Code anterior (v
                  {modalRotationNotice.previousVersion}) não é mais válido.
                </span>
              </div>
            )}

            {modalUmbrella.qrActive === false || !modalPreview ? (
              <div className="p-5 rounded-2xl bg-rose-50 border border-rose-300 text-center space-y-2">
                <PowerOff className="w-8 h-8 text-rose-700 mx-auto" />
                <p className="text-xs font-black text-rose-950">
                  QR Code Desativado
                </p>
                <p className="text-[11px] text-rose-800">
                  Reative este guarda-sol para gerar uma nova imagem de QR Code válida.
                </p>
              </div>
            ) : (
              <div className="p-4 rounded-2xl bg-white border-4 border-slate-950 text-center space-y-2.5">
                <div className="bg-slate-950 text-white rounded-xl py-2 px-3">
                  <span className="text-[9px] font-black uppercase tracking-widest text-sky-300 block">
                    PraiaPay · Autoatendimento
                  </span>
                  <span className="text-xs font-black uppercase block truncate">
                    {activeKiosk.name}
                  </span>
                </div>

                <div className="p-2 bg-white border-2 border-slate-950 rounded-xl inline-block">
                  <img
                    src={modalPreview.qrDataUrl}
                    alt={`QR Code Guarda-Sol #${modalUmbrella.umbrellaNumber}`}
                    className="w-48 h-48 object-contain"
                  />
                </div>

                <div>
                  <span className="text-2xl font-black font-mono tabular-nums text-slate-950 block">
                    GUARDA-SOL #{modalUmbrella.umbrellaNumber}
                  </span>
                  <span className="text-[11px] font-bold text-slate-600 block">
                    Versão v{modalPreview.qrVersion} · Status: Ativo
                  </span>
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={modalUmbrella.qrActive === false}
                onClick={() => handleDownloadSinglePng(modalUmbrella)}
                className="min-h-[40px] px-3 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Download className="w-4 h-4" />
                <span>Baixar PNG</span>
              </button>
              <button
                type="button"
                disabled={modalUmbrella.qrActive === false}
                onClick={() => {
                  setPreviewModalUmbrella(null);
                  handlePrintSingle(modalUmbrella);
                }}
                className="min-h-[40px] px-3 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 disabled:opacity-40 text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Printer className="w-4 h-4" />
                <span>Imprimir</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Pré-visualização de Impressão na Tela (oculto durante impressão) */}
      {showPrintPreviewModal && printSheetItems && (
        <div
          data-testid="qr-print-preview-modal"
          className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-slate-950/80 backdrop-blur-xs print:hidden"
        >
          <div className="w-full max-w-lg bg-slate-100 rounded-3xl p-4 border border-slate-300 shadow-2xl flex flex-col gap-3 max-h-[90vh]">
            <div className="flex items-center justify-between gap-2 shrink-0">
              <div>
                <h3 className="text-sm font-black text-slate-950">
                  Pré-visualização para Impressão ({printSheetItems.length}{' '}
                  {printSheetItems.length === 1 ? 'plaqueta' : 'plaquetas'})
                </h3>
                <p className="text-[11px] text-slate-600 font-semibold">
                  {activeKiosk.name} · Alta legibilidade
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowPrintPreviewModal(false)}
                className="w-8 h-8 rounded-full bg-white border border-slate-300 flex items-center justify-center cursor-pointer"
                aria-label="Fechar pré-visualização de impressão"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto">
              <KioskQrPrintableSheet
                kioskName={activeKiosk.name}
                kioskBeach={activeKiosk.beach}
                kioskCity={activeKiosk.city}
                items={printSheetItems}
                visibleOnScreen
              />
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  if (typeof window !== 'undefined' && typeof window.print === 'function') {
                    window.print();
                  }
                }}
                className="flex-1 min-h-[42px] px-4 py-2 rounded-xl bg-slate-950 hover:bg-slate-800 text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Printer className="w-4 h-4" />
                <span>Imprimir Agora</span>
              </button>
              <button
                type="button"
                onClick={() => setShowPrintPreviewModal(false)}
                className="min-h-[42px] px-4 py-2 rounded-xl bg-white hover:bg-slate-200 border border-slate-300 text-slate-800 text-xs font-bold cursor-pointer"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
