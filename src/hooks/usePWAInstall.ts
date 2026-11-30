import { useCallback, useEffect, useState } from 'react';
import { getStoredInstalledFlag, setStoredInstalledFlag } from '../lib/db';
import type { InstallDetectionMethod } from '../types/app';

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{
    outcome: 'accepted' | 'dismissed';
    platform: string;
  }>;
  prompt: () => Promise<void>;
}

interface RelatedApplication {
  id?: string;
  platform: string;
  url?: string;
  version?: string;
}

type NavigatorWithPWA = Navigator & {
  standalone?: boolean;
  getInstalledRelatedApps?: () => Promise<RelatedApplication[]>;
};

const INSTALLED_FLAG_KEY = 'listenbook_pwa_installed';

function readPersistedInstallFlag(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(INSTALLED_FLAG_KEY) === 'true';
  } catch {
    return false;
  }
}

function writePersistedInstallFlag(installed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (installed) {
      window.localStorage.setItem(INSTALLED_FLAG_KEY, 'true');
    } else {
      window.localStorage.removeItem(INSTALLED_FLAG_KEY);
    }
  } catch {
    // Ignore storage restrictions
  }
  void setStoredInstalledFlag(installed);
}

function detectIOSSafari(): boolean {
  if (typeof window === 'undefined') return false;
  const ua = window.navigator.userAgent;
  const isClassicIOS = /iPhone|iPad|iPod/i.test(ua);
  const isIPadOS =
    window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1;
  return isClassicIOS || isIPadOS;
}

function detectInitialInstallState(): {
  installed: boolean;
  method: InstallDetectionMethod;
} {
  if (typeof window === 'undefined') {
    return { installed: false, method: 'none' };
  }

  const nav = window.navigator as NavigatorWithPWA;

  if (window.matchMedia('(display-mode: standalone)').matches) {
    return { installed: true, method: 'standalone-media' };
  }

  if (nav.standalone === true) {
    return { installed: true, method: 'ios-standalone' };
  }

  if (readPersistedInstallFlag()) {
    return { installed: true, method: 'appinstalled-flag' };
  }

  return { installed: false, method: 'none' };
}

export interface PWAInstallState {
  isInstalled: boolean;
  isInstallable: boolean;
  isIOS: boolean;
  detectionMethod: InstallDetectionMethod;
  isPrompting: boolean;
  lastOutcome: 'accepted' | 'dismissed' | null;
  install: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
}

export function usePWAInstall(): PWAInstallState {
  const initial = detectInitialInstallState();
  const [deferredPrompt, setDeferredPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState<boolean>(initial.installed);
  const [detectionMethod, setDetectionMethod] =
    useState<InstallDetectionMethod>(initial.method);
  const [isIOS] = useState<boolean>(() => detectIOSSafari());
  const [isPrompting, setIsPrompting] = useState(false);
  const [lastOutcome, setLastOutcome] = useState<'accepted' | 'dismissed' | null>(null);

  useEffect(() => {
    let active = true;

    const markInstalled = (method: InstallDetectionMethod, persist = false) => {
      if (!active) return;
      setIsInstalled(true);
      setDetectionMethod(method);
      setDeferredPrompt(null);
      if (persist) {
        writePersistedInstallFlag(true);
      }
    };

    // 1. Check IndexedDB persisted installed flag
    void getStoredInstalledFlag().then((storedInstalled) => {
      if (storedInstalled && active) {
        markInstalled('appinstalled-flag', false);
      }
    });

    // 2. Check navigator.getInstalledRelatedApps() when available
    const nav = window.navigator as NavigatorWithPWA;
    if (typeof nav.getInstalledRelatedApps === 'function') {
      nav
        .getInstalledRelatedApps()
        .then((relatedApps) => {
          if (active && Array.isArray(relatedApps) && relatedApps.length > 0) {
            markInstalled('related-apps', true);
          }
        })
        .catch(() => {
          // Safe fallback if browser restricts getInstalledRelatedApps in iframe/cross-origin
        });
    }

    // 3. Listen for display-mode: standalone transitions
    const standaloneQuery = window.matchMedia('(display-mode: standalone)');
    const handleDisplayModeChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        markInstalled('standalone-media', true);
      }
    };
    standaloneQuery.addEventListener('change', handleDisplayModeChange);

    // 4. Capture beforeinstallprompt
    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      if (!active) return;
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    };

    // 5. Listen for appinstalled and persist flag
    const handleAppInstalled = () => {
      markInstalled('appinstalled-flag', true);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    return () => {
      active = false;
      standaloneQuery.removeEventListener('change', handleDisplayModeChange);
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  const install = useCallback(async () => {
    if (!deferredPrompt) {
      return 'unavailable' as const;
    }
    setIsPrompting(true);
    try {
      await deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      setLastOutcome(outcome);
      if (outcome === 'accepted') {
        writePersistedInstallFlag(true);
        setIsInstalled(true);
        setDetectionMethod('appinstalled-flag');
        setDeferredPrompt(null);
      }
      return outcome;
    } finally {
      setIsPrompting(false);
    }
  }, [deferredPrompt]);

  return {
    isInstalled,
    isInstallable: Boolean(deferredPrompt) && !isInstalled,
    isIOS,
    detectionMethod,
    isPrompting,
    lastOutcome,
    install,
  };
}
