import type { KioskProfile, UmbrellaSession } from '../data/kiosksData';
import {
  areJsonValuesEqual,
  preserveClientOrderPins,
  preserveClientUmbrellaFields,
} from './clientSyncStability';

export const KIOSKS_STATE_STORAGE_KEY = 'praiapay_kiosks_state';
export const ACTIVE_KIOSK_ID_STORAGE_KEY = 'praiapay_active_kiosk_id';
export const SELECTED_UMBRELLA_STORAGE_KEY = 'praiapay_selected_umbrella_num';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Sanitiza os metadados de quiosques para cache local opcional sem nunca persistir
 * comandas, pedidos ou fechamentos como se fossem dados confirmados pelo servidor.
 */
export function sanitizeKiosksForLocalCache(kiosks: KioskProfile[]): KioskProfile[] {
  return kiosks.map((k) => ({
    ...k,
    occupiedUmbrellas: 0,
    activeOrdersCount: 0,
    umbrellas: [],
    orders: [],
    pendingAttendantCalls: [],
    inProgressAttendantCalls: [],
    dailyClosing: undefined,
  }));
}

/**
 * Remove exclusivamente os dados operacionais locais do quiosque/seleção sem alterar
 * credenciais administrativas (praiapay_admin_session_token) ou outros dados de autenticação.
 */
