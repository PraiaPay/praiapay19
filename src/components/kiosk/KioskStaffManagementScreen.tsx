import React, { useState, useEffect } from 'react';
import {
  Users,
  Shield,
  UserPlus,
  Key,
  Unlock,
  Umbrella,
  CheckCircle2,
  AlertTriangle,
  FileText,
  Lock,
  Edit2,
  Trash2,
  X,
  Check,
  Smartphone,
  Bell,
  QrCode,
  Star,
  RefreshCw,
  Plus,
  Radio,
  Clock,
  ArrowRight,
  ShieldAlert,
} from 'lucide-react';
import { KioskProfile } from '../../data/kiosksData';
import { operationsApiClient } from '../../services/operationsApiClient';
import { KioskAttendantLoginModal } from './KioskAttendantLoginModal';
import { ManagerPinAuthModal } from './ManagerPinAuthModal';

interface KioskStaffManagementScreenProps {
  activeKiosk: KioskProfile;
  currentAttendant?: { id: string; name: string; role: string } | null;
  onRefresh: () => void;
}

export const KioskStaffManagementScreen: React.FC<KioskStaffManagementScreenProps> = ({
  activeKiosk,
  currentAttendant,
  onRefresh,
}) => {
  const [attendants, setAttendants] = useState<any[]>([]);
  const [devices, setDevices] = useState<any[]>([]);
  const [notificationTarget, setNotificationTarget] = useState<'todos' | 'responsavel_apenas'>('todos');
  const [assignments, setAssignments] = useState<Record<number, any>>({});
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [activeTab, setActiveTab] = useState<'equipe' | 'aparelhos' | 'notificacoes' | 'guarda_sol' | 'auditoria'>('equipe');

  // Loading and Error / Success Feedback
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // New Attendant Form State
  const [showAddModal, setShowAddModal] = useState<boolean>(false);
  const [showAuthModal, setShowAuthModal] = useState<boolean>(false);
  const [newName, setNewName] = useState<string>('');
  const [newPin, setNewPin] = useState<string>('');
  const [newRole, setNewRole] = useState<'gerente' | 'supervisor' | 'atendente'>('atendente');

  // Edit & Delete Attendant with Manager PIN
  const [editingAttendant, setEditingAttendant] = useState<any | null>(null);
  const [showEditModal, setShowEditModal] = useState<boolean>(false);
  const [editName, setEditName] = useState<string>('');
  const [editRole, setEditRole] = useState<'gerente' | 'supervisor' | 'atendente'>('atendente');
  const [editStatus, setEditStatus] = useState<'ativo' | 'inativo'>('ativo');
  const [editStaffPinModalOpen, setEditStaffPinModalOpen] = useState<boolean>(false);
  const [deleteAttendantItem, setDeleteAttendantItem] = useState<any | null>(null);

  // Pairing Device Modal State
  const [showPairingModal, setShowPairingModal] = useState<boolean>(false);
  const [selectedAttendantForPairing, setSelectedAttendantForPairing] = useState<string>('');
  const [pairingDeviceLabel, setPairingDeviceLabel] = useState<string>('');
  const [pairingIsManagerDevice, setPairingIsManagerDevice] = useState<boolean>(false);
  const [generatedTicket, setGeneratedTicket] = useState<{ ticketCode: string; expiresAt: number } | null>(null);
  const [ticketCountdown, setTicketCountdown] = useState<number>(600); // 10 min
  const [isGeneratingTicket, setIsGeneratingTicket] = useState<boolean>(false);

  // Device Pairing Simulation / Redemption State
  const [simulatedDeviceId, setSimulatedDeviceId] = useState<string>('');
  const [simulatedDeviceLabel, setSimulatedDeviceLabel] = useState<string>('');
  const [isRedeeming, setIsRedeeming] = useState<boolean>(false);

  // Admin Pin Auth Modal for Device Actions
  const [pendingDeviceAction, setPendingDeviceAction] = useState<{
    type: 'toggle_status' | 'remove' | 'set_manager' | 'save_notif' | 'create_ticket';
    device?: any;
    newStatus?: 'ativo' | 'desativado';
    targetNotif?: 'todos' | 'responsavel_apenas';
  } | null>(null);

  // Assignment Modal
  const [assigningUmbrella, setAssigningUmbrella] = useState<number | null>(null);
  const [selectedAttendantForUmbrella, setSelectedAttendantForUmbrella] = useState<string>('');

  const canManage = !currentAttendant || ['proprietario', 'gerente', 'supervisor'].includes(currentAttendant.role);

  useEffect(() => {
    loadData();
  }, [activeKiosk.id]);

  // Countdown timer for pairing ticket
  useEffect(() => {
    if (!generatedTicket) return;

    const interval = setInterval(() => {
      const remainingSec = Math.max(0, Math.floor((generatedTicket.expiresAt - Date.now()) / 1000));
      setTicketCountdown(remainingSec);
      if (remainingSec === 0) {
        clearInterval(interval);
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [generatedTicket]);

  const loadData = async () => {
    setIsLoading(true);
    try {
      const [attRes, assignRes, auditRes, devRes, notifRes] = await Promise.all([
        operationsApiClient.getAttendants(activeKiosk.id),
        operationsApiClient.getUmbrellaAssignments(activeKiosk.id),
        canManage ? operationsApiClient.getAuditLogs(activeKiosk.id, 50) : Promise.resolve({ success: true, data: [] }),
        canManage ? operationsApiClient.getAuthorizedDevices(activeKiosk.id) : Promise.resolve({ success: true, data: [] }),
        operationsApiClient.getNotificationConfig(activeKiosk.id),
      ]);

      if (attRes.success && attRes.data) setAttendants(attRes.data);
      if (assignRes.success && assignRes.data) setAssignments(assignRes.data);
      if (auditRes.success && auditRes.data) setAuditLogs(auditRes.data);
      if (devRes.success && devRes.data) setDevices(devRes.data);
      if (notifRes.success && notifRes.data?.notificationTarget) {
        setNotificationTarget(notifRes.data.notificationTarget);
      }
    } catch {
      // Ignora falhas não críticas
    } finally {
      setIsLoading(false);
    }
  };

  const submitCreateAttendant = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!newName.trim() || newName.trim().length < 2) {
      setErrorMsg('Nome completo do colaborador é obrigatório (mínimo 2 caracteres).');
      return;
    }

    if (!/^\d{4,6}$/.test(newPin.trim())) {
      setErrorMsg('O PIN deve conter entre 4 e 6 dígitos numéricos.');
      return;
    }

    const res = await operationsApiClient.createAttendant(activeKiosk.id, {
      name: newName.trim(),
      pin: newPin.trim(),
      role: newRole,
    });

    if (res.success) {
      setSuccessMsg('Atendente cadastrado com sucesso!');
      setNewName('');
      setNewPin('');
      setShowAddModal(false);
      loadData();
      onRefresh();
    } else {
      if (res.errorMessage?.includes('Autenticação') || res.errorMessage?.includes('Sessão')) {
        setShowAuthModal(true);
      } else {
        setErrorMsg(res.errorMessage || 'Erro ao cadastrar atendente.');
      }
    }
  };

  const handleCreateAttendant = async (e: React.FormEvent) => {
    e.preventDefault();
    const hasToken = operationsApiClient.getOperatorToken(activeKiosk.id);
    if (!hasToken) {
      setShowAuthModal(true);
      return;
    }
    await submitCreateAttendant();
  };

  const handleOpenEditModal = (att: any) => {
    setEditingAttendant(att);
    setEditName(att.name);
    setEditRole(att.role === 'proprietario' ? 'gerente' : att.role);
    setEditStatus(att.status || 'ativo');
    setErrorMsg(null);
    setShowEditModal(true);
  };

  const handleStartEditSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editName.trim() || editName.trim().length < 2) {
      setErrorMsg('Nome do colaborador é obrigatório (mínimo 2 caracteres).');
      return;
    }
    setErrorMsg(null);
    setEditStaffPinModalOpen(true);
  };

  const submitEditStaffWithPin = async (managerPin: string) => {
    if (!editingAttendant) return { success: false, errorMessage: 'Nenhum funcionário selecionado.' };
    const res = await operationsApiClient.updateAttendant(
      activeKiosk.id,
      editingAttendant.id,
      {
        name: editName.trim(),
        role: editingAttendant.role === 'proprietario' ? 'proprietario' : editRole,
        status: editStatus,
      },
      managerPin
    );

    if (!res.success) {
      return {
        success: false,
        errorMessage: res.errorMessage,
        locked: res.locked,
        lockedRemainingSeconds: res.lockedRemainingSeconds,
        remainingAttempts: res.remainingAttempts,
      };
    }

    setSuccessMsg(`Colaborador "${editName.trim()}" atualizado com sucesso!`);
    setShowEditModal(false);
    setEditingAttendant(null);
    setEditStaffPinModalOpen(false);
    loadData();
    onRefresh();
    setTimeout(() => setSuccessMsg(null), 3500);
    return { success: true };
  };

  const submitDeleteStaffWithPin = async (managerPin: string) => {
    if (!deleteAttendantItem) return { success: false, errorMessage: 'Nenhum funcionário selecionado.' };
    const res = await operationsApiClient.deleteAttendant(
      activeKiosk.id,
      deleteAttendantItem.id,
      managerPin
    );

    if (!res.success) {
      return {
        success: false,
        errorMessage: res.errorMessage,
        locked: res.locked,
        lockedRemainingSeconds: res.lockedRemainingSeconds,
        remainingAttempts: res.remainingAttempts,
      };
    }

    setSuccessMsg(`Colaborador "${deleteAttendantItem.name}" excluído com sucesso!`);
    setDeleteAttendantItem(null);
    loadData();
    onRefresh();
    setTimeout(() => setSuccessMsg(null), 3500);
    return { success: true };
  };

  const handleToggleStatus = async (attendantId: string, currentStatus: string) => {
    const nextStatus = currentStatus === 'ativo' ? 'inativo' : 'ativo';
    const res = await operationsApiClient.updateAttendantStatus(activeKiosk.id, attendantId, nextStatus, 'Alteração gerencial de status');
    if (res.success) {
      loadData();
      onRefresh();
    }
  };

  const handleResetPin = async (attendantId: string) => {
    const pin = prompt('Digite o novo PIN de 4 dígitos para este atendente:');
    if (!pin || pin.length < 4) return;
    const res = await operationsApiClient.resetAttendantPin(activeKiosk.id, attendantId, pin.trim());
    if (res.success) {
      alert('PIN redefinido com sucesso!');
      loadData();
    } else {
      alert(res.errorMessage || 'Erro ao redefinir PIN.');
    }
  };

  const handleUnlockAccount = async (attendantId: string) => {
    const res = await operationsApiClient.unlockAttendantAccount(activeKiosk.id, attendantId);
    if (res.success) {
      alert('Conta desbloqueada com sucesso!');
      loadData();
    } else {
      alert(res.errorMessage || 'Erro ao desbloquear conta.');
    }
  };

  const handleAssignUmbrella = async (umbrellaNum: number, attendantId: string | null) => {
    const res = await operationsApiClient.assignUmbrella(activeKiosk.id, umbrellaNum, attendantId);
    if (res.success) {
      loadData();
      setAssigningUmbrella(null);
      onRefresh();
    } else {
      alert(res.errorMessage || 'Erro ao atribuir guarda-sol.');
    }
  };

  // ============================================================================
  // DISPOSITIVOS MÓVEIS (CELULARES AUTORIZADOS) & NOTIFICAÇÕES (ETAPA 3)
  // ============================================================================

  const handleToggleDeviceStatus = async (device: any) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    const nextStatus = device.status === 'ativo' ? 'desativado' : 'ativo';

    const res = await operationsApiClient.updateDeviceStatus(activeKiosk.id, device.deviceId, nextStatus);
    if (res.success) {
      setSuccessMsg(`Status do celular "${device.deviceLabel}" alterado para ${nextStatus.toUpperCase()}.`);
      loadData();
      setTimeout(() => setSuccessMsg(null), 3500);
    } else {
      if (res.statusCode === 403 || res.errorMessage?.includes('Acesso negado')) {
        setPendingDeviceAction({ type: 'toggle_status', device, newStatus: nextStatus });
      } else {
        setErrorMsg(res.errorMessage || 'Erro ao atualizar status do celular.');
      }
    }
  };

  const handleRemoveDevice = async (device: any) => {
    if (!window.confirm(`Deseja remover definitivamente o celular "${device.deviceLabel}"?`)) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    const res = await operationsApiClient.removeAuthorizedDevice(activeKiosk.id, device.deviceId);
    if (res.success) {
      setSuccessMsg(`Celular "${device.deviceLabel}" removido com sucesso.`);
      loadData();
      setTimeout(() => setSuccessMsg(null), 3500);
    } else {
      if (res.statusCode === 403 || res.errorMessage?.includes('Acesso negado')) {
        setPendingDeviceAction({ type: 'remove', device });
      } else {
        setErrorMsg(res.errorMessage || 'Erro ao remover celular.');
      }
    }
  };

  const handleSetManagerDevice = async (device: any) => {
    if (!window.confirm(`Deseja definir "${device.deviceLabel}" como o APARELHO PRINCIPAL DO RESPONSÁVEL?`)) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    const res = await operationsApiClient.setManagerDevice(activeKiosk.id, device.deviceId);
    if (res.success) {
      setSuccessMsg(`"${device.deviceLabel}" agora é o Aparelho Principal do Responsável.`);
      loadData();
      setTimeout(() => setSuccessMsg(null), 3500);
    } else {
      if (res.statusCode === 403 || res.errorMessage?.includes('Acesso negado')) {
        setPendingDeviceAction({ type: 'set_manager', device });
      } else {
        setErrorMsg(res.errorMessage || 'Erro ao transferir aparelho principal.');
      }
    }
  };

  const handleSaveNotificationConfig = async (target: 'todos' | 'responsavel_apenas') => {
    setErrorMsg(null);
    setSuccessMsg(null);

    const res = await operationsApiClient.updateNotificationConfig(activeKiosk.id, target);
    if (res.success && res.data) {
      setNotificationTarget(res.data.notificationTarget);
      setSuccessMsg('Configuração de notificações salva com sucesso!');
      setTimeout(() => setSuccessMsg(null), 3500);
    } else {
      if (res.statusCode === 403 || res.errorMessage?.includes('Acesso negado')) {
        setPendingDeviceAction({ type: 'save_notif', targetNotif: target });
      } else {
        setErrorMsg(res.errorMessage || 'Erro ao salvar configuração de notificações.');
      }
    }
  };

  const handleStartPairingModal = () => {
    setSelectedAttendantForPairing('');
    setPairingDeviceLabel('');
    setPairingIsManagerDevice(false);
    setGeneratedTicket(null);
    setErrorMsg(null);
    setShowPairingModal(true);
  };

  const handleGeneratePairingCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsGeneratingTicket(true);
    setErrorMsg(null);

    const selectedAtt = attendants.find((a) => a.id === selectedAttendantForPairing);

    const res = await operationsApiClient.createPairingTicket(activeKiosk.id, {
      attendantId: selectedAttendantForPairing || undefined,
      attendantName: selectedAtt ? selectedAtt.name : undefined,
      isManagerDevice: pairingIsManagerDevice,
      deviceLabel: pairingDeviceLabel.trim() || undefined,
      ttlMinutes: 10,
    });

    setIsGeneratingTicket(false);

    if (res.success && res.data) {
      setGeneratedTicket(res.data);
      setTicketCountdown(600);
      // Auto-preenche simulador para facilidade de testes
      const autoDevId = `DEV_${pairingDeviceLabel.replace(/\s+/g, '_').toUpperCase() || 'CEL'}_${Math.random().toString(36).substring(2, 6)}`;
      setSimulatedDeviceId(autoDevId);
      setSimulatedDeviceLabel(pairingDeviceLabel.trim() || `Celular ${selectedAtt ? selectedAtt.name : 'Atendente'}`);
    } else {
      if (res.statusCode === 403 || res.errorMessage?.includes('Acesso negado')) {
        setPendingDeviceAction({ type: 'create_ticket' });
      } else {
        setErrorMsg(res.errorMessage || 'Erro ao gerar código de pareamento.');
      }
    }
  };

  const handleRedeemPairingSimulated = async () => {
    if (!generatedTicket) return;
    setIsRedeeming(true);
    setErrorMsg(null);

    const res = await operationsApiClient.redeemPairingTicket(activeKiosk.id, {
      ticketCode: generatedTicket.ticketCode,
      deviceId: simulatedDeviceId || `DEV_${Date.now()}`,
      deviceLabel: simulatedDeviceLabel || 'Celular do Atendente',
    });

    setIsRedeeming(false);

    if (res.success) {
      setSuccessMsg('✅ Celular vinculado e autorizado com sucesso no quiosque!');
      setShowPairingModal(false);
      setGeneratedTicket(null);
      loadData();
      onRefresh();
      setTimeout(() => setSuccessMsg(null), 3500);
    } else {
      setErrorMsg(res.errorMessage || 'Erro ao resgatar código de pareamento.');
    }
  };

  const submitPendingDeviceActionWithPin = async (managerPin: string) => {
    if (!pendingDeviceAction) return { success: false, errorMessage: 'Nenhuma ação pendente.' };

    // Gera ticket administrativo temporário
    const actionTypeMap: Record<string, 'manage_devices' | 'transfer_manager' | 'update_notifications'> = {
      toggle_status: 'manage_devices',
      remove: 'manage_devices',
      set_manager: 'transfer_manager',
      save_notif: 'update_notifications',
      create_ticket: 'manage_devices',
    };

    const action = actionTypeMap[pendingDeviceAction.type] || 'manage_devices';
    const ticketRes = await operationsApiClient.createAdminActionTicket(activeKiosk.id, managerPin, action);

    if (!ticketRes.success) {
      return {
        success: false,
        errorMessage: ticketRes.errorMessage,
        locked: ticketRes.locked,
        lockedRemainingSeconds: ticketRes.lockedRemainingSeconds,
      };
    }

    // Executa a ação original após obter ticket de autorização
    if (pendingDeviceAction.type === 'toggle_status' && pendingDeviceAction.device && pendingDeviceAction.newStatus) {
      await operationsApiClient.updateDeviceStatus(activeKiosk.id, pendingDeviceAction.device.deviceId, pendingDeviceAction.newStatus);
    } else if (pendingDeviceAction.type === 'remove' && pendingDeviceAction.device) {
      await operationsApiClient.removeAuthorizedDevice(activeKiosk.id, pendingDeviceAction.device.deviceId);
    } else if (pendingDeviceAction.type === 'set_manager' && pendingDeviceAction.device) {
      await operationsApiClient.setManagerDevice(activeKiosk.id, pendingDeviceAction.device.deviceId);
    } else if (pendingDeviceAction.type === 'save_notif' && pendingDeviceAction.targetNotif) {
      await operationsApiClient.updateNotificationConfig(activeKiosk.id, pendingDeviceAction.targetNotif);
    } else if (pendingDeviceAction.type === 'create_ticket') {
      setShowPairingModal(true);
    }

    setPendingDeviceAction(null);
    loadData();
    setSuccessMsg('Ação administrativa autorizada e concluída!');
    setTimeout(() => setSuccessMsg(null), 3500);
    return { success: true };
  };

  const roleLabels: Record<string, string> = {
    proprietario: 'Proprietário',
    gerente: 'Gerente',
    supervisor: 'Supervisor',
    atendente: 'Atendente',
  };

  const totalUmbrellas = activeKiosk.totalUmbrellas || 40;
  const umbrellaNumbers = Array.from({ length: totalUmbrellas }, (_, i) => i + 1);

  const formatCountdown = (totalSeconds: number) => {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  return (
    <div className="w-full h-full flex flex-col p-3 sm:p-5 bg-slate-100 text-slate-950 overflow-y-auto no-scrollbar">
      {/* 1. CABEÇALHO DA SEÇÃO: EQUIPE & APARELHOS */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between pb-4 border-b-2 border-slate-300 gap-3 shrink-0">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-amber-100 border-2 border-amber-400 text-amber-900 flex items-center justify-center font-bold shrink-0">
            <Users className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-base sm:text-lg font-black text-slate-950">Equipe & Aparelhos</h1>
            <p className="text-xs font-medium text-slate-700">
              Gestão de colaboradores, celulares autorizados, notificações e guarda-sóis
            </p>
          </div>
        </div>

        {canManage && (
          <div className="flex items-center gap-2 w-full sm:w-auto">
            {activeTab === 'equipe' && (
              <button
                onClick={() => setShowAddModal(true)}
                className="w-full sm:w-auto min-h-[44px] px-4 py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 border-2 border-amber-600 rounded-xl text-sm font-black uppercase tracking-wider flex items-center justify-center gap-1.5 shadow-sm transition-all cursor-pointer"
              >
                <UserPlus className="w-4 h-4 stroke-[2.5]" />
                <span>Novo Atendente</span>
              </button>
            )}

            {activeTab === 'aparelhos' && (
              <button
                onClick={handleStartPairingModal}
                className="w-full sm:w-auto min-h-[44px] px-4 py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 border-2 border-amber-600 rounded-xl text-sm font-black uppercase tracking-wider flex items-center justify-center gap-1.5 shadow-sm transition-all cursor-pointer"
              >
                <QrCode className="w-4 h-4 stroke-[2.5]" />
                <span>Cadastrar Novo Aparelho</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* 2. ABAS DE NAVEGAÇÃO DA SEÇÃO */}
      <div className="flex items-center gap-1.5 mt-4 border-b-2 border-slate-300 pb-3 overflow-x-auto no-scrollbar shrink-0">
        <button
          onClick={() => setActiveTab('equipe')}
          className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-bold transition-all whitespace-nowrap cursor-pointer flex items-center gap-1.5 border-2 ${
            activeTab === 'equipe'
              ? 'bg-amber-500 text-slate-950 border-amber-600 shadow-sm font-black'
              : 'bg-white border-slate-300 text-slate-900 hover:bg-slate-200'
          }`}
        >
          <Users className="w-4 h-4" />
          <span>Equipe ({attendants.length})</span>
        </button>

        <button
          onClick={() => setActiveTab('aparelhos')}
          className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-bold transition-all whitespace-nowrap cursor-pointer flex items-center gap-1.5 border-2 ${
            activeTab === 'aparelhos'
              ? 'bg-amber-500 text-slate-950 border-amber-600 shadow-sm font-black'
              : 'bg-white border-slate-300 text-slate-900 hover:bg-slate-200'
          }`}
        >
          <Smartphone className="w-4 h-4" />
          <span>Celulares Autorizados ({devices.length})</span>
        </button>

        <button
          onClick={() => setActiveTab('notificacoes')}
          className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-bold transition-all whitespace-nowrap cursor-pointer flex items-center gap-1.5 border-2 ${
            activeTab === 'notificacoes'
              ? 'bg-amber-500 text-slate-950 border-amber-600 shadow-sm font-black'
              : 'bg-white border-slate-300 text-slate-900 hover:bg-slate-200'
          }`}
        >
          <Bell className="w-4 h-4" />
          <span>Notificações</span>
        </button>

        <button
          onClick={() => setActiveTab('guarda_sol')}
          className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-bold transition-all whitespace-nowrap cursor-pointer flex items-center gap-1.5 border-2 ${
            activeTab === 'guarda_sol'
              ? 'bg-amber-500 text-slate-950 border-amber-600 shadow-sm font-black'
              : 'bg-white border-slate-300 text-slate-900 hover:bg-slate-200'
          }`}
        >
          <Umbrella className="w-4 h-4" />
          <span>Atribuição de Guarda-Sóis</span>
        </button>

        {canManage && (
          <button
            onClick={() => setActiveTab('auditoria')}
            className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-bold transition-all whitespace-nowrap cursor-pointer flex items-center gap-1.5 border-2 ${
              activeTab === 'auditoria'
                ? 'bg-amber-500 text-slate-950 border-amber-600 shadow-sm font-black'
                : 'bg-white border-slate-300 text-slate-900 hover:bg-slate-200'
            }`}
          >
            <FileText className="w-4 h-4" />
            <span>Auditoria</span>
          </button>
        )}
      </div>

      {/* FEEDBACK DE SUCESSO / ERRO */}
      {successMsg && (
        <div className="mt-4 p-3.5 bg-emerald-50 border-2 border-emerald-500 text-emerald-950 rounded-2xl text-sm flex items-center gap-2 shadow-2xs font-bold">
          <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div className="mt-4 p-3.5 bg-rose-50 border-2 border-rose-500 text-rose-950 rounded-2xl text-sm flex items-center gap-2 shadow-2xs font-bold">
          <AlertTriangle className="w-5 h-5 text-rose-700 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* ============================================================================ */}
      {/* TAB 1: EQUIPE (COLABORADORES) */}
      {/* ============================================================================ */}
      {activeTab === 'equipe' && (
        <div className="mt-4 flex flex-col gap-3">
          {attendants.length === 0 ? (
            <div className="p-8 bg-white border-2 border-slate-300 rounded-2xl text-center text-slate-700">
              <Users className="w-10 h-10 mx-auto text-slate-500 mb-2 stroke-1.5" />
              <p className="text-sm font-black text-slate-950">Nenhum atendente cadastrado no quiosque</p>
              <p className="text-xs font-medium text-slate-700 mt-1">Clique em "Novo Atendente" para cadastrar membros da equipe.</p>
            </div>
          ) : (
            attendants.map((att) => {
              const isLocked = Number(att.locked_until) > Date.now();
              return (
                <div
                  key={att.id}
                  className="w-full p-4 bg-white border-2 border-slate-300 hover:border-slate-400 rounded-2xl flex flex-col justify-between shadow-xs"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
                      <span className="text-xs font-black text-amber-950 px-2.5 py-1 bg-amber-100 border border-amber-400 rounded-lg">
                        {roleLabels[att.role] || att.role}
                      </span>
                      <span
                        className={`text-xs font-black px-2.5 py-1 rounded-full uppercase tracking-wider border ${
                          att.status === 'ativo'
                            ? 'bg-emerald-100 text-emerald-950 border-emerald-500'
                            : 'bg-amber-100 text-amber-950 border-amber-500'
                        }`}
                      >
                        {att.status}
                      </span>
                    </div>
                    <h3 className="text-base font-black text-slate-950 mb-0.5 break-words">{att.name}</h3>
                    <p className="text-xs font-mono font-semibold text-slate-700 break-all">ID Atendente: {att.id}</p>

                    {isLocked && (
                      <div className="mt-2 p-2.5 bg-rose-50 border-2 border-rose-500 rounded-xl text-xs text-rose-950 flex items-center gap-1.5 font-bold">
                        <Lock className="w-4 h-4 text-rose-700 shrink-0" />
                        <span>Conta temporariamente bloqueada por tentativas incorretas de PIN</span>
                      </div>
                    )}
                  </div>

                  {canManage && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-4 pt-3 border-t border-slate-200">
                      <button
                        onClick={() => handleToggleStatus(att.id, att.status)}
                        className="min-h-[44px] px-3 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-950 border border-slate-400 text-sm font-bold flex items-center justify-center gap-1 transition-colors cursor-pointer"
                        title="Pausar / Ativar Atendente"
                      >
                        {att.status === 'ativo' ? 'Pausar' : 'Ativar'}
                      </button>

                      <button
                        onClick={() => handleResetPin(att.id)}
                        className="min-h-[44px] px-3 py-2 rounded-xl bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-500 text-sm font-bold flex items-center justify-center gap-1 transition-colors cursor-pointer"
                      >
                        <Key className="w-4 h-4" />
                        <span>PIN</span>
                      </button>

                      <button
                        onClick={() => handleOpenEditModal(att)}
                        className="min-h-[44px] px-3 py-2 rounded-xl bg-sky-100 hover:bg-sky-200 text-sky-950 border border-sky-500 text-sm font-bold flex items-center justify-center gap-1 transition-colors cursor-pointer"
                      >
                        <Edit2 className="w-4 h-4" />
                        <span>Editar</span>
                      </button>

                      {att.role !== 'proprietario' && (
                        <button
                          onClick={() => setDeleteAttendantItem(att)}
                          className="min-h-[44px] px-3 py-2 rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-950 border border-rose-500 text-sm font-bold flex items-center justify-center gap-1 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                          <span>Excluir</span>
                        </button>
                      )}

                      {isLocked && (
                        <button
                          onClick={() => handleUnlockAccount(att.id)}
                          className="col-span-2 min-h-[44px] px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white border border-emerald-700 text-sm font-black flex items-center justify-center gap-1 transition-colors cursor-pointer"
                        >
                          <Unlock className="w-4 h-4" />
                          <span>Desbloquear Conta</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* ============================================================================ */}
      {/* TAB 2: CELULARES AUTORIZADOS (LISTA DE APARELHOS EM COLUNA ÚNICA) */}
      {/* ============================================================================ */}
      {activeTab === 'aparelhos' && (
        <div className="mt-4 flex flex-col gap-3">
          {/* Botão de Destaque para Cadastrar Novo Aparelho */}
          {canManage && (
            <button
              onClick={handleStartPairingModal}
              className="w-full min-h-[48px] py-3 px-4 bg-amber-500 hover:bg-amber-400 active:scale-[0.99] text-slate-950 font-black text-sm uppercase tracking-wider rounded-2xl flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer border-2 border-amber-600"
            >
              <QrCode className="w-5 h-5 stroke-[2.5]" />
              <span>Cadastrar Novo Aparelho</span>
            </button>
          )}

          {devices.length === 0 ? (
            <div className="p-8 bg-white border-2 border-slate-300 rounded-2xl text-center text-slate-700">
              <Smartphone className="w-10 h-10 mx-auto text-slate-500 mb-2 stroke-1.5" />
              <p className="text-sm font-black text-slate-950">Nenhum celular autorizado neste quiosque</p>
              <p className="text-xs font-medium text-slate-700 mt-1">
                Clique em "Cadastrar Novo Aparelho" para gerar o código de pareamento do atendente.
              </p>
            </div>
          ) : (
            devices.map((dev) => {
              const isActive = dev.status === 'ativo';
              const isManager = Boolean(dev.isManagerDevice);

              return (
                <div
                  key={dev.id || dev.deviceId}
                  className={`w-full p-4 rounded-2xl border-2 transition-all flex flex-col gap-3 shadow-xs ${
                    isManager
                      ? 'bg-amber-50 border-amber-500'
                      : isActive
                      ? 'bg-white border-slate-300'
                      : 'bg-slate-200 border-slate-400'
                  }`}
                >
                  {/* Linha 1: Nome do Aparelho + Badge Status */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div
                        className={`w-11 h-11 rounded-xl flex items-center justify-center font-bold text-sm shrink-0 border ${
                          isManager
                            ? 'bg-amber-500 text-slate-950 border-amber-600'
                            : isActive
                            ? 'bg-sky-100 text-sky-900 border-sky-400'
                            : 'bg-slate-300 text-slate-800 border-slate-400'
                        }`}
                      >
                        <Smartphone className="w-5 h-5" />
                      </div>

                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="text-base font-black text-slate-950 break-words">
                            {dev.deviceLabel || 'Celular Autorizado'}
                          </h3>
                        </div>
                        <p className="text-xs font-bold text-slate-800 break-words">
                          Atendente: <span className="text-amber-900 font-black">{dev.attendantName || 'Atendente não vinculado'}</span>
                        </p>
                      </div>
                    </div>

                    <span
                      className={`text-xs font-black px-2.5 py-1 rounded-full uppercase tracking-wider shrink-0 border ${
                        isActive
                          ? 'bg-emerald-100 text-emerald-950 border-emerald-500'
                          : 'bg-slate-300 text-slate-900 border-slate-500'
                      }`}
                    >
                      {dev.status}
                    </span>
                  </div>

                  {/* Linha 2: Identificação do Aparelho e Indicação de Aparelho Principal */}
                  <div className="flex items-center justify-between gap-2 text-xs flex-wrap bg-slate-100 p-2.5 rounded-xl border border-slate-300">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-xs font-mono font-semibold text-slate-800 break-all">
                        ID: {dev.deviceId}
                      </span>
                    </div>

                    {isManager && (
                      <span className="px-2.5 py-1 bg-amber-500 text-slate-950 border border-amber-600 text-xs font-black uppercase tracking-wider rounded-lg flex items-center gap-1 shrink-0">
                        <Star className="w-3.5 h-3.5 fill-slate-950" />
                        <span>Aparelho Principal (Responsável)</span>
                      </span>
                    )}
                  </div>

                  {/* Linha 3: Botões de Ação para cada Aparelho (Mínimo 48px de altura de toque) */}
                  {canManage && (
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t border-slate-200">
                      <button
                        onClick={() => handleToggleDeviceStatus(dev)}
                        className={`min-h-[48px] px-3 py-2.5 rounded-xl text-sm font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer border ${
                          isActive
                            ? 'bg-slate-200 hover:bg-slate-300 text-slate-950 border-slate-400'
                            : 'bg-emerald-600 hover:bg-emerald-700 text-white border-emerald-700 font-black'
                        }`}
                      >
                        <span>{isActive ? 'Desativar' : 'Reativar'}</span>
                      </button>

                      {!isManager && isActive && (
                        <button
                          onClick={() => handleSetManagerDevice(dev)}
                          className="min-h-[48px] px-3 py-2.5 rounded-xl bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-500 text-sm font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                          title="Transferir a função de aparelho principal para este celular"
                        >
                          <Star className="w-4 h-4" />
                          <span>Tornar Principal</span>
                        </button>
                      )}

                      <button
                        onClick={() => handleRemoveDevice(dev)}
                        className="min-h-[48px] px-3 py-2.5 rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-950 border border-rose-500 text-sm font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                        <span>Remover</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* ============================================================================ */}
      {/* TAB 3: CONFIGURAÇÃO DE NOTIFICAÇÕES DE NOVOS PEDIDOS */}
      {/* ============================================================================ */}
      {activeTab === 'notificacoes' && (
        <div className="mt-4 flex flex-col gap-4">
          <div className="p-4 sm:p-5 bg-white border-2 border-slate-300 rounded-2xl space-y-4 shadow-xs">
            <div>
              <div className="flex items-center gap-2 mb-1">
                <Bell className="w-5 h-5 text-amber-700" />
                <h2 className="text-base font-black text-slate-950">Notificações de Novos Pedidos</h2>
              </div>
              <p className="text-xs font-medium text-slate-700">
                Selecione qual aparelho ou grupo de celulares deverá receber os alertas sonoros e visuais de novos pedidos emitidos pelos clientes nos guarda-sóis.
              </p>
            </div>

            {/* APENAS DUAS OPÇÕES VÁLIDAS - CONFORME ESPECIFICAÇÃO EIXO REGRA DA ETAPA 3 */}
            <div className="flex flex-col gap-3 pt-2">
              {/* Opção 1 — Todos os celulares autorizados */}
              <label
                onClick={() => handleSaveNotificationConfig('todos')}
                className={`p-4 rounded-2xl border-2 transition-all flex items-start gap-3 cursor-pointer select-none ${
                  notificationTarget === 'todos'
                    ? 'bg-amber-50 border-amber-500 text-slate-950 shadow-xs'
                    : 'bg-slate-50 border-slate-300 text-slate-800 hover:border-slate-400'
                }`}
              >
                <input
                  type="radio"
                  name="notificationTarget"
                  value="todos"
                  checked={notificationTarget === 'todos'}
                  onChange={() => handleSaveNotificationConfig('todos')}
                  className="mt-1 w-5 h-5 accent-amber-600 cursor-pointer shrink-0"
                />
                <div>
                  <h3 className="text-sm font-black text-slate-950">
                    Opção 1 — Todos os celulares autorizados
                  </h3>
                  <p className="text-xs font-medium text-slate-700 mt-1 leading-relaxed">
                    Todos os aparelhos ativos recebem alertas sonoros e visuais de novos pedidos.
                  </p>
                </div>
              </label>

              {/* Opção 2 — Somente o celular do responsável */}
              <label
                onClick={() => handleSaveNotificationConfig('responsavel_apenas')}
                className={`p-4 rounded-2xl border-2 transition-all flex items-start gap-3 cursor-pointer select-none ${
                  notificationTarget === 'responsavel_apenas'
                    ? 'bg-amber-50 border-amber-500 text-slate-950 shadow-xs'
                    : 'bg-slate-50 border-slate-300 text-slate-800 hover:border-slate-400'
                }`}
              >
                <input
                  type="radio"
                  name="notificationTarget"
                  value="responsavel_apenas"
                  checked={notificationTarget === 'responsavel_apenas'}
                  onChange={() => handleSaveNotificationConfig('responsavel_apenas')}
                  className="mt-1 w-5 h-5 accent-amber-600 cursor-pointer shrink-0"
                />
                <div>
                  <h3 className="text-sm font-black text-slate-950">
                    Opção 2 — Somente o celular do responsável
                  </h3>
                  <p className="text-xs font-medium text-slate-700 mt-1 leading-relaxed">
                    Somente o aparelho principal recebe os alertas sonoros e visuais de novos pedidos. Os demais aparelhos continuam atualizando a lista de pedidos normalmente, sem alertas interruptivos.
                  </p>
                </div>
              </label>
            </div>

            <div className="pt-2">
              <button
                type="button"
                onClick={() => handleSaveNotificationConfig(notificationTarget)}
                className="w-full min-h-[48px] py-3 px-4 bg-amber-500 hover:bg-amber-400 active:scale-[0.99] text-slate-950 border-2 border-amber-600 font-black text-sm uppercase tracking-wider rounded-xl flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer"
              >
                <Check className="w-5 h-5 stroke-[2.5]" />
                <span>Salvar Configuração de Notificações</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ============================================================================ */}
      {/* TAB 4: ATRIBUIÇÃO OPERACIONAL DE GUARDA-SÓIS */}
      {/* ============================================================================ */}
      {activeTab === 'guarda_sol' && (
        <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3">
          {umbrellaNumbers.map((num) => {
            const assignment = assignments[num];
            const attendantName = assignment?.attendantName || 'Não Atribuído';
            const hasAttendant = Boolean(assignment?.attendantId);

            return (
              <div
                key={num}
                className={`p-3 rounded-2xl border-2 flex flex-col justify-between ${
                  hasAttendant
                    ? 'bg-amber-50 border-amber-500'
                    : 'bg-white border-slate-300'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-sm font-black text-slate-950 flex items-center gap-1">
                      <Umbrella className="w-4 h-4 text-amber-700" />
                      <span>GS #{num}</span>
                    </span>
                  </div>
                  <p className={`text-xs font-bold break-words mb-2 ${hasAttendant ? 'text-amber-900' : 'text-slate-700'}`}>{attendantName}</p>
                </div>

                {canManage && (
                  <div className="mt-2">
                    {assigningUmbrella === num ? (
                      <div className="space-y-1.5">
                        <select
                          className="w-full min-h-[44px] bg-white border-2 border-slate-400 rounded-xl px-2 py-1.5 text-xs font-semibold text-slate-950"
                          value={selectedAttendantForUmbrella}
                          onChange={(e) => setSelectedAttendantForUmbrella(e.target.value)}
                        >
                          <option value="">Sem Atribuído</option>
                          {attendants.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name}
                            </option>
                          ))}
                        </select>
                        <div className="flex gap-1.5">
                          <button
                            onClick={() => handleAssignUmbrella(num, selectedAttendantForUmbrella || null)}
                            className="flex-1 min-h-[44px] py-1.5 bg-amber-500 hover:bg-amber-400 text-slate-950 border border-amber-600 font-black rounded-xl text-xs cursor-pointer"
                          >
                            Salvar
                          </button>
                          <button
                            onClick={() => setAssigningUmbrella(null)}
                            className="min-h-[44px] min-w-[44px] px-2.5 py-1.5 bg-slate-200 hover:bg-slate-300 text-slate-950 border border-slate-400 font-black rounded-xl text-xs cursor-pointer"
                          >
                            ✕
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        onClick={() => {
                          setAssigningUmbrella(num);
                          setSelectedAttendantForUmbrella(assignment?.attendantId || '');
                        }}
                        className="w-full min-h-[44px] py-2 px-2 bg-slate-200 hover:bg-slate-300 text-slate-950 border border-slate-400 rounded-xl text-xs font-bold transition-colors cursor-pointer"
                      >
                        Atribuir Responsável
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ============================================================================ */}
      {/* TAB 5: AUDITORIA & REGISTROS */}
      {/* ============================================================================ */}
      {activeTab === 'auditoria' && canManage && (
        <div className="mt-4 space-y-2">
          {auditLogs.length === 0 ? (
            <p className="text-sm font-medium text-slate-700 text-center py-6 bg-white border-2 border-slate-300 rounded-2xl">Nenhum registro de auditoria encontrado.</p>
          ) : (
            auditLogs.map((log, idx) => (
              <div key={idx} className="p-3.5 bg-white border-2 border-slate-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div>
                  <div className="flex items-center gap-2 flex-wrap mb-0.5">
                    <span className="font-black text-amber-900">{log.action}</span>
                    <span className="text-xs font-medium text-slate-700">({new Date(log.created_at).toLocaleString('pt-BR')})</span>
                  </div>
                  <p className="text-slate-800 text-xs font-medium">{log.details || 'Ação operacional registrada'}</p>
                </div>
                <span className="text-xs font-mono font-semibold bg-slate-100 border border-slate-300 text-slate-800 px-2.5 py-1 rounded-lg self-start sm:self-center">
                  IP: {log.client_ip || '127.0.0.1'}
                </span>
              </div>
            ))
          )}
        </div>
      )}

      {/* ============================================================================ */}
      {/* MODAL CADASTRO / PAREAMENTO DE NOVO APARELHO (ETAPA 3) */}
      {/* ============================================================================ */}
      {showPairingModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-xs p-4">
          <div className="w-full max-w-md bg-white border-2 border-slate-300 rounded-2xl shadow-2xl p-6 text-slate-950 max-h-[90vh] overflow-y-auto no-scrollbar">
            <div className="flex items-center justify-between mb-4 border-b-2 border-slate-200 pb-3">
              <div className="flex items-center gap-2">
                <QrCode className="w-5 h-5 text-amber-700" />
                <h2 className="text-base font-black text-slate-950">Cadastrar Novo Aparelho Celular</h2>
              </div>
              <button
                onClick={() => setShowPairingModal(false)}
                className="w-11 h-11 rounded-full bg-slate-200 hover:bg-slate-300 text-slate-900 flex items-center justify-center cursor-pointer"
                aria-label="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {!generatedTicket ? (
              <form onSubmit={handleGeneratePairingCode} className="space-y-4">
                <div>
                  <label className="block text-sm font-bold text-slate-900 mb-1">
                    Atendente Vinculado <span className="text-slate-600 font-medium">(Opcional)</span>
                  </label>
                  <select
                    value={selectedAttendantForPairing}
                    onChange={(e) => setSelectedAttendantForPairing(e.target.value)}
                    className="w-full min-h-[44px] bg-white border-2 border-slate-300 focus:border-amber-500 rounded-xl px-3 py-2.5 text-sm font-medium text-slate-950"
                  >
                    <option value="">Sem vínculo individual (Celular Geral)</option>
                    {attendants.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} ({roleLabels[a.role] || a.role})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-sm font-bold text-slate-900 mb-1">
                    Identificação do Celular <span className="text-rose-700 font-bold">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={pairingDeviceLabel}
                    onChange={(e) => setPairingDeviceLabel(e.target.value)}
                    placeholder="Ex: iPhone 14 do Lucas"
                    className="w-full min-h-[44px] bg-white border-2 border-slate-300 focus:border-amber-500 rounded-xl px-3 py-2.5 text-sm font-medium text-slate-950 placeholder:text-slate-500"
                  />
                </div>

                <label className="flex items-center gap-3 p-3.5 bg-slate-100 border-2 border-slate-300 rounded-xl cursor-pointer">
                  <input
                    type="checkbox"
                    checked={pairingIsManagerDevice}
                    onChange={(e) => setPairingIsManagerDevice(e.target.checked)}
                    className="w-5 h-5 accent-amber-600 rounded cursor-pointer shrink-0"
                  />
                  <div>
                    <span className="text-sm font-black text-slate-950 block">Definir como Aparelho Principal</span>
                    <span className="text-xs font-medium text-slate-700 block">Este celular receberá as permissões e notificações do responsável</span>
                  </div>
                </label>

                <div className="flex gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowPairingModal(false)}
                    className="flex-1 min-h-[48px] py-3 bg-slate-200 hover:bg-slate-300 text-slate-950 border border-slate-400 rounded-xl text-sm font-bold cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={isGeneratingTicket}
                    className="flex-1 min-h-[48px] py-3 bg-amber-500 hover:bg-amber-400 text-slate-950 border-2 border-amber-600 rounded-xl text-sm font-black uppercase tracking-wider cursor-pointer"
                  >
                    {isGeneratingTicket ? 'Gerando...' : 'Gerar Código'}
                  </button>
                </div>
              </form>
            ) : (
              <div className="space-y-4">
                <div className="p-4 bg-amber-50 border-2 border-amber-500 rounded-2xl text-center">
                  <p className="text-xs text-amber-950 font-black uppercase tracking-wider mb-2">
                    Código de Pareamento Temporário
                  </p>
                  <div className="text-2xl sm:text-3xl font-mono font-black text-amber-950 tracking-widest my-2 select-all">
                    {generatedTicket.ticketCode}
                  </div>
                  <div className="flex items-center justify-center gap-1.5 text-xs text-slate-900 font-bold mt-2">
                    <Clock className="w-4 h-4 text-amber-800" />
                    <span>Validade: {formatCountdown(ticketCountdown)}</span>
                  </div>
                </div>

                <div className="p-3.5 bg-slate-100 border-2 border-slate-300 rounded-xl text-xs text-slate-800 space-y-1 font-medium">
                  <p className="font-black text-slate-950 text-sm">Instruções para o Atendente:</p>
                  <p>1. O atendente abre o PraiaPay no celular dele.</p>
                  <p>2. Digita o código <strong className="text-amber-950">{generatedTicket.ticketCode}</strong> na tela de autorização.</p>
                  <p>3. O celular é cadastrado e vinculado automaticamente ao quiosque.</p>
                </div>

                {/* SIMULADOR DE RESGATE DE PAREAMENTO NO APARELHO */}
                <div className="pt-3 border-t-2 border-slate-200 space-y-3">
                  <span className="text-sm font-black text-amber-950 block">
                    Simular Autorização Direta do Celular:
                  </span>
                  <div>
                    <label className="block text-xs font-bold text-slate-800 mb-1">ID do Dispositivo Móvel</label>
                    <input
                      type="text"
                      value={simulatedDeviceId}
                      onChange={(e) => setSimulatedDeviceId(e.target.value)}
                      className="w-full min-h-[44px] bg-white border-2 border-slate-300 rounded-xl px-3 py-2 text-sm text-slate-950 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-800 mb-1">Nome do Aparelho</label>
                    <input
                      type="text"
                      value={simulatedDeviceLabel}
                      onChange={(e) => setSimulatedDeviceLabel(e.target.value)}
                      className="w-full min-h-[44px] bg-white border-2 border-slate-300 rounded-xl px-3 py-2 text-sm text-slate-950"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={handleRedeemPairingSimulated}
                    disabled={isRedeeming}
                    className="w-full min-h-[48px] py-3 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-sm uppercase tracking-wider rounded-xl cursor-pointer shadow-sm flex items-center justify-center gap-2"
                  >
                    <Check className="w-4 h-4 stroke-[3]" />
                    <span>{isRedeeming ? 'Autorizando...' : 'Concluir Pareamento no Celular'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ============================================================================ */}
      {/* MODAL NOVO ATENDENTE */}
      {/* ============================================================================ */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-xs p-4">
          <div className="w-full max-w-sm bg-white border-2 border-slate-300 rounded-2xl shadow-2xl p-6 text-slate-950">
            <h2 className="text-lg font-black text-slate-950 mb-4">Cadastrar Novo Atendente</h2>
            <form onSubmit={handleCreateAttendant} className="space-y-4">
              {errorMsg && (
                <div className="p-3 bg-rose-50 border-2 border-rose-500 text-rose-950 rounded-xl text-xs font-bold flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-rose-700" />
                  <span>{errorMsg}</span>
                </div>
              )}
              <div>
                <label className="block text-sm font-bold text-slate-900 mb-1">
                  Nome Completo <span className="text-rose-700 font-bold">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Ex: Carlos Silva"
                  className="w-full min-h-[44px] bg-white border-2 border-slate-300 focus:border-amber-500 rounded-xl px-3 py-2 text-sm font-medium text-slate-950 placeholder:text-slate-500"
                />
              </div>
              <div>
                <label className="block text-sm font-bold text-slate-900 mb-1">
                  PIN de Acesso (4 a 6 dígitos) <span className="text-rose-700 font-bold">*</span>
                </label>
                <input
                  type="password"
                  maxLength={6}
                  required
                  value={newPin}
                  onChange={(e) => setNewPin(e.target.value)}
                  placeholder="Ex: 4589"
                  className="w-full min-h-[44px] bg-white border-2 border-slate-300 focus:border-amber-500 rounded-xl px-3 py-2 text-sm text-slate-950 font-mono placeholder:text-slate-500"
                />
              </div>
              <div>
                <label className="block text-sm font-bold text-slate-900 mb-1">
                  Função / Cargo <span className="text-rose-700 font-bold">*</span>
                </label>
                <select
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value as any)}
                  className="w-full min-h-[44px] bg-white border-2 border-slate-300 focus:border-amber-500 rounded-xl px-3 py-2 text-sm font-medium text-slate-950"
                >
                  <option value="atendente">Atendente</option>
                  <option value="supervisor">Supervisor</option>
                  <option value="gerente">Gerente</option>
                </select>
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="flex-1 min-h-[48px] py-2.5 bg-slate-200 hover:bg-slate-300 text-slate-950 border border-slate-400 rounded-xl text-sm font-bold cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="flex-1 min-h-[48px] py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 border-2 border-amber-600 rounded-xl text-sm font-black uppercase cursor-pointer"
                >
                  Salvar
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL EDITAR ATENDENTE */}
      {showEditModal && editingAttendant && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-xs p-4">
          <div className="w-full max-w-sm bg-white border-2 border-slate-300 rounded-2xl shadow-2xl p-6 text-slate-950">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-black text-slate-950">Editar Colaborador</h2>
              <button
                type="button"
                onClick={() => {
                  setShowEditModal(false);
                  setEditingAttendant(null);
                }}
                className="w-11 h-11 rounded-full bg-slate-200 hover:bg-slate-300 text-slate-900 flex items-center justify-center transition-colors cursor-pointer"
                aria-label="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleStartEditSave} className="space-y-4">
              {errorMsg && (
                <div className="p-3 bg-rose-50 border-2 border-rose-500 text-rose-950 rounded-xl text-xs font-bold flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-rose-700" />
                  <span>{errorMsg}</span>
                </div>
              )}
              <div>
                <label className="block text-sm font-bold text-slate-900 mb-1">
                  Nome Completo <span className="text-rose-700 font-bold">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  placeholder="Nome do colaborador"
                  className="w-full min-h-[44px] bg-white border-2 border-slate-300 focus:border-amber-500 rounded-xl px-3 py-2 text-sm font-medium text-slate-950"
                />
              </div>
              {editingAttendant.role !== 'proprietario' && (
                <div>
                  <label className="block text-sm font-bold text-slate-900 mb-1">
                    Função / Cargo <span className="text-rose-700 font-bold">*</span>
                  </label>
                  <select
                    value={editRole}
                    onChange={(e) => setEditRole(e.target.value as any)}
                    className="w-full min-h-[44px] bg-white border-2 border-slate-300 focus:border-amber-500 rounded-xl px-3 py-2 text-sm font-medium text-slate-950"
                  >
                    <option value="atendente">Atendente</option>
                    <option value="supervisor">Supervisor</option>
                    <option value="gerente">Gerente</option>
                  </select>
                </div>
              )}
              <div>
                <label className="block text-sm font-bold text-slate-900 mb-1">
                  Status <span className="text-rose-700 font-bold">*</span>
                </label>
                <select
                  value={editStatus}
                  onChange={(e) => setEditStatus(e.target.value as any)}
                  className="w-full min-h-[44px] bg-white border-2 border-slate-300 focus:border-amber-500 rounded-xl px-3 py-2 text-sm font-medium text-slate-950"
                >
                  <option value="ativo">Ativo</option>
                  <option value="inativo">Inativo (Pausado)</option>
                </select>
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowEditModal(false);
                    setEditingAttendant(null);
                  }}
                  className="flex-1 min-h-[48px] py-2.5 bg-slate-200 hover:bg-slate-300 text-slate-950 border border-slate-400 rounded-xl text-sm font-bold cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="flex-1 min-h-[48px] py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 border-2 border-amber-600 rounded-xl text-sm font-black uppercase cursor-pointer"
                >
                  Salvar
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL PIN DO GERENTE PARA EDITAR FUNCIONÁRIO */}
      {editStaffPinModalOpen && editingAttendant && (
        <ManagerPinAuthModal
          isOpen={editStaffPinModalOpen}
          kioskId={activeKiosk.id}
          isDeletion={false}
          targetName={editName}
          targetType="funcionário"
          onConfirm={submitEditStaffWithPin}
          onClose={() => setEditStaffPinModalOpen(false)}
        />
      )}

      {/* MODAL PIN DO GERENTE PARA EXCLUIR FUNCIONÁRIO */}
      {deleteAttendantItem && (
        <ManagerPinAuthModal
          isOpen={Boolean(deleteAttendantItem)}
          kioskId={activeKiosk.id}
          isDeletion={true}
          targetName={deleteAttendantItem.name}
          targetType="funcionário"
          onConfirm={submitDeleteStaffWithPin}
          onClose={() => setDeleteAttendantItem(null)}
        />
      )}

      {/* MODAL PIN DO GERENTE PARA AÇÕES ADMINISTRATIVAS DE DISPOSITIVOS OU NOTIFICAÇÕES */}
      {pendingDeviceAction && (
        <ManagerPinAuthModal
          isOpen={Boolean(pendingDeviceAction)}
          kioskId={activeKiosk.id}
          actionTitle="Autorização de Gestão de Aparelhos"
          actionDescription="Digite o PIN permanente do gerente para autorizar esta ação administrativa de segurança."
          onConfirm={submitPendingDeviceActionWithPin}
          onClose={() => setPendingDeviceAction(null)}
        />
      )}

      {/* MODAL LOGIN / AUTENTICAÇÃO DE OPERADOR */}
      {showAuthModal && (
        <KioskAttendantLoginModal
          kioskId={activeKiosk.id}
          kioskName={activeKiosk.name}
          onLoginSuccess={() => {
            setShowAuthModal(false);
            submitCreateAttendant();
          }}
          onClose={() => setShowAuthModal(false)}
        />
      )}
    </div>
  );
};
