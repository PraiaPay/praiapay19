import type { AttendantStaff, UmbrellaSession } from '../../data/kiosksData.js';
import type { AttendantMemberRecord } from './IOperationsStorage.js';

export function buildAttendantAvatarInitials(name: string): string {
  const parts = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'AT';
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function parseRawAttendants(rawAttendants: unknown): AttendantStaff[] {
  if (!rawAttendants) return [];
  try {
    const parsed =
      typeof rawAttendants === 'string' ? JSON.parse(rawAttendants) : rawAttendants;
    return Array.isArray(parsed) ? (parsed as AttendantStaff[]) : [];
  } catch {
    return [];
  }
}

function collectEnRouteUmbrellasByAttendant(
  umbrellas: UmbrellaSession[]
): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (const umbrella of umbrellas || []) {
    if (
      umbrella.status !== 'Livre' &&
      umbrella.billClosing?.status === 'aceito_em_deslocamento' &&
      umbrella.billClosing?.attendantId
    ) {
      const attendantId = String(umbrella.billClosing.attendantId).trim();
      if (!attendantId) continue;
      const list = map.get(attendantId) ?? [];
      list.push(umbrella.umbrellaNumber);
      map.set(attendantId, list);
    }
  }
  return map;
}

/**
 * Hidrata `KioskProfile.attendants` a partir da tabela oficial `attendant_members`.
 * Mantém fallback para `raw_attendants` exclusivamente quando não existem
 * registros em `attendant_members` para o quiosque.
 */
export function hydrateKioskAttendants(params: {
  attendantMembers: AttendantMemberRecord[];
  rawAttendants: unknown;
  umbrellas: UmbrellaSession[];
}): AttendantStaff[] {
  const { attendantMembers, rawAttendants, umbrellas } = params;
  const enRouteMap = collectEnRouteUmbrellasByAttendant(umbrellas);

  if (Array.isArray(attendantMembers) && attendantMembers.length > 0) {
    return attendantMembers.map((member) => {
      const enRouteUmbrellas = enRouteMap.get(member.id) ?? [];
      const assignedUmbrella =
        enRouteUmbrellas.length > 0 ? enRouteUmbrellas[0] : undefined;
      const isActive = member.status === 'ativo';
      const isAvailable = isActive && enRouteUmbrellas.length === 0;

      return {
        id: member.id,
        kioskId: member.kioskId,
        name: member.name,
        role: member.role as AttendantStaff['role'],
        isAvailable,
        avatarInitials: buildAttendantAvatarInitials(member.name),
        ...(assignedUmbrella !== undefined ? { assignedUmbrella } : {}),
        ...(enRouteUmbrellas.length > 0 ? { assignedUmbrellas: enRouteUmbrellas } : {}),
        status: member.status,
        ...(member.currentDeviceId ? { currentDeviceId: member.currentDeviceId } : {}),
        ...(Number.isFinite(member.createdAt) ? { createdAt: member.createdAt } : {}),
      };
    });
  }

  // Fallback legado: somente quando não existem registros em attendant_members
  const legacyAttendants = parseRawAttendants(rawAttendants);
  return legacyAttendants.map((att) => {
    const enRouteUmbrellas = att?.id ? (enRouteMap.get(att.id) ?? []) : [];
    const assignedUmbrella =
      enRouteUmbrellas.length > 0 ? enRouteUmbrellas[0] : att.assignedUmbrella;
    const isActiveStatus = !att.status || att.status === 'ativo';
    const isAvailable =
      enRouteUmbrellas.length > 0
        ? false
        : isActiveStatus && Boolean(att.isAvailable);

    return {
      ...att,
      avatarInitials: att.avatarInitials || buildAttendantAvatarInitials(att.name),
      isAvailable,
      ...(assignedUmbrella !== undefined ? { assignedUmbrella } : {}),
      ...(enRouteUmbrellas.length > 0 ? { assignedUmbrellas: enRouteUmbrellas } : {}),
    };
  });
}