export function clearLocalKioskOperationalStorage(storage?: StorageLike | null): void {
  if (!storage) return;
  try {
    storage.removeItem(KIOSKS_STATE_STORAGE_KEY);
    storage.removeItem(ACTIVE_KIOSK_ID_STORAGE_KEY);
    storage.removeItem(SELECTED_UMBRELLA_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export interface ReconcileKiosksListInput {
  backendKiosks: KioskProfile[];
  currentActiveKioskId: string;
  pendingQrKioskId?: string | null;
  storage?: StorageLike | null;
}

export interface ReconcileKiosksListResult {
  kiosks: KioskProfile[];
  activeKioskId: string;
  selectedUmbrellaNumber?: number;
}

/**
 * Reconcilia o estado local de quiosques com a resposta oficial de GET /api/kiosks.
 * - Lista vazia do servidor limpa o estado React e remove praiapay_kiosks_state e seleção local.
 * - Nunca injeta EMPTY_KIOSK_TEMPLATE ou comandas antigas do localStorage.
 */
export function reconcileKiosksWithServerList(
  input: ReconcileKiosksListInput
): ReconcileKiosksListResult {
  const { backendKiosks, currentActiveKioskId, pendingQrKioskId, storage } = input;

  if (!Array.isArray(backendKiosks) || backendKiosks.length === 0) {
    clearLocalKioskOperationalStorage(storage);
    return {
      kiosks: [],
      activeKioskId: '',
      selectedUmbrellaNumber: 1,
    };
  }

  let nextActiveKioskId = currentActiveKioskId;
  if (pendingQrKioskId && backendKiosks.some((bk) => bk.id === pendingQrKioskId)) {
    nextActiveKioskId = pendingQrKioskId;
  } else if (!backendKiosks.some((bk) => bk.id === currentActiveKioskId)) {
    nextActiveKioskId = backendKiosks[0].id;
  }

  if (storage) {
    try {
      if (nextActiveKioskId) {
        storage.setItem(ACTIVE_KIOSK_ID_STORAGE_KEY, nextActiveKioskId);
      } else {
        storage.removeItem(ACTIVE_KIOSK_ID_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  const normalizedKiosks: KioskProfile[] = backendKiosks.map((bk) => ({
    ...bk,
    menu: Array.isArray(bk.menu) ? bk.menu : [],
    umbrellas: Array.isArray(bk.umbrellas) ? bk.umbrellas : [],
    orders: Array.isArray(bk.orders) ? bk.orders : [],
    attendants: Array.isArray(bk.attendants) ? bk.attendants : [],
    pendingAttendantCalls: Array.isArray(bk.pendingAttendantCalls) ? bk.pendingAttendantCalls : [],
    inProgressAttendantCalls: Array.isArray(bk.inProgressAttendantCalls)
      ? bk.inProgressAttendantCalls
      : [],
  }));

  return {
    kiosks: normalizedKiosks,
    activeKioskId: nextActiveKioskId,
  };
}

export interface HandleKioskNotFoundInput {
  kiosks: KioskProfile[];
  missingKioskId: string;
  currentActiveKioskId: string;
  storage?: StorageLike | null;
  clearOperatorTokenForKiosk?: (kioskId: string) => void;
}

export interface HandleKioskNotFoundResult {
  kiosks: KioskProfile[];
  activeKioskId: string;
  selectedUmbrellaNumber: number;
}

/**
 * Trata resposta HTTP 404 para o quiosque ativo:
 * - Remove sua referência do estado de quiosques.
 * - Limpa a seleção local correspondente (sem afetar credenciais administrativas).
 */
export function handleKioskNotFound404(
  input: HandleKioskNotFoundInput
): HandleKioskNotFoundResult {
  const {
    kiosks,
    missingKioskId,
    currentActiveKioskId,
    storage,
    clearOperatorTokenForKiosk,
  } = input;

  const remaining = kiosks.filter((k) => k.id !== missingKioskId);

  if (clearOperatorTokenForKiosk && missingKioskId) {
    try {
      clearOperatorTokenForKiosk(missingKioskId);
    } catch {
      // Ignore cleanup errors
    }
  }

  if (storage) {
    try {
      const storedActive = storage.getItem(ACTIVE_KIOSK_ID_STORAGE_KEY);
      if (!storedActive || storedActive === missingKioskId) {
        storage.removeItem(ACTIVE_KIOSK_ID_STORAGE_KEY);
        storage.removeItem(SELECTED_UMBRELLA_STORAGE_KEY);
      }
      if (remaining.length === 0) {
        storage.removeItem(KIOSKS_STATE_STORAGE_KEY);
        storage.removeItem(ACTIVE_KIOSK_ID_STORAGE_KEY);
        storage.removeItem(SELECTED_UMBRELLA_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  const nextActiveKioskId =
    currentActiveKioskId === missingKioskId
      ? remaining[0]?.id || ''
      : currentActiveKioskId;

  if (storage && nextActiveKioskId) {
    try {
      storage.setItem(ACTIVE_KIOSK_ID_STORAGE_KEY, nextActiveKioskId);
    } catch {
      // Ignore storage errors
    }
  }

  return {
    kiosks: remaining,
    activeKioskId: nextActiveKioskId,
    selectedUmbrellaNumber: 1,
  };
}

/**
 * Mescla um item da lista retornada por GET /api/kiosks preservando
 * pendingAttendantCalls e inProgressAttendantCalls existentes caso o payload
 * bruto do servidor não traga os respectivos arrays (substitui apenas quando
 * o servidor enviar arrays válidos, inclusive arrays vazios []).
 */
export function mergeKioskListEntry(
  existingInSession: KioskProfile | undefined,
  reconciledKiosk: KioskProfile,
  rawBackendKiosk?: Partial<KioskProfile> | null
): KioskProfile {
  if (!existingInSession) {
    return reconciledKiosk;
  }

  const nextMenu =
    Array.isArray(reconciledKiosk.menu) && reconciledKiosk.menu.length > 0
      ? areJsonValuesEqual(existingInSession.menu ?? [], reconciledKiosk.menu)
        ? (existingInSession.menu ?? [])
        : reconciledKiosk.menu
      : (existingInSession.menu ?? []);

  const nextUmbrellas =
    reconciledKiosk.umbrellas && reconciledKiosk.umbrellas.length > 0
      ? reconciledKiosk.umbrellas
      : (existingInSession.umbrellas ?? []);

  const nextOrders =
    reconciledKiosk.orders && reconciledKiosk.orders.length > 0
      ? reconciledKiosk.orders
      : (existingInSession.orders ?? []);

  const nextAttendants =
    reconciledKiosk.attendants && reconciledKiosk.attendants.length > 0
      ? reconciledKiosk.attendants
      : (existingInSession.attendants ?? []);

  const nextPendingCalls = Array.isArray(rawBackendKiosk?.pendingAttendantCalls)
    ? areJsonValuesEqual(existingInSession.pendingAttendantCalls ?? [], rawBackendKiosk.pendingAttendantCalls)
      ? (existingInSession.pendingAttendantCalls ?? [])
      : rawBackendKiosk.pendingAttendantCalls
    : (existingInSession.pendingAttendantCalls ?? []);

  const nextInProgressCalls = Array.isArray(rawBackendKiosk?.inProgressAttendantCalls)
    ? areJsonValuesEqual(existingInSession.inProgressAttendantCalls ?? [], rawBackendKiosk.inProgressAttendantCalls)
      ? (existingInSession.inProgressAttendantCalls ?? [])
      : rawBackendKiosk.inProgressAttendantCalls
    : (existingInSession.inProgressAttendantCalls ?? []);

  const merged: KioskProfile = {
    ...existingInSession,
    ...reconciledKiosk,
    menu: nextMenu,
    umbrellas: nextUmbrellas,
    orders: nextOrders,
    attendants: nextAttendants,
    pendingAttendantCalls: nextPendingCalls,
    inProgressAttendantCalls: nextInProgressCalls,
  };

  return areJsonValuesEqual(existingInSession, merged) ? existingInSession : merged;
}

/**
 * Mescla o retorno de GET /api/kiosks/:id com o estado atual da sessão,
 * preservando pendingAttendantCalls e inProgressAttendantCalls quando o
 * payload não trouxer os respectivos arrays e substituindo quando enviar
 * arrays válidos (inclusive vazios []).
 * Também preserva PIN da comanda, vínculo do dispositivo, fechamento definitivo
 * aceito e deliveryPin dos pedidos ativos do cliente quando o payload de operador
 * chegar sanitizado (evitando piscar/desaparecer no modo split ou com sessão mista).
 * Retorna exatamente a mesma referência quando nenhum dado mudou estruturalmente.
 */
export function mergeRefreshedKioskEntry(
  existingKiosk: KioskProfile,
  backendKiosk: KioskProfile,
  currentDeviceId: string
): KioskProfile {
  const hasOperationalUmbrellas = Array.isArray(backendKiosk.umbrellas);
  const hasOperationalOrders = Array.isArray(backendKiosk.orders);
  const hasOperationalAttendants = Array.isArray(backendKiosk.attendants);

  const existingUmbrellas = existingKiosk.umbrellas ?? [];
  const existingByNumber = new Map<number, UmbrellaSession>();
  for (const u of existingUmbrellas) {
    if (u && typeof u.umbrellaNumber === 'number') {
      existingByNumber.set(u.umbrellaNumber, u);
    }
  }

  let finalUmbrellas: UmbrellaSession[];
  if (hasOperationalUmbrellas) {
    const incomingUmbrellas = backendKiosk.umbrellas ?? [];
    let anyUmbrellaChanged = incomingUmbrellas.length !== existingUmbrellas.length;
    const mergedList = incomingUmbrellas.map((incoming, idx) => {
      const prev = existingByNumber.get(incoming.umbrellaNumber);
      const next = preserveClientUmbrellaFields(prev, incoming, currentDeviceId);
      if (next !== prev || existingUmbrellas[idx] !== next) {
        anyUmbrellaChanged = true;
      }
      return next;
    });
    finalUmbrellas = anyUmbrellaChanged ? mergedList : existingUmbrellas;
  } else {
    const activeDeviceUmbrella = existingUmbrellas.find(
      (u) =>
        Boolean(
          u.registeredDeviceId &&
          u.registeredDeviceId === currentDeviceId &&
          u.status !== 'Livre'
        )
    );
    if (activeDeviceUmbrella) {
      finalUmbrellas =
        existingUmbrellas.length === 1 && existingUmbrellas[0] === activeDeviceUmbrella
          ? existingUmbrellas
          : [activeDeviceUmbrella];
    } else {
      finalUmbrellas = existingUmbrellas.length === 0 ? existingUmbrellas : [];
    }
  }

  const existingOrders = existingKiosk.orders ?? [];
  const finalOrders = hasOperationalOrders
    ? preserveClientOrderPins(existingOrders, backendKiosk.orders!)
    : existingOrders;

  const existingAttendants = existingKiosk.attendants ?? [];
  const finalAttendants = hasOperationalAttendants
    ? areJsonValuesEqual(existingAttendants, backendKiosk.attendants!)
      ? existingAttendants
      : backendKiosk.attendants!
    : existingAttendants;

  const existingPendingCalls = existingKiosk.pendingAttendantCalls ?? [];
  const finalPendingCalls = Array.isArray(backendKiosk.pendingAttendantCalls)
    ? areJsonValuesEqual(existingPendingCalls, backendKiosk.pendingAttendantCalls)
      ? existingPendingCalls
      : backendKiosk.pendingAttendantCalls
    : existingPendingCalls;

  const existingInProgressCalls = existingKiosk.inProgressAttendantCalls ?? [];
  const finalInProgressCalls = Array.isArray(backendKiosk.inProgressAttendantCalls)
    ? areJsonValuesEqual(existingInProgressCalls, backendKiosk.inProgressAttendantCalls)
      ? existingInProgressCalls
      : backendKiosk.inProgressAttendantCalls
    : existingInProgressCalls;

  const existingMenu = existingKiosk.menu ?? [];
  const finalMenu =
    Array.isArray(backendKiosk.menu) && backendKiosk.menu.length > 0
      ? areJsonValuesEqual(existingMenu, backendKiosk.menu)
        ? existingMenu
        : backendKiosk.menu
      : existingMenu;

  const merged: KioskProfile = {
    ...existingKiosk,
    ...backendKiosk,
    menu: finalMenu,
    umbrellas: finalUmbrellas,
    orders: finalOrders,
    attendants: finalAttendants,
    pendingAttendantCalls: finalPendingCalls,
    inProgressAttendantCalls: finalInProgressCalls,
  };

  return areJsonValuesEqual(existingKiosk, merged) ? existingKiosk : merged;
}

/**
 * Controle monotônico de requisições por quiosque:
 * - Impede que uma consulta GET mais antiga sobrescreva outra consulta GET mais recente.
 * - Impede que uma consulta GET iniciada antes de aceitar/encerrar chamado sobrescreva
 *   o resultado dessa operação quando responder atrasada.
 */
export class MonotonicKioskSyncGuard {
  private seq = 0;
  private latestAppliedByKiosk = new Map<string, number>();
  private mutationBarrierByKiosk = new Map<string, number>();

  startGet(kioskId: string): number {
    this.seq += 1;
    void kioskId;
    return this.seq;
  }

  markMutationApplied(kioskId: string): number {
    this.seq += 1;
    if (kioskId) {
      this.mutationBarrierByKiosk.set(kioskId, this.seq);
      const prevApplied = this.latestAppliedByKiosk.get(kioskId) ?? 0;
      if (this.seq > prevApplied) {
        this.latestAppliedByKiosk.set(kioskId, this.seq);
      }
    }
    return this.seq;
  }

  canApplyGet(kioskId: string, getSeq: number): boolean {
    if (!kioskId) return false;
    const barrier = this.mutationBarrierByKiosk.get(kioskId) ?? 0;
    if (getSeq < barrier) {
      return false;
    }
    const latestApplied = this.latestAppliedByKiosk.get(kioskId) ?? 0;
    return getSeq > latestApplied;
  }

  commitGetIfLatest(kioskId: string, getSeq: number): boolean {
    if (!this.canApplyGet(kioskId, getSeq)) {
      return false;
    }
    this.latestAppliedByKiosk.set(kioskId, getSeq);
    return true;
  }

  reset(kioskId?: string): void {
    if (kioskId) {
      this.latestAppliedByKiosk.delete(kioskId);
      this.mutationBarrierByKiosk.delete(kioskId);
    } else {
      this.latestAppliedByKiosk.clear();
      this.mutationBarrierByKiosk.clear();
    }
  }
}


