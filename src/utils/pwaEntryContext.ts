export type AppLaunchViewMode =
  | 'welcome'
  | 'quiosque_entry'
  | 'cliente'
  | 'quiosque'
  | 'split'
  | 'admin';

export type InstallPlatform =
  | 'ios-safari'
  | 'ios-inapp-or-other'
  | 'android'
  | 'desktop';

export interface QrEntryContext {
  qrToken?: string;
  kioskId?: string;
  umbrellaNumber?: number;
  sourcePath?: string;
  sourceSearch?: string;
  capturedAt: number;
}

export const PENDING_QR_CONTEXT_STORAGE_KEY = 'praiapay_pending_qr_entry_v1';
export const PENDING_QR_CONTEXT_CACHE_NAME = 'praiapay-pwa-context-v1';
export const PENDING_QR_CONTEXT_CACHE_URL = '/__praiapay_pending_entry_context__.json';
export const QR_CONTEXT_TTL_MS = 24 * 60 * 60 * 1000;

function sanitizeToken(raw: string | null | undefined, pattern: RegExp): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!pattern.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeUmbrellaNumber(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d{1,3}$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 999) return undefined;
  return parsed;
}

export const STANDALONE_DISPLAY_MODE_QUERIES = [
  '(display-mode: standalone)',
  '(display-mode: minimal-ui)',
  '(display-mode: window-controls-overlay)',
] as const;

export function isStandaloneDisplayMode(win: Window | undefined = typeof window !== 'undefined' ? window : undefined): boolean {
  if (!win) return false;
  // Páginas exibidas dentro de iframe (ex.: Preview integrado) não são o PWA PraiaPay instalado
  // e podem herdar display-mode do aplicativo hospedeiro.
  try {
    if (win.self && win.top && win.self !== win.top) {
      return false;
    }
  } catch {
    return false;
  }
  try {
    const navStandalone = (win.navigator as unknown as { standalone?: boolean })?.standalone === true;
    if (navStandalone) return true;

    const referrer = win.document?.referrer || '';
    if (typeof referrer === 'string' && referrer.startsWith('android-app://')) {
      return true;
    }

    if (typeof win.matchMedia === 'function') {
      for (const query of STANDALONE_DISPLAY_MODE_QUERIES) {
        if (win.matchMedia(query)?.matches) {
          return true;
        }
      }
    }
  } catch {
    // Ignore matchMedia / referrer access errors in constrained environments
  }
  return false;
}

export function detectInstallPlatform(
  userAgent: string = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  platformHint: { platform?: string; maxTouchPoints?: number } = typeof navigator !== 'undefined'
    ? { platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints }
    : {}
): InstallPlatform {
  const ua = (userAgent || '').toLowerCase();
  const isIPadOSDesktopUA =
    platformHint.platform === 'MacIntel' && (platformHint.maxTouchPoints || 0) > 1;
  const isIOS = /iphone|ipad|ipod/.test(ua) || isIPadOSDesktopUA;

  if (isIOS) {
    const isNonSafariIOS =
      /crios|fxios|edgios|opios|duckduckgo|instagram|fban|fbav|whatsapp|line\/|gsa\//.test(ua);
    return isNonSafariIOS ? 'ios-inapp-or-other' : 'ios-safari';
  }

  if (/android/.test(ua)) {
    return 'android';
  }

  return 'desktop';
}

