import React, { useState, useEffect } from 'react';
import {
  Lock,
  UserCheck,
  Shield,
  KeyRound,
  AlertCircle,
  LogOut,
  X,
  QrCode,
  Smartphone,
  CheckCircle2,
  ArrowLeft,
  Check,
  Eye,
  EyeOff,
  Building2,
} from 'lucide-react';
import { operationsApiClient } from '../../services/operationsApiClient';
import {
  PAIRING_CODE_MAX_LENGTH,
  formatPairingCodeInput,
  formatPastedPairingCode,
  isValidPairingCode,
  normalizePairingCode,
} from '../../utils/pairingCode';

interface KioskAttendantLoginModalProps {
  kioskId: string;
  kioskName: string;
  onLoginSuccess: (attendant: { id: string; name: string; role: string; mustChangePin?: boolean }) => void;
  onOperatorAccountLoginSuccess?: (session: {
    kioskId: string;
    operatorId?: string;
    name: string;
    role: string;
    mustChangePassword: boolean;
    mustChangePin?: boolean;
  }) => void;
  initialMode?: 'owner' | 'login' | 'pairing';
  onClose?: () => void;
  currentAttendant?: { id: string; name: string; role: string } | null;
  onLogout?: () => void;
}

export const KioskAttendantLoginModal: React.FC<KioskAttendantLoginModalProps> = ({
  kioskId,
  kioskName,
  onLoginSuccess,
  onOperatorAccountLoginSuccess,
  initialMode = 'login',
  onClose,
  currentAttendant,
  onLogout,
}) => {
  const [mode, setMode] = useState<'owner' | 'login' | 'pairing'>(initialMode);

  // PIN Login State
  const [pin, setPin] = useState<string>('');
  const [attendants, setAttendants] = useState<any[]>([]);
  const [selectedAttendantId, setSelectedAttendantId] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pinBlockedByOwnerPassword, setPinBlockedByOwnerPassword] = useState<boolean>(false);

  // Owner Account Login State (never persisted in storage)
  const [ownerUsername, setOwnerUsername] = useState<string>('');
  const [ownerPassword, setOwnerPassword] = useState<string>('');
  const [showOwnerPassword, setShowOwnerPassword] = useState<boolean>(false);
  const [ownerLoading, setOwnerLoading] = useState<boolean>(false);
  const [ownerErrorMsg, setOwnerErrorMsg] = useState<string | null>(null);

  // Pairing State for Attendant Device
  const [pairingCode, setPairingCode] = useState<string>('');
  const [pairingDeviceLabel, setPairingDeviceLabel] = useState<string>('iPhone do Atendente');
  const [pairingLoading, setPairingLoading] = useState<boolean>(false);
  const [pairingErrorMsg, setPairingErrorMsg] = useState<string | null>(null);
  const [pairingSuccessMsg, setPairingSuccessMsg] = useState<string | null>(null);

  const deviceId = React.useMemo(() => {
    if (typeof window === 'undefined') return 'device-default';
    let id = localStorage.getItem('praiapay_device_id');
    if (!id) {
      id = 'dev-' + Math.random().toString(36).substring(2, 11);
      localStorage.setItem('praiapay_device_id', id);
    }
    return id;
  }, []);

  useEffect(() => {
    loadAttendants();
  }, [kioskId]);

  const loadAttendants = async () => {
    if (!operationsApiClient.getOperatorToken(kioskId)) {
      setAttendants([]);
      return;
    }
    const res = await operationsApiClient.getAttendants(kioskId);
    if (res.success && res.data) {
      setAttendants(res.data.filter((a: any) => a.status === 'ativo'));
      if (res.data.length > 0 && !selectedAttendantId) {
        const active = res.data.find((a: any) => a.status === 'ativo');
        if (active) setSelectedAttendantId(active.id);
      }
    }
  };

  const handleKeyPress = (digit: string) => {
    if (pin.length < 6) {
      setPin((prev) => prev + digit);
      setErrorMsg(null);
    }
  };

  const handleDelete = () => {
    setPin((prev) => prev.slice(0, -1));
    setErrorMsg(null);
  };

  const handleSubmitOwnerLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUser = ownerUsername.trim();
    if (!cleanUser || !ownerPassword) {
      setOwnerErrorMsg('Informe o usuário e a senha da conta do proprietário.');
      return;
    }

    setOwnerLoading(true);
    setOwnerErrorMsg(null);

    const res = await operationsApiClient.loginOperator({
      username: cleanUser,
      password: ownerPassword,
    });

    // Limpa a senha imediatamente da memória do componente
    setOwnerPassword('');
    setOwnerLoading(false);

    if (res.success && res.data) {
      if (onOperatorAccountLoginSuccess) {
        onOperatorAccountLoginSuccess({
          kioskId: res.data.kioskId,
          operatorId: res.data.operatorId,
          name: res.data.operatorName,
          role: res.data.role,
          mustChangePassword: Boolean(res.data.mustChangePassword),
          mustChangePin: Boolean(res.data.mustChangePin),
        });
      } else {
        onLoginSuccess({
          id: res.data.operatorId || 'owner',
          name: res.data.operatorName,
          role: res.data.role,
        });
      }
      if (onClose) onClose();
    } else {
      setOwnerErrorMsg(res.errorMessage || 'Usuário ou senha inválidos.');
    }
  };

  const handleSubmitPinLogin = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!pin || pin.length < 4) {
      setErrorMsg('Informe o PIN de 4 a 6 dígitos.');
      return;
    }

    setLoading(true);
    setErrorMsg(null);
    setPinBlockedByOwnerPassword(false);

    const res = await operationsApiClient.loginAttendantPin(
      kioskId,
      pin,
      deviceId,
      selectedAttendantId || undefined
    );
    setLoading(false);

    if (res.success && res.data) {
      onLoginSuccess({
        ...res.data.attendant,
        mustChangePin: Boolean(res.mustChangePin || res.data.mustChangePin),
      });
      setPin('');
      if (onClose) onClose();
    } else {
      if (res.mustChangePassword) {
        setPinBlockedByOwnerPassword(true);
      }
      setErrorMsg(res.errorMessage || 'PIN incorreto ou acesso bloqueado.');
      setPin('');
    }
  };

  const handlePairingCodeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const formatted = formatPairingCodeInput(e.target.value, pairingCode);
    setPairingCode(formatted);
    setPairingErrorMsg(null);
  };

  const handlePairingCodePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pastedText = e.clipboardData?.getData('text');
    if (typeof pastedText !== 'string') return;
    e.preventDefault();
    const formatted = formatPastedPairingCode(
      pastedText,
      pairingCode,
      e.currentTarget.selectionStart,
      e.currentTarget.selectionEnd
    );
    setPairingCode(formatted);
    setPairingErrorMsg(null);
  };

  const handleRedeemPairing = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanCode = normalizePairingCode(pairingCode);
    if (!cleanCode) {
      setPairingErrorMsg('Informe o código de pareamento gerado pelo responsável.');
      return;
    }
    if (!isValidPairingCode(cleanCode)) {
      setPairingErrorMsg('Informe o código completo no formato PRK-XXXXXXXX (8 caracteres após o hífen).');
      return;
    }
    if (cleanCode !== pairingCode) {
      setPairingCode(cleanCode);
    }

    setPairingLoading(true);
    setPairingErrorMsg(null);
    setPairingSuccessMsg(null);

    const res = await operationsApiClient.redeemPairingTicket(kioskId, {
      ticketCode: cleanCode,
      deviceId,
      deviceLabel: pairingDeviceLabel.trim() || 'iPhone do Atendente',
    });

    setPairingLoading(false);

    if (res.success) {
      setPairingSuccessMsg('Celular vinculado e autorizado com sucesso! Entre agora com seu PIN individual.');
      setPairingCode('');
      await loadAttendants();

      setTimeout(() => {
        setMode('login');
        setPairingSuccessMsg(null);
      }, 2000);
    } else {
      setPairingErrorMsg(res.errorMessage || 'Código de pareamento inválido, expirado ou reutilizado.');
    }
  };

  const roleLabels: Record<string, string> = {
    proprietario: 'Proprietário',
    gerente: 'Gerente',
    supervisor: 'Supervisor',
    atendente: 'Atendente',
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-xs p-3 sm:p-4 select-none">
      <div className="w-full max-w-sm bg-white border-2 border-slate-300 rounded-3xl shadow-2xl overflow-hidden flex flex-col p-4 sm:p-5 text-slate-950 space-y-3.5 max-h-[92vh] overflow-y-auto no-scrollbar">
        {/* Cabeçalho do Modal */}
        <div className="flex items-center justify-between gap-2 pb-3 border-b-2 border-slate-200 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-amber-100 border-2 border-amber-400 text-amber-900 flex items-center justify-center shrink-0 shadow-xs">
              {mode === 'pairing' ? (
                <QrCode className="w-5 h-5" />
              ) : mode === 'owner' ? (
                <Building2 className="w-5 h-5" />
              ) : (
                <KeyRound className="w-5 h-5" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-base font-black text-slate-950 leading-tight">
                {mode === 'pairing'
                  ? 'Parear este Celular'
                  : mode === 'owner'
                  ? 'Acesso do Proprietário'
                  : 'Acesso por PIN'}
              </h2>
              <p className="text-xs text-slate-700 font-bold break-words">{kioskName}</p>
            </div>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-slate-200 hover:bg-slate-300 text-slate-900 flex items-center justify-center transition-colors shrink-0 cursor-pointer shadow-2xs"
              aria-label="Fechar"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Seletor Segmentado de Modo de Autenticação */}
        <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 border-2 border-slate-300 rounded-xl shrink-0">
          <button
            type="button"
            onClick={() => {
              setMode('owner');
              setOwnerErrorMsg(null);
            }}
            className={`min-h-[44px] px-2 py-1.5 rounded-lg text-xs font-black transition-all cursor-pointer whitespace-nowrap ${
              mode === 'owner'
                ? 'bg-amber-500 text-slate-950 shadow-xs border border-amber-600'
                : 'text-slate-800 hover:text-slate-950 hover:bg-white'
            }`}
          >
            Proprietário
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setErrorMsg(null);
            }}
            className={`min-h-[44px] px-2 py-1.5 rounded-lg text-xs font-black transition-all cursor-pointer whitespace-nowrap ${
              mode === 'login'
                ? 'bg-amber-500 text-slate-950 shadow-xs border border-amber-600'
                : 'text-slate-800 hover:text-slate-950 hover:bg-white'
            }`}
          >
            Equipe (PIN)
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('pairing');
              setPairingErrorMsg(null);
              setPairingSuccessMsg(null);
            }}
            className={`min-h-[44px] px-2 py-1.5 rounded-lg text-xs font-black transition-all cursor-pointer whitespace-nowrap ${
              mode === 'pairing'
                ? 'bg-amber-500 text-slate-950 shadow-xs border border-amber-600'
                : 'text-slate-800 hover:text-slate-950 hover:bg-white'
            }`}
          >
            Parear
          </button>
        </div>

        {/* Status do Operador / Atendente Atual */}
        {currentAttendant && mode !== 'pairing' && (
          <div className="p-3 bg-emerald-50 border-2 border-emerald-400 rounded-2xl flex items-center justify-between gap-2 shadow-2xs">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center font-black text-sm shrink-0">
                {currentAttendant.name.charAt(0).toUpperCase()}
              </div>
              <div className="min-w-0">
                <p className="text-sm font-black text-slate-950 break-words">{currentAttendant.name}</p>
                <p className="text-xs text-emerald-900 uppercase font-black tracking-wide">
                  {roleLabels[currentAttendant.role] || currentAttendant.role} · Conectado
                </p>
              </div>
            </div>
            {onLogout && (
              <button
                type="button"
                onClick={() => {
                  onLogout();
                  if (onClose) onClose();
                }}
                className="min-h-[44px] px-3 py-2 rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-900 border-2 border-rose-400 text-xs font-black flex items-center gap-1.5 transition-all cursor-pointer shrink-0 whitespace-nowrap"
              >
                <LogOut className="w-4 h-4" />
                <span>Sair</span>
              </button>
            )}
          </div>
        )}

        {/* ============================================================================ */}
        {/* MODO 0: LOGIN DO PROPRIETÁRIO POR USUÁRIO E SENHA */}
        {/* ============================================================================ */}
        {mode === 'owner' && (
          <form onSubmit={handleSubmitOwnerLogin} className="space-y-3.5">
            <div className="p-3 bg-slate-100 rounded-2xl border-2 border-slate-300 text-xs text-slate-900 font-semibold leading-relaxed flex items-start gap-2.5">
              <Lock className="w-4 h-4 text-amber-800 shrink-0 mt-0.5" />
              <span>
                Utilize o usuário e a senha da conta oficial do proprietário recebidos na ativação do quiosque.
              </span>
            </div>

            {ownerErrorMsg && (
              <div className="p-3 bg-rose-50 border-2 border-rose-400 rounded-xl flex items-center gap-2 text-rose-950 text-xs font-bold shadow-2xs">
                <AlertCircle className="w-4 h-4 text-rose-700 shrink-0" />
                <span className="break-words">{ownerErrorMsg}</span>
              </div>
            )}

            <div>
              <label className="block text-xs font-bold text-slate-900 mb-1.5">
                Usuário do Operador
              </label>
              <input
                type="text"
                required
                autoComplete="username"
                value={ownerUsername}
                onChange={(e) => {
                  setOwnerUsername(e.target.value);
                  setOwnerErrorMsg(null);
                }}
                placeholder="Ex: gestor_kpraia123"
                className="w-full min-h-[46px] bg-white border-2 border-slate-300 focus:border-amber-600 rounded-xl px-3.5 py-2.5 text-sm text-slate-950 font-semibold placeholder:text-slate-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-900 mb-1.5">
                Senha do Proprietário
              </label>
              <div className="relative">
                <input
                  type={showOwnerPassword ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  value={ownerPassword}
                  onChange={(e) => {
                    setOwnerPassword(e.target.value);
                    setOwnerErrorMsg(null);
                  }}
                  placeholder="Digite sua senha"
                  className="w-full min-h-[46px] bg-white border-2 border-slate-300 focus:border-amber-600 rounded-xl pl-3.5 pr-12 py-2.5 text-sm text-slate-950 font-semibold placeholder:text-slate-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowOwnerPassword((v) => !v)}
                  className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 rounded-lg text-slate-700 hover:text-slate-950 flex items-center justify-center cursor-pointer"
                  aria-label={showOwnerPassword ? 'Ocultar senha' : 'Mostrar senha'}
                >
                  {showOwnerPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={ownerLoading || !ownerUsername.trim() || !ownerPassword}
              className="min-h-[48px] w-full py-3 px-4 bg-amber-500 hover:bg-amber-400 border-2 border-amber-600 disabled:bg-slate-200 disabled:text-slate-600 disabled:border-slate-300 disabled:cursor-not-allowed text-slate-950 font-black rounded-xl text-xs sm:text-sm uppercase tracking-wider flex items-center justify-center gap-2 shadow-md active:scale-[0.98] transition-all cursor-pointer whitespace-nowrap"
            >
              {ownerLoading ? (
                <span>Autenticando Conta...</span>
              ) : (
                <>
                  <UserCheck className="w-5 h-5 stroke-[2.5]" />
                  <span>Entrar como Proprietário</span>
                </>
              )}
            </button>

            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] w-full py-2.5 px-3 bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 text-slate-900 text-sm font-bold rounded-xl flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <span>Cancelar</span>
              </button>
            )}
          </form>
        )}

        {/* ============================================================================ */}
        {/* MODO 1: FLUXO DE LOGIN POR PIN (EQUIPE / GERENTE) */}
        {/* ============================================================================ */}
        {mode === 'login' && (
          <form onSubmit={handleSubmitPinLogin} className="space-y-3.5">
            {attendants.length > 0 ? (
              <div>
                <label className="block text-xs font-bold text-slate-900 mb-1.5">
                  Selecione o Colaborador ou Gerente
                </label>
                <select
                  value={selectedAttendantId}
                  onChange={(e) => setSelectedAttendantId(e.target.value)}
                  className="w-full min-h-[44px] bg-white border-2 border-slate-300 rounded-xl px-3 py-2.5 text-sm text-slate-950 font-bold focus:outline-none focus:border-amber-600 transition-colors shadow-2xs"
                >
                  <option value="">-- Detectar Automaticamente pelo PIN --</option>
                  {attendants.map((att) => (
                    <option key={att.id} value={att.id}>
                      {att.name} ({roleLabels[att.role] || att.role})
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="p-3 bg-slate-100 rounded-2xl border-2 border-slate-300 text-xs text-slate-900 font-semibold flex items-center gap-2.5 shadow-2xs">
                <Shield className="w-4 h-4 text-amber-800 shrink-0" />
                <span>Digite o PIN do gerente ou colaborador cadastrado no quiosque.</span>
              </div>
            )}

            {/* Visor do PIN */}
            <div>
              <label className="block text-xs font-bold text-slate-900 mb-1.5">
                PIN de Segurança (4 a 6 dígitos)
              </label>
              <div className="w-full bg-slate-100 border-2 border-slate-400 rounded-2xl px-4 py-3 text-center text-2xl tracking-widest font-mono tabular-nums font-black text-slate-950 min-h-[52px] flex items-center justify-center shadow-inner">
                {pin ? (
                  pin.replace(/./g, '•')
                ) : (
                  <span className="text-xs text-slate-700 font-sans tracking-normal font-bold">
                    Digite o PIN no teclado abaixo
                  </span>
                )}
              </div>
            </div>

            {/* Mensagem de Erro + Atalho se bloqueado por Senha Inicial do Proprietário */}
            {errorMsg && (
              <div className="p-3 bg-rose-50 border-2 border-rose-400 rounded-xl space-y-2 text-rose-950 text-xs font-bold shadow-2xs">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                  <span className="break-words">{errorMsg}</span>
                </div>
                {pinBlockedByOwnerPassword && (
                  <button
                    type="button"
                    onClick={() => {
                      setMode('owner');
                      setErrorMsg(null);
                    }}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 border-2 border-amber-600 text-slate-950 font-black text-xs cursor-pointer whitespace-nowrap"
                  >
                    Entrar como Proprietário Agora
                  </button>
                )}
              </div>
            )}

            {/* Teclado Numérico 3x4 */}
            <div className="grid grid-cols-3 gap-2 pt-1">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'].map((btn) => (
                <button
                  key={btn}
                  type="button"
                  onClick={() => {
                    if (btn === 'C') setPin('');
                    else if (btn === '⌫') handleDelete();
                    else handleKeyPress(btn);
                  }}
                  className="min-h-[48px] py-3 bg-slate-100 hover:bg-slate-200 active:bg-amber-100 active:scale-95 border-2 border-slate-300 text-slate-950 rounded-xl text-lg font-black font-mono tabular-nums transition-all shadow-2xs cursor-pointer flex items-center justify-center"
                >
                  {btn}
                </button>
              ))}
            </div>

            <button
              type="submit"
              disabled={loading || pin.length < 4}
              className="min-h-[48px] w-full mt-2 py-3 px-4 bg-amber-500 hover:bg-amber-400 border-2 border-amber-600 disabled:bg-slate-200 disabled:text-slate-600 disabled:border-slate-300 disabled:cursor-not-allowed text-slate-950 font-black rounded-xl text-sm uppercase tracking-wider flex items-center justify-center gap-2 shadow-md active:scale-[0.98] transition-all cursor-pointer whitespace-nowrap"
            >
              {loading ? (
                <span>Verificando PIN...</span>
              ) : (
                <>
                  <UserCheck className="w-5 h-5 stroke-[2.5]" />
                  <span>Entrar com PIN</span>
                </>
              )}
            </button>

            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] w-full py-2.5 px-3 bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 text-slate-900 text-sm font-bold rounded-xl flex items-center justify-center gap-1.5 transition-colors cursor-pointer shadow-2xs"
              >
                <span>Cancelar</span>
              </button>
            )}
          </form>
        )}

        {/* ============================================================================ */}
        {/* MODO 2: FLUXO DE PAREAMENTO DO CELULAR DO ATENDENTE */}
        {/* ============================================================================ */}
        {mode === 'pairing' && (
          <form onSubmit={handleRedeemPairing} className="space-y-4">
            <div className="p-3.5 bg-amber-50 border-2 border-amber-400 rounded-2xl text-xs text-slate-950 font-semibold space-y-1">
              <p className="font-black text-amber-950 flex items-center gap-1.5">
                <Smartphone className="w-4 h-4 text-amber-800" />
                <span>Autorização de Aparelho Móvel</span>
              </p>
              <p>Digite o código no formato <strong>PRK-XXXXXXXX</strong> gerado pelo responsável do quiosque no painel dele.</p>
            </div>

            {pairingErrorMsg && (
              <div className="p-3 bg-rose-50 border-2 border-rose-400 rounded-xl flex items-center gap-2 text-rose-950 text-xs font-bold shadow-2xs">
                <AlertCircle className="w-4 h-4 text-rose-700 shrink-0" />
                <span className="break-words">{pairingErrorMsg}</span>
              </div>
            )}

            {pairingSuccessMsg && (
              <div className="p-3.5 bg-emerald-50 border-2 border-emerald-400 rounded-xl flex items-center gap-2 text-emerald-950 text-xs font-bold shadow-2xs">
                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                <span className="break-words">{pairingSuccessMsg}</span>
              </div>
            )}

            <div>
              <label className="block text-xs font-bold text-slate-900 mb-1.5">
                Código de Pareamento <span className="text-rose-700 font-black">*</span>
              </label>
              <input
                type="text"
                required
                maxLength={PAIRING_CODE_MAX_LENGTH}
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                value={pairingCode}
                onChange={handlePairingCodeChange}
                onPaste={handlePairingCodePaste}
                placeholder="Ex: PRK-4107D37A"
                className="w-full min-h-[52px] bg-white border-2 border-slate-400 focus:border-amber-600 text-slate-950 placeholder:text-slate-500 font-mono tabular-nums text-2xl font-black text-center tracking-widest rounded-2xl uppercase shadow-inner focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-900 mb-1.5">
                Identificação / Nome deste Celular <span className="text-rose-700 font-black">*</span>
              </label>
              <input
                type="text"
                required
                value={pairingDeviceLabel}
                onChange={(e) => setPairingDeviceLabel(e.target.value)}
                placeholder="Ex: iPhone 14 do Lucas"
                className="w-full min-h-[44px] bg-white border-2 border-slate-300 text-slate-950 font-bold text-sm placeholder:text-slate-500 rounded-xl px-3 py-2.5 focus:outline-none focus:border-amber-600"
              />
            </div>

            <button
              type="submit"
              disabled={pairingLoading || !pairingCode.trim()}
              className="min-h-[48px] w-full py-3 px-4 bg-amber-500 hover:bg-amber-400 border-2 border-amber-600 disabled:bg-slate-200 disabled:text-slate-600 disabled:border-slate-300 disabled:cursor-not-allowed text-slate-950 font-black rounded-xl text-sm uppercase tracking-wider flex items-center justify-center gap-2 shadow-md active:scale-[0.98] transition-all cursor-pointer whitespace-nowrap"
            >
              {pairingLoading ? (
                <span>Validando Código...</span>
              ) : (
                <>
                  <Check className="w-5 h-5 stroke-[2.5]" />
                  <span>Confirmar Pareamento</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setMode('login');
                setPairingErrorMsg(null);
                setPairingSuccessMsg(null);
              }}
              className="min-h-[44px] w-full py-2.5 px-3 bg-slate-100 hover:bg-slate-200 border-2 border-slate-300 text-slate-900 text-sm font-bold rounded-xl flex items-center justify-center gap-1.5 transition-colors cursor-pointer shadow-2xs"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Voltar para Entrada com PIN</span>
            </button>
          </form>
        )}
      </div>
    </div>
  );
};
