// Unique device session identifier management for PraiaPay

const DEVICE_STORAGE_KEY = 'praiapay_device_id';
const SIMULATED_DEVICE_KEY = 'praiapay_simulated_device_mode';

export const PRIMARY_DEVICE_ID = 'dev_primary_titular';
export const SECONDARY_DEVICE_ID = 'dev_secondary_guest';

export interface DeviceProfile {
  id: string;
  name: string;
  isPrimary: boolean;
}

export function generateUniqueDeviceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `dev_${crypto.randomUUID()}`;
  }
  return `dev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function getCurrentDeviceId(): string {
  if (typeof window === 'undefined') return PRIMARY_DEVICE_ID;

  // Check if simulated mode is active (for testing 1st vs 2nd phone)
  const simulated = localStorage.getItem(SIMULATED_DEVICE_KEY);
  if (simulated === 'secondary') {
    return SECONDARY_DEVICE_ID;
  }
  if (simulated === 'primary') {
    return PRIMARY_DEVICE_ID;
  }

  let stored = localStorage.getItem(DEVICE_STORAGE_KEY);
  if (!stored) {
    stored = generateUniqueDeviceId();
    localStorage.setItem(DEVICE_STORAGE_KEY, stored);
  }
  return stored;
}

export function setSimulatedDevice(mode: 'primary' | 'secondary'): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(SIMULATED_DEVICE_KEY, mode);
  localStorage.setItem(DEVICE_STORAGE_KEY, mode === 'primary' ? PRIMARY_DEVICE_ID : SECONDARY_DEVICE_ID);
}

export function getSimulatedDeviceMode(): 'primary' | 'secondary' {
  if (typeof window === 'undefined') return 'primary';
  const val = localStorage.getItem(SIMULATED_DEVICE_KEY);
  return val === 'secondary' ? 'secondary' : 'primary';
}

export function isDeviceAuthorizedForUmbrella(
  registeredDeviceId: string | undefined,
  currentDeviceId: string
): boolean {
  // If no device is registered yet, umbrella is free to be registered
  if (!registeredDeviceId) return true;
  return registeredDeviceId === currentDeviceId;
}
