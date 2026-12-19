import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  ExternalLink,
  MoreVertical,
  PlusSquare,
  QrCode,
  RefreshCw,
  Share,
  Smartphone,
  Umbrella as UmbrellaIcon,
} from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';
import {
  buildClientPwaUrlWithContext,
  hasQrEntryContext,
  InstallPlatform,
  QrEntryContext,
} from '../utils/pwaEntryContext';

export interface ClientPwaInstallGateProps {
  kioskName?: string;
  qrContext?: QrEntryContext | null;
  validatedQrLock?: {
    token: string;
    kioskId: string;
    kioskName: string;
    umbrellaId: string;
    umbrellaNumber: number;
    qrVersion: number;
    umbrellaStatus?: 'Livre' | 'Ocupado';
  } | null;
  qrValidationError?: string | null;
  isValidatingQrToken?: boolean;
  deviceModeOverride?: InstallPlatform;
}

export const ClientPwaInstallGate: React.FC<ClientPwaInstallGateProps> = ({
  kioskName,
  qrContext,
  validatedQrLock = null,
  qrValidationError = null,
  isValidatingQrToken = false,
  deviceModeOverride,
}) => {
  const {
    platform: detectedPlatform,
    isInstallable,
    install,
  } = usePWAInstall();

  const platform = deviceModeOverride || detectedPlatform;
  const [installing, setInstalling] = useState(false);
  const [installFeedback, setInstallFeedback] = useState<'idle' | 'accepted' | 'dismissed'>('idle');
  const [copiedLink, setCopiedLink] = useState(false);
  const [selectedGuideTab, setSelectedGuideTab] = useState<'ios' | 'android'>(() =>
    platform === 'android' ? 'android' : 'ios'
  );

  const isIOS = platform === 'ios-safari' || platform === 'ios-inapp-or-other';
  const activeGuide: 'ios' | 'android' =
    isIOS ? 'ios' : platform === 'android' ? 'android' : selectedGuideTab;

  const handleInstallClick = async () => {
    if (!isInstallable || installing) return;
    setInstalling(true);
    try {
      const accepted = await install();
      setInstallFeedback(accepted ? 'accepted' : 'dismissed');
    } finally {
      setInstalling(false);
    }
  };

  const handleCopySafariLink = async () => {
    if (typeof window === 'undefined') return;
    const preservedUrl = buildClientPwaUrlWithContext(window.location.href);
    try {
      await navigator.clipboard.writeText(preservedUrl);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 3000);
    } catch {
      // Fallback sem uso de window.alert
      setCopiedLink(false);
    }
  };

  const hasSavedQr = Boolean(validatedQrLock) || (hasQrEntryContext(qrContext) && !qrValidationError);
  const displayKioskName = validatedQrLock?.kioskName || kioskName;
  const displayUmbrellaNumber = validatedQrLock?.umbrellaNumber || qrContext?.umbrellaNumber;

  return (
    <div
      data-testid="client-pwa-install-gate"
      className="w-full h-full min-h-0 flex flex-col bg-[#F8FAFC] text-slate-900 overflow-y-auto font-sans"
    >
      {/* Topo com identidade visual PraiaPay */}
      <div className="bg-gradient-to-br from-[#0284C7] via-sky-600 to-cyan-600 text-white px-5 pt-7 pb-6 rounded-b-[28px] shadow-md shrink-0">
        <div className="flex items-center gap-3.5">
          <div className="w-14 h-14 rounded-2xl bg-white p-1.5 shadow-lg shrink-0 flex items-center justify-center">
            <img
              src="/pwa-192x192.png"
              alt="Ícone PraiaPay"
              className="w-full h-full rounded-xl object-contain"
            />
          </div>
          <div className="min-w-0">
            <div className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-sky-100">
              <UmbrellaIcon className="w-3.5 h-3.5" />
              <span>Aplicativo Oficial do Cliente</span>
            </div>
            <h1 className="text-xl font-black tracking-tight leading-tight mt-0.5">
              Instale o PraiaPay
            </h1>
            <p className="text-xs text-sky-50/95 leading-snug mt-0.5">
              Para fazer pedidos e acompanhar sua comanda na areia, abra pelo aplicativo instalado.
            </p>
          </div>
        </div>
      </div>

      <div className="flex-1 px-4 py-4 space-y-3.5 max-w-md w-full mx-auto">
        {isValidatingQrToken && (
          <div
            data-testid="gate-qr-validating-card"
            className="bg-sky-50 border border-sky-200 rounded-2xl p-3.5 flex items-center gap-3 text-xs text-sky-900 font-semibold"
          >
            <RefreshCw className="w-4 h-4 text-[#0284C7] animate-spin shrink-0" />
            <span>Validando QR Code do guarda-sol no servidor...</span>
          </div>
        )}

        {qrValidationError && !isValidatingQrToken && (
          <div
            data-testid="gate-qr-validation-error"
            className="bg-red-50 border-2 border-red-300 rounded-2xl p-3.5 flex items-start gap-3 shadow-2xs"
          >
            <div className="w-9 h-9 rounded-xl bg-red-600 text-white flex items-center justify-center shrink-0">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div className="min-w-0 text-xs">
              <p className="font-bold text-red-950">QR Code Rejeitado</p>
              <p className="text-red-900 mt-0.5 leading-snug">{qrValidationError}</p>
            </div>
          </div>
        )}

        {/* Contexto de QR Code preservado para pós-instalação */}
        {!isValidatingQrToken && !qrValidationError && hasSavedQr && (
          <div
            data-testid="preserved-qr-context-card"
            className="bg-sky-50 border border-sky-200 rounded-2xl p-3.5 flex items-start gap-3 shadow-2xs"
          >
            <div className="w-9 h-9 rounded-xl bg-sky-600 text-white flex items-center justify-center shrink-0">
              <QrCode className="w-5 h-5" />
            </div>
            <div className="min-w-0 text-xs">
              <p className="font-bold text-sky-950">
                {validatedQrLock ? 'QR Code validado e salvo' : 'QR Code identificado e salvo'}
              </p>
              <p className="text-sky-900 mt-0.5 leading-snug">
                {displayKioskName ? `${displayKioskName} · ` : ''}
                {displayUmbrellaNumber
                  ? `Guarda-Sol #${displayUmbrellaNumber}`
                  : qrContext?.kioskId
                    ? `Quiosque ${qrContext.kioskId}`
                    : 'Ponto de atendimento vinculado'}
              </p>
              <p className="text-[11px] text-sky-700 mt-1 leading-snug">
                {validatedQrLock?.umbrellaStatus === 'Ocupado'
                  ? 'Este guarda-sol já possui uma comanda aberta. Abra pelo aplicativo instalado para verificar.'
                  : 'Esse contexto permanecerá preservado para abrir diretamente na sua chegada pelo ícone do PraiaPay.'}
              </p>
            </div>
          </div>
        )}

        {/* Alerta específico quando aberto no iPhone fora do Safari (Instagram, WhatsApp, Chrome iOS) */}
        {platform === 'ios-inapp-or-other' && (
          <div
            data-testid="ios-non-safari-warning"
            className="bg-white border-2 border-rose-200 rounded-2xl p-4 shadow-xs space-y-3"
          >
            <div className="flex items-start gap-2.5">
              <ExternalLink className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
              <div className="text-xs text-slate-800 leading-relaxed">
                <p className="font-bold text-slate-900 text-sm">
                  Abra este link no Safari para instalar no iPhone
                </p>
                <p className="mt-1 text-slate-600">
                  No iPhone e iPad, apenas o navegador <strong>Safari</strong> consegue adicionar o aplicativo PraiaPay na Tela de Início mantendo seu acesso salvo.
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={handleCopySafariLink}
              className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 active:scale-[0.99] text-white font-bold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer"
            >
              {copiedLink ? (
                <>
                  <Check className="w-4 h-4 text-emerald-400" />
                  <span>Link copiado! Cole no Safari para instalar</span>
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4" />
                  <span>Copiar link e abrir no Safari</span>
                </>
              )}
            </button>
          </div>
        )}

        {/* Botão de instalação direta no Android quando o navegador disponibilizar beforeinstallprompt */}
        {activeGuide === 'android' && (
          <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-xs space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Smartphone className="w-4 h-4 text-emerald-600" />
                <h2 className="text-sm font-black text-slate-900">
                  Instalação no Android
                </h2>
              </div>
            </div>

            {isInstallable ? (
              <button
                type="button"
                data-testid="android-native-install-btn"
                onClick={handleInstallClick}
                disabled={installing}
                className="w-full min-h-[48px] px-4 py-3 rounded-xl bg-[#0284C7] hover:bg-sky-700 active:scale-[0.99] text-white font-bold text-sm shadow-sm flex items-center justify-center gap-2 transition-all cursor-pointer"
              >
                <Download className="w-4 h-4" />
                <span>
                  {installing ? 'Iniciando instalação...' : 'Instalar aplicativo PraiaPay'}
                </span>
              </button>
            ) : (
              <p className="text-xs text-slate-600 leading-relaxed">
                Use o menu do navegador para instalar o aplicativo no seu Android:
              </p>
            )}

            {installFeedback === 'accepted' && (
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 font-medium">
                Instalação confirmada! Aguarde o ícone do <strong>PraiaPay</strong> aparecer na tela inicial e abra o aplicativo por ele.
              </div>
            )}

            {installFeedback === 'dismissed' && (
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-700">
                Você pode instalar tocando novamente em <strong>Instalar aplicativo PraiaPay</strong> ou pelo menu do navegador abaixo.
              </div>
            )}

            <ol className="space-y-2.5 text-xs text-slate-700 pt-1">
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-sky-100 text-sky-800 font-bold flex items-center justify-center shrink-0 text-[11px]">
                  1
                </span>
                <span className="leading-relaxed">
                  Toque no ícone de menu{' '}
                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-slate-100 font-bold text-slate-900">
                    <MoreVertical className="w-3 h-3" /> ⋮
                  </span>{' '}
                  no canto superior direito do Chrome.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-sky-100 text-sky-800 font-bold flex items-center justify-center shrink-0 text-[11px]">
                  2
                </span>
                <span className="leading-relaxed">
                  Selecione <strong>"Instalar aplicativo"</strong> ou{' '}
                  <strong>"Adicionar à tela inicial"</strong>.
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-sky-100 text-sky-800 font-bold flex items-center justify-center shrink-0 text-[11px]">
                  3
                </span>
                <span className="leading-relaxed">
                  Confirme a instalação e abra o <strong>PraiaPay</strong> pelo ícone criado na tela inicial.
                </span>
              </li>
            </ol>
          </div>
        )}

        {/* Guia passo a passo no iPhone / iOS Safari */}
        {activeGuide === 'ios' && (
          <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-xs space-y-3">
            <div className="flex items-center gap-2">
              <Smartphone className="w-4 h-4 text-sky-600" />
              <h2 className="text-sm font-black text-slate-900">
                Como instalar no iPhone (Safari)
              </h2>
            </div>

            <ol className="space-y-3 text-xs text-slate-700">
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-sky-100 text-sky-800 font-bold flex items-center justify-center shrink-0 text-[11px]">
                  1
                </span>
                <span className="leading-relaxed">
                  Na barra inferior (ou superior) do Safari, toque em{' '}
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-50 border border-sky-200 font-bold text-sky-900">
                    <Share className="w-3 h-3 text-sky-600" /> Compartilhar
                  </span>
                  .
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-sky-100 text-sky-800 font-bold flex items-center justify-center shrink-0 text-[11px]">
                  2
                </span>
                <span className="leading-relaxed">
                  Role a lista e toque em{' '}
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 font-bold text-slate-900">
                    <PlusSquare className="w-3 h-3 text-slate-700" /> Adicionar à Tela de Início
                  </span>
                  .
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="w-5 h-5 rounded-full bg-sky-100 text-sky-800 font-bold flex items-center justify-center shrink-0 text-[11px]">
                  3
                </span>
                <span className="leading-relaxed">
                  Toque em <strong>"Adicionar"</strong> no topo direito. Em seguida, feche o navegador e abra o ícone do <strong>PraiaPay</strong> na sua Tela de Início.
                </span>
              </li>
            </ol>
          </div>
        )}

        {/* Em desktop, permitir alternar instruções iPhone / Android + instalar se o navegador suportar */}
        {platform === 'desktop' && (
          <div className="bg-slate-100 border border-slate-200 rounded-2xl p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold text-slate-600 uppercase tracking-wide">
                Guia de Instalação por Aparelho
              </span>
              <div className="inline-flex rounded-lg bg-white p-0.5 border border-slate-200 text-xs">
                <button
                  type="button"
                  onClick={() => setSelectedGuideTab('ios')}
                  className={`px-2.5 py-1 rounded-md font-bold transition-colors cursor-pointer ${
                    activeGuide === 'ios'
                      ? 'bg-[#0284C7] text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  iPhone
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedGuideTab('android')}
                  className={`px-2.5 py-1 rounded-md font-bold transition-colors cursor-pointer ${
                    activeGuide === 'android'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Android
                </button>
              </div>
            </div>

            {isInstallable && activeGuide === 'ios' && (
              <button
                type="button"
                onClick={handleInstallClick}
                className="w-full min-h-[40px] px-3 py-2 rounded-xl bg-slate-900 text-white font-bold text-xs flex items-center justify-center gap-2 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Instalar aplicativo PraiaPay neste navegador</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