export function extractQrEntryContextFromUrl(
  search: string = '',
  pathname: string = '/',
  now: number = Date.now()
): QrEntryContext | null {
  const normalizedSearch = search.startsWith('?') ? search : search ? `?${search}` : '';
  const params = new URLSearchParams(normalizedSearch);

  const pathMatch = pathname.match(/\/q\/([^/?#]+)/i);
  const pathQrToken = pathMatch
    ? sanitizeToken(decodeURIComponent(pathMatch[1]), /^[A-Za-z0-9._~:-]{3,512}$/)
    : undefined;

  const queryQrToken = sanitizeToken(
    params.get('qr') || params.get('qrToken') || params.get('token'),
    /^[A-Za-z0-9._~:-]{3,512}$/
  );
  const qrToken = pathQrToken || queryQrToken;

  const kioskId = sanitizeToken(
    params.get('kioskId') || params.get('kiosk'),
    /^[A-Za-z0-9_-]{2,80}$/
  );

  const umbrellaNumber = sanitizeUmbrellaNumber(
    params.get('umbrellaNumber') || params.get('umbrella') || params.get('gs')
  );

  if (!qrToken && !kioskId && typeof umbrellaNumber !== 'number') {
    return null;
  }

  return {
    ...(qrToken ? { qrToken } : {}),
    ...(kioskId ? { kioskId } : {}),
    ...(typeof umbrellaNumber === 'number' ? { umbrellaNumber } : {}),
    sourcePath: pathname || '/',
    sourceSearch: normalizedSearch,
    capturedAt: now,
  };
}

export function hasQrEntryContext(ctx: QrEntryContext | null | undefined): ctx is QrEntryContext {
  return Boolean(ctx && (ctx.qrToken || ctx.kioskId || typeof ctx.umbrellaNumber === 'number'));
}

export function buildClientPwaUrlWithContext(currentHref: string): string {
  const url = new URL(currentHref);
  url.searchParams.set('app', 'cliente');
  return url.toString();
}

export function savePendingQrEntryContext(
  ctx: QrEntryContext | null | undefined,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  if (!hasQrEntryContext(ctx)) return;
  const serialized = JSON.stringify(ctx);

  const targetStorage =
    storage !== undefined
      ? storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;

  if (targetStorage) {
    try {
      targetStorage.setItem(PENDING_QR_CONTEXT_STORAGE_KEY, serialized);
    } catch {
      // Ignore storage quota / private mode issues
    }
  }

  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(PENDING_QR_CONTEXT_STORAGE_KEY, serialized);
    } catch {
      // Ignore sessionStorage errors
    }
  }
}

export async function savePendingQrEntryContextAsync(
  ctx: QrEntryContext | null | undefined
): Promise<void> {
  if (!hasQrEntryContext(ctx)) return;
  savePendingQrEntryContext(ctx);

  if (typeof window !== 'undefined' && 'caches' in window) {
    try {
      const cache = await window.caches.open(PENDING_QR_CONTEXT_CACHE_NAME);
      const response = new Response(JSON.stringify(ctx), {
        headers: { 'Content-Type': 'application/json' },
      });
      await cache.put(PENDING_QR_CONTEXT_CACHE_URL, response);
    } catch {
      // Cache Storage may be unavailable in opaque/restricted contexts
    }
  }
}

function parseValidStoredContext(raw: string | null, now: number): QrEntryContext | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<QrEntryContext>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.capturedAt !== 'number' || now - parsed.capturedAt > QR_CONTEXT_TTL_MS) {
      return null;
    }
    const sanitized: QrEntryContext = {
      ...(typeof parsed.qrToken === 'string' && parsed.qrToken ? { qrToken: parsed.qrToken } : {}),
      ...(typeof parsed.kioskId === 'string' && parsed.kioskId ? { kioskId: parsed.kioskId } : {}),
      ...(typeof parsed.umbrellaNumber === 'number' && parsed.umbrellaNumber > 0
        ? { umbrellaNumber: parsed.umbrellaNumber }
        : {}),
      ...(typeof parsed.sourcePath === 'string' ? { sourcePath: parsed.sourcePath } : {}),
      ...(typeof parsed.sourceSearch === 'string' ? { sourceSearch: parsed.sourceSearch } : {}),
      capturedAt: parsed.capturedAt,
    };
    return hasQrEntryContext(sanitized) ? sanitized : null;
  } catch {
    return null;
  }
}

