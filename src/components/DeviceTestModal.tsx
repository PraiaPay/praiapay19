import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  Smartphone,
  QrCode,
  Copy,
  Check,
  ExternalLink,
  X,
  Mic,
  Camera,
  Share2,
  PlusSquare,
  Sparkles,
  Apple,
  Layers,
  CheckCircle2,
  Share,
} from 'lucide-react';

interface DeviceTestModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialPlatform?: 'iphone' | 'android';
  initialApp?: 'cliente' | 'quiosque' | 'split';
  appUrl?: string;
}

export const DeviceTestModal: React.FC<DeviceTestModalProps> = ({
  isOpen,
  onClose,
  initialPlatform = 'iphone',
  initialApp = 'cliente',
  appUrl,
}) => {
  const [platform, setPlatform] = useState<'iphone' | 'android'>(initialPlatform);
  const [targetApp, setTargetApp] = useState<'cliente' | 'quiosque' | 'split'>(initialApp);
  const [copied, setCopied] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [targetUrl, setTargetUrl] = useState<string>('');

  useEffect(() => {
    if (initialPlatform) {
      setPlatform(initialPlatform);
    }
  }, [initialPlatform, isOpen]);

  useEffect(() => {
    if (initialApp) {
      setTargetApp(initialApp);
    }
  }, [initialApp, isOpen]);

  useEffect(() => {
    const baseUrl =
      appUrl ||
      (typeof window !== 'undefined'
        ? window.location.origin + window.location.pathname
        : 'https://ais-pre-exjy46bepx7caevi4an5f6-186833243768.us-west1.run.app');

    const separator = baseUrl.includes('?') ? '&' : '?';
    const resolvedUrl = `${baseUrl}${separator}app=${targetApp}`;

    setTargetUrl(resolvedUrl);

    QRCode.toDataURL(
      resolvedUrl,
      {
        width: 340,
        margin: 2,
        color: {
          dark: '#0B0F19',
          light: '#FFFFFF',
        },
        errorCorrectionLevel: 'M',
      },
      (err, url) => {
        if (!err && url) {
          setQrDataUrl(url);
        }
      }
    );
  }, [appUrl, targetApp]);

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(targetUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    }
  };

  const handleNativeShare = async () => {
    if (navigator.share) {
      try {
        await navigator.share({
          title: 'PraiaPay — App de Praia para iPhone e Android',
          text: 'Acesse o app de praia via QR Code no seu iPhone ou Android:',
          url: targetUrl,
        });
      } catch {
        // cancelled
      }
    } else {
      handleCopyLink();
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in">
      <div
        className="w-full max-w-xl max-h-[92vh] overflow-y-auto bg-white rounded-3xl shadow-2xl border border-slate-200/90 text-slate-800 flex flex-col no-scrollbar"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Header */}
        <div className="p-5 sm:p-6 pb-4 border-b border-slate-100 flex items-start justify-between gap-3 bg-gradient-to-r from-sky-50 via-white to-indigo-50/50 rounded-t-3xl">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-slate-900 text-white flex items-center justify-center shadow-md shadow-slate-900/20">
              <Smartphone className="w-6 h-6 text-sky-400" />
            </div>
            <div>
              <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 text-[11px] font-semibold tracking-wide uppercase">
                <Sparkles className="w-3 h-3 text-sky-600" />
                Guia de Teste no Aparelho Real
              </div>
              <h2 className="text-xl font-bold font-display text-slate-900 mt-0.5">
                Testar no seu Celular Real
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 hover:text-slate-800 flex items-center justify-center transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* App Selector Tabs: Cliente vs Quiosque vs Duplo */}
        <div className="px-5 sm:px-6 pt-3 pb-1">
          <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1.5">
            1. Selecione o Aplicativo para Testar:
          </label>
          <div className="grid grid-cols-3 p-1 bg-slate-100 rounded-2xl gap-1">
            <button
              type="button"
              onClick={() => setTargetApp('cliente')}
              className={`flex items-center justify-center gap-1.5 py-2 px-2 rounded-xl text-xs font-bold transition-all ${
                targetApp === 'cliente'
                  ? 'bg-sky-600 text-white shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <span>🏖️ Cliente</span>
            </button>

            <button
              type="button"
              onClick={() => setTargetApp('quiosque')}
              className={`flex items-center justify-center gap-1.5 py-2 px-2 rounded-xl text-xs font-bold transition-all ${
                targetApp === 'quiosque'
                  ? 'bg-amber-600 text-white shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <span>🏪 Quiosque</span>
            </button>

            <button
              type="button"
              onClick={() => setTargetApp('split')}
              className={`flex items-center justify-center gap-1.5 py-2 px-2 rounded-xl text-xs font-bold transition-all ${
                targetApp === 'split'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <span>⚡ Lado a Lado</span>
            </button>
          </div>
        </div>

        {/* Platform Selector Tabs: iPhone vs Android */}
        <div className="px-5 sm:px-6 pt-2 pb-1">
          <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1.5">
            2. Selecione o Sistema do seu Celular:
          </label>
          <div className="grid grid-cols-2 p-1 bg-slate-100 rounded-2xl">
            <button
              type="button"
              onClick={() => setPlatform('iphone')}
              className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl text-xs font-bold transition-all ${
                platform === 'iphone'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Apple className="w-4 h-4" />
              <span>iPhone (iOS Safari)</span>
            </button>

            <button
              type="button"
              onClick={() => setPlatform('android')}
              className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl text-xs font-bold transition-all ${
                platform === 'android'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Smartphone className="w-4 h-4 text-emerald-600" />
              <span>Android (Google Chrome)</span>
            </button>
          </div>
        </div>

        {/* Modal Body */}
        <div className="p-5 sm:p-6 space-y-6">
          {/* QR Code and Quick Scan Card */}
          <div className="bg-gradient-to-b from-slate-900 to-slate-950 text-white rounded-2xl p-5 sm:p-6 flex flex-col sm:flex-row items-center gap-6 shadow-xl">
            <div className="shrink-0 bg-white p-3 rounded-2xl shadow-lg border border-slate-100 flex flex-col items-center">
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt="QR Code para abrir no iPhone ou Android"
                  className="w-44 h-44 object-contain rounded-lg"
                />
              ) : (
                <div className="w-44 h-44 flex items-center justify-center text-slate-400 text-xs">
                  Gerando QR...
                </div>
              )}
              <span className="text-[10px] font-mono text-slate-500 font-medium mt-1">
                {platform === 'iphone' ? 'Aponte a Câmera do iPhone' : 'Aponte a Câmera do Android'}
              </span>
            </div>

            <div className="flex-1 text-center sm:text-left space-y-3">
              <div className="inline-flex items-center gap-1 text-xs text-sky-400 font-semibold">
                <QrCode className="w-3.5 h-3.5" />
                {platform === 'iphone' ? 'Leitura Nativa no iOS' : 'Leitura com Câmera ou Lens'}
              </div>
              <h3 className="text-lg font-bold font-display text-white">
                {platform === 'iphone'
                  ? 'Abra a Câmera do seu iPhone'
                  : 'Abra a Câmera do seu Android'}
              </h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                {platform === 'iphone'
                  ? 'Abra o app Câmera nativo do seu iPhone (iOS 14+), aponte para o QR Code e toque no link amarelo que surge na tela para abrir no Safari.'
                  : 'Aponte a câmera do seu celular Android (Samsung, Motorola, Xiaomi, Pixel) para o QR Code e toque no link para abrir no Google Chrome.'}
              </p>

              {/* Action Buttons */}
              <div className="flex flex-wrap gap-2 pt-1 justify-center sm:justify-start">
                <button
                  type="button"
                  onClick={handleCopyLink}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-medium transition-colors border border-white/10"
                >
                  {copied ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      <span className="text-emerald-400 font-semibold">Link Copiado!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5 text-slate-300" />
                      <span>Copiar Link</span>
                    </>
                  )}
                </button>

                <a
                  href={targetUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-sky-500 hover:bg-sky-400 text-white text-xs font-semibold shadow-md shadow-sky-500/20 transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Abrir em Nova Aba</span>
                </a>
              </div>
            </div>
          </div>

          {/* Platform Specific Step-by-Step Instructions */}
          {platform === 'iphone' ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="text-xs uppercase font-bold tracking-wider text-slate-500 flex items-center gap-1.5">
                  <Apple className="w-3.5 h-3.5 text-slate-700" />
                  Passo a Passo no iPhone (Safari)
                </h4>
                <span className="text-[11px] text-sky-600 font-semibold">Modo Tela Cheia</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/70 flex flex-col gap-2">
                  <div className="w-7 h-7 rounded-lg bg-sky-100 text-sky-800 font-bold text-xs flex items-center justify-center">
                    1
                  </div>
                  <div className="font-semibold text-xs text-slate-900 flex items-center gap-1">
                    <Share className="w-3.5 h-3.5 text-sky-600" />
                    Toque em Compartilhar
                  </div>
                  <p className="text-[11px] text-slate-500 leading-normal">
                    No Safari, toque no ícone de <strong className="text-slate-800">Compartilhar</strong> (quadrado com seta para cima <span className="font-mono text-sky-700">[↑]</span>) na barra inferior.
                  </p>
                </div>

                <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/70 flex flex-col gap-2">
                  <div className="w-7 h-7 rounded-lg bg-indigo-100 text-indigo-800 font-bold text-xs flex items-center justify-center">
                    2
                  </div>
                  <div className="font-semibold text-xs text-slate-900 flex items-center gap-1">
                    <PlusSquare className="w-3.5 h-3.5 text-indigo-600" />
                    Adicionar à Tela de Início
                  </div>
                  <p className="text-[11px] text-slate-500 leading-normal">
                    Role a folha de opções para baixo e selecione <strong className="text-slate-800">"Adicionar à Tela de Início"</strong>.
                  </p>
                </div>

                <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/70 flex flex-col gap-2">
                  <div className="w-7 h-7 rounded-lg bg-emerald-100 text-emerald-800 font-bold text-xs flex items-center justify-center">
                    3
                  </div>
                  <div className="font-semibold text-xs text-slate-900 flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                    Toque em "Adicionar"
                  </div>
                  <p className="text-[11px] text-slate-500 leading-normal">
                    Confirme no canto superior direito. O ícone oficial do <strong className="text-slate-800">PraiaPay</strong> ficará na sua tela de início sem as barras do Safari!
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="text-xs uppercase font-bold tracking-wider text-slate-500 flex items-center gap-1.5">
                  <Smartphone className="w-3.5 h-3.5 text-emerald-600" />
                  Passo a Passo no Android (Google Chrome)
                </h4>
                <span className="text-[11px] text-emerald-600 font-semibold">WebAPK PWA</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/70 flex flex-col gap-2">
                  <div className="w-7 h-7 rounded-lg bg-sky-100 text-sky-800 font-bold text-xs flex items-center justify-center">
                    1
                  </div>
                  <div className="font-semibold text-xs text-slate-900">
                    Abra no Chrome
                  </div>
                  <p className="text-[11px] text-slate-500 leading-normal">
                    Ao escanear ou colar o link, o app abre no navegador Google Chrome do Android.
                  </p>
                </div>

                <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/70 flex flex-col gap-2">
                  <div className="w-7 h-7 rounded-lg bg-amber-100 text-amber-800 font-bold text-xs flex items-center justify-center">
                    2
                  </div>
                  <div className="font-semibold text-xs text-slate-900">
                    Instalar Aplicativo
                  </div>
                  <p className="text-[11px] text-slate-500 leading-normal">
                    Toque no banner azul ou nos <strong className="text-slate-800">3 pontinhos (⋮)</strong> e escolha <strong className="text-slate-800">"Instalar aplicativo"</strong>.
                  </p>
                </div>

                <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/70 flex flex-col gap-2">
                  <div className="w-7 h-7 rounded-lg bg-emerald-100 text-emerald-800 font-bold text-xs flex items-center justify-center">
                    3
                  </div>
                  <div className="font-semibold text-xs text-slate-900">
                    App Nativo
                  </div>
                  <p className="text-[11px] text-slate-500 leading-normal">
                    O aplicativo é gerado e adicionado à tela inicial em modo tela cheia com ícone HD.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* iPhone & Android Hardware Features */}
          <div className="p-4 rounded-2xl bg-gradient-to-br from-sky-50/70 via-indigo-50/40 to-slate-50 border border-sky-100/80 space-y-3">
            <div className="flex items-center gap-2 text-xs font-bold text-slate-900">
              <Sparkles className="w-4 h-4 text-sky-600" />
              Recursos prontos para testar no seu {platform === 'iphone' ? 'iPhone' : 'Android'}:
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs text-slate-700">
              <div className="flex items-start gap-2 p-2.5 rounded-xl bg-white/90 border border-slate-100">
                <Mic className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-[11px] text-slate-900">Voz via Microfone</div>
                  <div className="text-[10px] text-slate-500 leading-tight">
                    {platform === 'iphone'
                      ? 'Reconhecimento via WebKit no Safari (diga seu pedido).'
                      : 'Reconhecimento de voz do Google no Chrome.'}
                  </div>
                </div>
              </div>

              <div className="flex items-start gap-2 p-2.5 rounded-xl bg-white/90 border border-slate-100">
                <Camera className="w-4 h-4 text-sky-600 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-[11px] text-slate-900">Check-in Guarda-Sol</div>
                  <div className="text-[10px] text-slate-500 leading-tight">
                    Câmera para escanear o QR Code de praia.
                  </div>
                </div>
              </div>

              <div className="flex items-start gap-2 p-2.5 rounded-xl bg-white/90 border border-slate-100">
                <Layers className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-[11px] text-slate-900">
                    {platform === 'iphone' ? 'Dynamic Island' : 'Barra de Status'}
                  </div>
                  <div className="text-[10px] text-slate-500 leading-tight">
                    {platform === 'iphone'
                      ? 'Live Activity no topo mostrando o pedido ativo.'
                      : 'Notificação do pedido em andamento.'}
                  </div>
                </div>
              </div>

              <div className="flex items-start gap-2 p-2.5 rounded-xl bg-white/90 border border-slate-100">
                <Smartphone className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-[11px] text-slate-900">Tela Cheia PWA</div>
                  <div className="text-[10px] text-slate-500 leading-tight">
                    Sem barra de endereço, sensação 100% de aplicativo nativo.
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="p-4 sm:p-5 bg-slate-50 border-t border-slate-100 flex items-center justify-between gap-3 rounded-b-3xl">
          <div className="text-[11px] text-slate-500 truncate max-w-[280px]">
            Link: <span className="font-mono text-slate-700">{targetUrl}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold transition-colors"
          >
            Fechar
          </button>
        </div>
      </div>
    </div>
  );
};
