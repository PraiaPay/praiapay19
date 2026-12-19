import { useEffect, useState } from 'react';
import {
  detectInstallPlatform,
  InstallPlatform,
  isStandaloneDisplayMode,
  STANDALONE_DISPLAY_MODE_QUERIES,
} from '../utils/pwaEntryContext';

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

let capturedDeferredPrompt: BeforeInstallPromptEvent | null = null;
const deferredPromptListeners = new Set<(ev: BeforeInstallPromptEvent | null) => void>();

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('beforeinstallprompt', (e: Event) => {
    e.preventDefault();
    capturedDeferredPrompt = e as BeforeInstallPromptEvent;
    for (const listener of deferredPromptListeners) {
      try {
        listener(capturedDeferredPrompt);
      } catch {}
    }
  });
  window.addEventListener('appinstalled', () => {
    capturedDeferredPrompt = null;
    for (const listener of deferredPromptListeners) {
      try {
        listener(null);
      } catch {}
    }
  });
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(
    () => capturedDeferredPrompt
  );
  const [isInstalled, setIsInstalled] = useState<boolean>(() => isStandaloneDisplayMode());
  const [platform, setPlatform] = useState<InstallPlatform>(() => detectInstallPlatform());
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    const detected = detectInstallPlatform();
    return detected !== 'desktop' || window.innerWidth < 640;
  });

  useEffect(() => {
    const syncEnvironment = () => {
      const standalone = isStandaloneDisplayMode(window);
      const detectedPlatform = detectInstallPlatform(window.navigator.userAgent, {
        platform: window.navigator.platform,
        maxTouchPoints: window.navigator.maxTouchPoints,
      });
      setIsInstalled(standalone);
      setPlatform(detectedPlatform);
      setIsMobile(detectedPlatform !== 'desktop' || window.innerWidth < 640);
    };

    syncEnvironment();
    if (capturedDeferredPrompt) {
      setDeferredPrompt(capturedDeferredPrompt);
    }

    const promptSubscriber = (ev: BeforeInstallPromptEvent | null) => {
      setDeferredPrompt(ev);
    };
    deferredPromptListeners.add(promptSubscriber);

    const mediaQueries =
      typeof window.matchMedia === 'function'
        ? STANDALONE_DISPLAY_MODE_QUERIES.map((q) => window.matchMedia(q))
        : [];
    const handleDisplayModeChange = () => syncEnvironment();

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      capturedDeferredPrompt = e as BeforeInstallPromptEvent;
      setDeferredPrompt(capturedDeferredPrompt);
    };

    const handleAppInstalled = () => {
      capturedDeferredPrompt = null;
      setDeferredPrompt(null);
      syncEnvironment();
    };

    for (const mq of mediaQueries) {
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', handleDisplayModeChange);
      } else if (typeof mq.addListener === 'function') {
        mq.addListener(handleDisplayModeChange);
      }
    }
    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);
    window.addEventListener('resize', syncEnvironment);
    window.addEventListener('pageshow', syncEnvironment);

    return () => {
      deferredPromptListeners.delete(promptSubscriber);
      for (const mq of mediaQueries) {
        if (typeof mq.removeEventListener === 'function') {
          mq.removeEventListener('change', handleDisplayModeChange);
        } else if (typeof mq.removeListener === 'function') {
          mq.removeListener(handleDisplayModeChange);
        }
      }
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
      window.removeEventListener('resize', syncEnvironment);
      window.removeEventListener('pageshow', syncEnvironment);
    };
  }, []);

  const install = async (): Promise<boolean> => {
    const promptEvent = deferredPrompt || capturedDeferredPrompt;
    if (!promptEvent) return false;
    await promptEvent.prompt();
    const { outcome } = await promptEvent.userChoice;
    if (outcome === 'accepted') {
      capturedDeferredPrompt = null;
      setDeferredPrompt(null);
      return true;
    }
    return false;
  };

  const isIOS = platform === 'ios-safari' || platform === 'ios-inapp-or-other';
  const isAndroid = platform === 'android';

  return {
    platform,
    isInstallable: !!deferredPrompt,
    isInstalled,
    isAndroid,
    isIOS,
    isIOSSafari: platform === 'ios-safari',
    isIOSInAppOrOtherBrowser: platform === 'ios-inapp-or-other',
    isMobile,
    install,
  };
}