export function restorePendingQrEntryContext(options: {
  search?: string;
  pathname?: string;
  now?: number;
  storage?: Pick<Storage, 'getItem' | 'removeItem'> | null;
} = {}): QrEntryContext | null {
  const now = options.now ?? Date.now();
  const search =
    options.search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const pathname =
    options.pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '/');

  // Prioridade 1: URL atual (essencial no iOS, pois Web Clips salvam a URL exata da barra do Safari)
  const urlCtx = extractQrEntryContextFromUrl(search, pathname, now);
  if (urlCtx) {
    return urlCtx;
  }

  // Prioridade 2: localStorage compartilhado da origem (essencial no Android Chrome WebAPK)
  const targetStorage =
    options.storage !== undefined
      ? options.storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;

  if (targetStorage) {
    try {
      const raw = targetStorage.getItem(PENDING_QR_CONTEXT_STORAGE_KEY);
      const parsed = parseValidStoredContext(raw, now);
      if (parsed) return parsed;
      if (raw) targetStorage.removeItem(PENDING_QR_CONTEXT_STORAGE_KEY);
    } catch {
      // Ignore storage access errors
    }
  }

  if (typeof window !== 'undefined') {
    try {
      const sessionRaw = window.sessionStorage.getItem(PENDING_QR_CONTEXT_STORAGE_KEY);
      const parsed = parseValidStoredContext(sessionRaw, now);
      if (parsed) return parsed;
    } catch {
      // Ignore
    }
  }

  return null;
}

export async function restorePendingQrEntryContextAsync(options: {
  search?: string;
  pathname?: string;
  now?: number;
  storage?: Pick<Storage, 'getItem' | 'removeItem'> | null;
} = {}): Promise<QrEntryContext | null> {
  const syncResult = restorePendingQrEntryContext(options);
  if (syncResult) return syncResult;

  const now = options.now ?? Date.now();
  if (typeof window !== 'undefined' && 'caches' in window) {
    try {
      const cache = await window.caches.open(PENDING_QR_CONTEXT_CACHE_NAME);
      const match = await cache.match(PENDING_QR_CONTEXT_CACHE_URL);
      if (match) {
        const text = await match.text();
        const parsed = parseValidStoredContext(text, now);
        if (parsed) return parsed;
        await cache.delete(PENDING_QR_CONTEXT_CACHE_URL);
      }
    } catch {
      // Ignore Cache Storage errors
    }
  }
  return null;
}

export async function clearPendingQrEntryContext(): Promise<void> {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(PENDING_QR_CONTEXT_STORAGE_KEY);
    } catch {}
    try {
      window.sessionStorage.removeItem(PENDING_QR_CONTEXT_STORAGE_KEY);
    } catch {}
    if ('caches' in window) {
      try {
        const cache = await window.caches.open(PENDING_QR_CONTEXT_CACHE_NAME);
        await cache.delete(PENDING_QR_CONTEXT_CACHE_URL);
      } catch {}
    }
  }
}

export function getInitialClientLaunchMode(params: {
  search?: string;
  pathname?: string;
  isStandalone: boolean;
  savedMode?: string | null;
  innerWidth?: number;
}): AppLaunchViewMode {
  const { search = '', pathname = '/', isStandalone } = params;

  const normalizedSearch = search.startsWith('?') ? search : search ? `?${search}` : '';
  const urlParams = new URLSearchParams(normalizedSearch);
  const paramApp = urlParams.get('app');
  if (
    paramApp === 'cliente' ||
    paramApp === 'quiosque' ||
    paramApp === 'split' ||
    paramApp === 'admin'
  ) {
    return paramApp;
  }

  // Entrada por QR Code na URL pula a tela inicial e abre diretamente o fluxo do cliente
  if (extractQrEntryContextFromUrl(normalizedSearch, pathname)) {
    return 'cliente';
  }

  // Aplicativo instalado na tela inicial sem ?app=quiosque/admin/split abre direto no modo Cliente
  if (isStandalone) {
    return 'cliente';
  }

  // Endereço principal (/) sem parâmetro explícito nem QR Code abre a tela inicial PraiaPay
  return 'welcome';
}
