// ZL-WA modification: independent WhatsApp sessions, live metadata and overlay focus.
import { join } from 'node:path';
import { ipcRenderer } from 'electron';
import {
  type IReactionDisposer,
  action,
  makeObservable,
  observable,
  reaction,
  runInAction,
} from 'mobx';
import { observer } from 'mobx-react';
import { Component, type ReactElement } from 'react';
import ElectronWebView from 'react-electron-web-view';
import { configureMessageSendMode } from '../../../features/accounts/sendMode';
import {
  recordNativeConnection,
  recordPageTransition,
} from '../../../features/accounts/collectSendDiagnostics';
import { configurePairingDiagnostics } from '../../../features/accounts/pairingDiagnostics';
import { configureNativeConnection } from '../../../features/accounts/nativeConnection';
import type ServiceModel from '../../../models/Service';
import type { RealStores } from '../../../stores';
import {
  applyWhatsAppTheme,
  readWhatsAppSnapshot,
  mergeAccountSnapshot,
  accountIdentity,
  type AccountIdentity,
} from '../../../features/accounts/whatsapp';
import { configureWhatsAppLayout } from '../../../features/accounts/layout';
import { playNotificationSound } from '../../../features/accounts/notificationSound';
import { isInTimeframe } from '../../../helpers/schedule-helpers';
import {
  isFacebookBusiness,
  readFacebookSnapshot,
} from '../../../features/accounts/facebook';
import { watchWhatsAppUnread } from '../../../features/accounts/unread';
import { configureWhatsAppVoice } from '../../../features/accounts/voice';
import { configureWhatsAppAudioUpload } from '../../../features/accounts/audioUpload';
import { sendBulkMessage } from '../../../features/accountTools/bulkGuest';
import { ensureBulkLibrary } from '../../../features/accountTools/bulkRuntime';
import { configureTranslation } from '../../../features/accountTools/runtime';
import { getConversationRuntime } from '../../../features/conversations/runtime';
import { readWhatsAppPageHealth } from '../../../features/accounts/sendDiagnostics';

const debug = require('../../../preload-safe-debug')('Ferdium:Services');

type WebviewElement = ElectronWebView['view'];

interface IProps {
  service: ServiceModel;
  onStartupReady?: () => void;
  setWebviewReference: (options: {
    serviceId: string;
    webview: ElectronWebView | null;
  }) => void;
  detachService: (options: { service: ServiceModel }) => void;
  isSpellcheckerEnabled: boolean;
  stores?: RealStores;
}

@observer
class ServiceWebview extends Component<IProps> {
  @observable webview: ElectronWebView | null = null;

  @observable proxyReady = false;

  @observable proxyError = '';

  private startupTimer?: ReturnType<typeof setTimeout>;

  private startupDone = false;

  @observable startupError = false;

  finishStartup = () => {
    if (this.startupDone) return;
    this.startupDone = true;
    clearTimeout(this.startupTimer);
    this.props.onStartupReady?.();
  };

  componentDidMount(): void {
    this.startupTimer = setTimeout(() => {
      if (!this.startupDone) {
        // History sync can outlive the startup queue budget. A loaded page
        // must keep its linked-device state alive while other accounts start.
        if (this.webview?.view && this.props.service.isLoading === false) {
          this.finishStartup();
          return;
        }
        this.webview?.view?.stop();
        runInAction(() => {
          this.startupError = true;
        });
        this.finishStartup();
      }
    }, 45_000);
    this.prepareProxy();
  }

  prepareProxy = (): void => {
    if (this.props.service.recipe.id !== 'whatsapp') return;
    runInAction(() => {
      this.proxyError = '';
    });
    ipcRenderer
      .invoke('account-tools-prepare', this.props.service.id)
      .then(() => {
        runInAction(() => {
          this.proxyReady = true;
        });
      })
      .catch(() => {
        this.finishStartup();
        runInAction(() => {
          this.proxyError =
            '账号代理初始化失败，请检查右侧代理设置后重新打开会话';
        });
      });
  };

  private webviewReactionDisposer: IReactionDisposer;

  private didAttachTimeout: ReturnType<typeof setTimeout> | null = null;

  private accountPollTimer: ReturnType<typeof setInterval> | null = null;

  private accountPollRunning = false;

  private accountDocumentEpoch = 0;

  private uiAdaptersReady = false;

  private unreadAdapterReady = false;

  private lastAccountTheme?: boolean;

  private lastAccountPollAt = 0;

  private activeReactionDisposer: IReactionDisposer;

  private unreadRevision = 0;

  private lastAppliedZoom: number | null = null;

  private lastStoredIdentity?: AccountIdentity;

  private disposed = false;

  private pageRecoveryTimer?: ReturnType<typeof setTimeout>;

  private pageRecoveryAttempts = 0;

  private pageRecoveryChecking = false;

  private pageRecoveryStarted = Date.now();

  private hadChatSurface = false;

  private isRecoveryCurrent(view: NonNullable<WebviewElement>) {
    return (
      !this.disposed &&
      !this.hadChatSurface &&
      this.webview?.view === view &&
      this.props.service.isActive === true &&
      this.props.service.isEnabled !== false &&
      !this.props.service.isHibernating &&
      Date.now() - this.pageRecoveryStarted < 90_000
    );
  }

  trackPageHealth = (
    surface: { state: string; recoveryRecommended?: boolean },
    view: NonNullable<WebviewElement>,
  ) => {
    if (surface.state === 'chat' || surface.state === 'login') {
      this.hadChatSurface = true;
      clearTimeout(this.pageRecoveryTimer);
      this.pageRecoveryTimer = undefined;
      return;
    }
    if (
      this.disposed ||
      this.hadChatSurface ||
      this.pageRecoveryTimer ||
      this.pageRecoveryChecking ||
      this.pageRecoveryAttempts >= 2 ||
      Date.now() - this.pageRecoveryStarted > 90_000 ||
      this.props.service.isActive !== true ||
      this.props.service.isEnabled === false ||
      this.props.service.isHibernating ||
      surface.state !== 'error-document' ||
      !surface.recoveryRecommended
    )
      return;
    this.pageRecoveryAttempts += 1;
    const jitter =
      [...this.props.service.id].reduce(
        (total, char) => total + (char.codePointAt(0) || 0),
        0,
      ) % 1500;
    const wait = (this.pageRecoveryAttempts === 1 ? 3000 : 10_000) + jitter;
    this.pageRecoveryTimer = setTimeout(() => {
      this.pageRecoveryTimer = undefined;
      if (!this.isRecoveryCurrent(view)) return;
      this.pageRecoveryChecking = true;
      void (async () => {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          const live = await Promise.race([
            view.executeJavaScript(`(${readWhatsAppPageHealth.toString()})()`),
            new Promise<null>(resolve => {
              deadline = setTimeout(() => resolve(null), 2000);
            }),
          ]);
          if (
            this.isRecoveryCurrent(view) &&
            live?.state === 'error-document' &&
            live.recoveryRecommended
          ) {
            recordPageTransition(view, 'startup-recovery-requested');
            await view.loadURL('https://web.whatsapp.com/');
          }
        } catch {
          /* Keep the error page and manual recovery available. */
        } finally {
          if (deadline) clearTimeout(deadline);
          this.pageRecoveryChecking = false;
        }
      })();
    }, wait);
  };

  facebookNavigationStarted = (event: Event): void => {
    const navigation = event as Event & {
      isMainFrame?: boolean;
      isInPlace?: boolean;
    };
    if (navigation.isMainFrame && !navigation.isInPlace)
      this.accountNavigationStarted();
  };

  private installedSendMode?: {
    view: WebviewElement;
    epoch: number;
    mode: string;
  };

  applySendMode = async (): Promise<void> => {
    const view = this.webview?.view;
    if (
      !view ||
      !this.props.service.isActive ||
      (this.props.service.recipe?.id !== 'whatsapp' &&
        !isFacebookBusiness(this.props.service))
    )
      return;
    const mode = this.props.stores?.settings?.app?.messageSendMode || 'enter';
    const epoch = this.accountDocumentEpoch;
    const installed = this.installedSendMode;
    if (
      installed &&
      installed.view === view &&
      installed.epoch === epoch &&
      installed.mode === mode
    )
      return;
    const ready = await view
      .executeJavaScript(
        `(${configureMessageSendMode.toString()})(${JSON.stringify(mode)})`,
      )
      .catch(error => debug('Could not configure message send mode', error));
    if (
      ready &&
      this.webview?.view === view &&
      epoch === this.accountDocumentEpoch
    )
      this.installedSendMode = { view, epoch, mode };
  };

  pollFacebookAccount = async (): Promise<void> => {
    const { service } = this.props;
    const view = this.webview?.view;
    if (
      !view ||
      this.disposed ||
      this.accountPollRunning ||
      service.isHibernating ||
      !service.isEnabled
    )
      return;
    const epoch = this.accountDocumentEpoch;
    this.accountPollRunning = true;
    this.lastAccountPollAt = Date.now();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.applySendMode();
      const snapshot = await Promise.race([
        view.executeJavaScript(`(${readFacebookSnapshot.toString()})()`),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error('Facebook status read timed out')),
            8000,
          );
        }),
      ]);
      if (
        !this.disposed &&
        this.webview?.view === view &&
        epoch === this.accountDocumentEpoch &&
        service.isEnabled &&
        !service.isHibernating
      )
        runInAction(() => {
          service.accountSnapshot = { status: snapshot.status };
        });
    } catch {
      if (
        !this.disposed &&
        this.webview?.view === view &&
        epoch === this.accountDocumentEpoch
      )
        runInAction(() => {
          service.accountSnapshot = { status: 'loading' };
        });
    } finally {
      if (timeout) clearTimeout(timeout);
      this.accountPollRunning = false;
    }
  };

  pollAccount = async (): Promise<void> => {
    if (isFacebookBusiness(this.props.service)) {
      await this.pollFacebookAccount();
      return;
    }
    const { service, stores } = this.props;
    const view = this.webview?.view;
    if (
      !view ||
      service.isHibernating ||
      service.isEnabled === false ||
      service.recipe?.id !== 'whatsapp' ||
      this.accountPollRunning ||
      this.disposed
    )
      return;
    this.accountPollRunning = true;
    this.lastAccountPollAt = Date.now();
    const { unreadRevision, accountDocumentEpoch } = this;
    const current = () =>
      !this.disposed &&
      this.webview?.view === view &&
      this.accountDocumentEpoch === accountDocumentEpoch;
    try {
      const expectedTheme = this.lastAccountTheme ? 'dark' : 'light';
      const { themeReady, ...snapshot } = await view.executeJavaScript(
        `(async()=>{(${configureNativeConnection.toString()})();if(${Boolean(service.isActive)})(${configurePairingDiagnostics.toString()})();const surface=(${readWhatsAppPageHealth.toString()})();const snapshot=await (${readWhatsAppSnapshot.toString()})(${Boolean(service.accountSnapshot?.avatar)},surface);return {...snapshot,themeReady:[document.documentElement,document.body].every(el=>el?.classList.contains('${expectedTheme}') && el.style.colorScheme==='${expectedTheme}'),pageHealth:surface.state,pageRecovery:surface.recoveryRecommended};})()`,
      );
      if (!current()) return;
      if (snapshot.pageHealth)
        this.trackPageHealth(
          {
            state: snapshot.pageHealth,
            recoveryRecommended: snapshot.pageRecovery,
          },
          view,
        );
      await this.applySendMode();
      if (snapshot.status === 'online') {
        // Background accounts keep receiving messages, but do not need editor,
        // layout or upload UI installation until explicitly opened.
        if (service.isActive && !this.uiAdaptersReady) {
          const layoutReady = await view
            .executeJavaScript(`(${configureWhatsAppLayout.toString()})()`)
            .catch(error =>
              debug('Could not mount WhatsApp split handle', error),
            );
          const uploadReady = await view
            .executeJavaScript(
              `(${configureWhatsAppVoice.toString()})();(${configureWhatsAppAudioUpload.toString()})(${sendBulkMessage.toString()})`,
            )
            .catch(error =>
              debug('Could not configure WhatsApp voice uploads', error),
            );
          if (!current()) return;
          this.uiAdaptersReady = Boolean(layoutReady && uploadReady);
        }
        if (!this.unreadAdapterReady) {
          const ready = await view.executeJavaScript(
            `(${watchWhatsAppUnread.toString()})()`,
          );
          if (!current()) return;
          this.unreadAdapterReady = Boolean(ready);
        }
      }
      const dark = Boolean(
        stores?.ui?.isDarkThemeActive || service.isDarkModeEnabled,
      );
      if (this.lastAccountTheme !== dark || themeReady === false) {
        const applied = await view.executeJavaScript(
          `(${applyWhatsAppTheme.toString()})(${dark})`,
        );
        if (!current()) return;
        this.lastAccountTheme = applied === true ? dark : undefined;
      }
      if (snapshot.status === 'online' && service.isActive)
        await configureTranslation(
          service,
          stores?.settings.app.translationTextColor,
        );
      if (snapshot.status === 'online' && service.isActive)
        ensureBulkLibrary(view).catch(error =>
          debug('Could not prepare WhatsApp Audio upload interface', error),
        );
      if (snapshot.status !== 'loading' && !service.isLoading)
        this.finishStartup();
      if (this.webview?.view !== view || this.disposed) return;
      runInAction(() => {
        const next = mergeAccountSnapshot(service.accountSnapshot, snapshot);
        const old = service.accountSnapshot;
        if (
          old.status !== next.status ||
          old.ownerId !== next.ownerId ||
          old.nickname !== next.nickname ||
          old.phone !== next.phone ||
          old.avatar !== next.avatar ||
          old.unreadMessages !== next.unreadMessages ||
          JSON.stringify(old.ownerIds) !== JSON.stringify(next.ownerIds)
        )
          service.accountSnapshot = next;
        if (
          (unreadRevision === this.unreadRevision &&
            Number.isFinite(snapshot.unreadMessages)) ||
          snapshot.status === 'logged-out'
        ) {
          service.unreadDirectMessageCount = snapshot.unreadMessages ?? 0;
          service.unreadIndirectMessageCount = 0;
        }
      });
      if (stores?.services) {
        const conversations = getConversationRuntime(stores);
        if (
          snapshot.status === 'logged-out' ||
          [
            'unexpected-origin',
            'error-document',
            'error-overlay',
            'error-frame',
          ].includes(snapshot.pageHealth)
        )
          conversations.invalidate(service.id);
        else if (snapshot.status === 'online') conversations.warm(service);
      }
      if (snapshot.status === 'online' && snapshot.ownerId) {
        const profile = accountIdentity(service.accountSnapshot);
        const old = this.lastStoredIdentity;
        if (
          profile &&
          (!old ||
            profile.ownerId !== old.ownerId ||
            profile.nickname !== old.nickname ||
            profile.phone !== old.phone ||
            profile.avatar !== old.avatar ||
            JSON.stringify(profile.ownerIds) !== JSON.stringify(old.ownerIds))
        ) {
          await ipcRenderer
            .invoke('account-tools-profile', service.id, {
              ...profile,
              status: 'online',
            })
            .then(() => {
              this.lastStoredIdentity = profile;
            })
            .catch(error => {
              debug('Could not save last WhatsApp identity', error);
            });
        }
      }
      const zoom =
        stores?.settings.app.accountSidebar?.accounts[service.id]?.zoom ?? 1;
      if (zoom !== this.lastAppliedZoom) {
        view.setZoomFactor(zoom);
        this.lastAppliedZoom = zoom;
      }
    } catch {
      // Static server error documents may reject normal WhatsApp adapters.
      // Inspect them independently so startup recovery does not require the SDK.
      if (current()) {
        const surface = await view
          .executeJavaScript(`(${readWhatsAppPageHealth.toString()})()`)
          .catch(() => null);
        if (current() && surface) this.trackPageHealth(surface, view);
      }
      if (current()) {
        runInAction(() => {
          service.accountSnapshot = {
            ...service.accountSnapshot,
            status: 'error',
          };
        });
      }
    } finally {
      this.accountPollRunning = false;
    }
  };

  handleUnread = (event: Electron.IpcMessageEvent): void => {
    if (
      event.channel === 'zl-wa-connection-event' &&
      event.currentTarget === this.webview?.view &&
      !this.disposed &&
      this.props.service.recipe?.id === 'whatsapp'
    ) {
      recordNativeConnection(this.webview!.view!, event.args?.[0]);
      return;
    }
    if (
      event.channel === 'zl-wa-unread-stale' &&
      event.currentTarget === this.webview?.view &&
      !this.disposed
    ) {
      this.props.service.accountUnreadLive = false;
      return;
    }
    if (
      event.channel !== 'zl-wa-unread' ||
      event.currentTarget !== this.webview?.view ||
      this.disposed
    )
      return;
    const { service } = this.props;
    const value = event.args?.[0];
    if (
      !service.isEnabled ||
      service.isHibernating ||
      service.recipe.id !== 'whatsapp' ||
      !value ||
      !/^\d{5,30}@(c\.us|lid)$/.test(value.ownerId) ||
      !Number.isSafeInteger(value.count) ||
      value.count < 0
    )
      return;
    const owners = [
      service.accountSnapshot.ownerId,
      ...(service.accountSnapshot.ownerIds || []),
    ];
    if (service.accountSnapshot.ownerId && !owners.includes(value.ownerId))
      return;
    const settings = this.props.stores?.settings.all.app;
    if (
      value.notify === true &&
      settings &&
      !settings.isAppMuted &&
      !service.isMuted &&
      service.isNotificationEnabled &&
      !(
        settings.scheduledDNDEnabled &&
        isInTimeframe(settings.scheduledDNDStart, settings.scheduledDNDEnd)
      )
    )
      playNotificationSound();
    this.unreadRevision += 1;
    service.accountUnreadLive = true;
    runInAction(() => {
      service.unreadDirectMessageCount = value.count;
      service.unreadIndirectMessageCount = 0;
      if (service.accountSnapshot.unreadMessages !== value.count)
        service.accountSnapshot = {
          ...service.accountSnapshot,
          unreadMessages: value.count,
        };
    });
  };

  accountNavigationStarted = (): void => {
    if (this.webview?.view && this.props.service.recipe?.id === 'whatsapp')
      recordPageTransition(this.webview.view, 'loading-started');
    clearTimeout(this.pageRecoveryTimer);
    this.pageRecoveryTimer = undefined;
    this.props.service.accountUnreadLive = false;
    this.lastAppliedZoom = null;
    if (
      this.props.stores?.services &&
      this.props.service.recipe?.id === 'whatsapp'
    )
      getConversationRuntime(this.props.stores).invalidate(
        this.props.service.id,
      );
    this.accountDocumentEpoch += 1;
    this.uiAdaptersReady = false;
    this.unreadAdapterReady = false;
    this.lastAccountTheme = undefined;
    this.lastAccountPollAt = 0;
    runInAction(() => {
      this.props.service.accountSnapshot = {
        ...this.props.service.accountSnapshot,
        status: 'loading',
      };
    });
  };

  constructor(props: IProps) {
    super(props);

    this._setWebview = this._setWebview.bind(this);

    makeObservable(this);

    this.activeReactionDisposer = reaction(
      () => [
        this.props.service.isActive,
        this.props.service.isDarkModeEnabled,
        this.props.stores?.ui?.isDarkThemeActive,
        this.props.stores?.settings?.app?.messageSendMode,
      ],
      () => {
        void this.applySendMode();
        if (this.props.service.isActive) void this.pollAccount();
      },
    );
    this.webviewReactionDisposer = reaction(
      () => this.webview?.view ?? null,
      (webview, previousWebview) => {
        this.removeWebviewEventListeners(previousWebview);
        this.addWebviewEventListeners(webview);
      },
    );
  }

  componentWillUnmount(): void {
    this.disposed = true;
    clearTimeout(this.pageRecoveryTimer);
    this.pageRecoveryTimer = undefined;
    this.finishStartup();
    const { service, detachService } = this.props;
    if (this.props.stores?.services && service.recipe?.id === 'whatsapp')
      getConversationRuntime(this.props.stores).invalidate(service.id);
    this.webviewReactionDisposer();
    this.activeReactionDisposer();
    this.removeWebviewEventListeners(this.webview?.view ?? null);
    if (this.didAttachTimeout) {
      clearTimeout(this.didAttachTimeout);
      this.didAttachTimeout = null;
    }
    detachService({ service });
  }

  handleConsoleMessage = (e): void => {
    debug('Service logged a message:', e.message);
  };

  recordPageNavigation = (): void => {
    if (this.webview?.view && this.props.service.recipe?.id === 'whatsapp')
      recordPageTransition(this.webview.view, 'page-navigation-requested');
  };

  recordServerRedirect = (event: { isMainFrame?: boolean }): void => {
    if (
      event.isMainFrame &&
      this.webview?.view &&
      this.props.service.recipe?.id === 'whatsapp'
    )
      recordPageTransition(this.webview.view, 'server-redirect');
  };

  handleAccountDomReady = (): void => {
    const { service, stores } = this.props;
    if (service.recipe?.id !== 'whatsapp' || !service.webview) return;
    void service.webview
      .executeJavaScript(`(${configureNativeConnection.toString()})()`)
      .catch(() => {});
    this.applySendMode()
      .then(() =>
        configureTranslation(
          service,
          stores?.settings.app.translationTextColor,
        ),
      )
      .catch(error =>
        debug('Could not initialize account send protection', error),
      );
  };

  @action handleDidNavigate = (): void => {
    if (this.webview?.view && this.props.service.recipe?.id === 'whatsapp')
      recordPageTransition(this.webview.view, 'main-frame-navigated');
    if (this.props.service._webview) {
      this.props.service.pageTitle = this.props.service._webview.getTitle();
    }
  };

  @action handlePageTitleUpdated = (
    event: Electron.PageTitleUpdatedEvent,
  ): void => {
    this.props.service.pageTitle = event.title;
  };

  handleWebviewRef = (webview: ElectronWebView | null): void => {
    this._setWebview(webview);
  };

  handleDidAttach = (): void => {
    const { service, setWebviewReference } = this.props;

    // Force the event handler to run in a new task.
    // This resolves a race condition when the `did-attach` is called,
    // but the webview is not attached to the DOM yet:
    // https://github.com/electron/electron/issues/31918
    // This prevents us from immediately attaching listeners such as `did-stop-load`:
    // https://github.com/ferdium/ferdium-app/issues/157
    this.didAttachTimeout = setTimeout(() => {
      setWebviewReference({
        serviceId: service.id,
        webview: this.webview?.view ?? null,
      });
      this.didAttachTimeout = null;
    }, 0);
  };

  refocusWebview = (): void => {
    if (
      typeof document !== 'undefined' &&
      document.querySelector?.(
        '.settings, .auth, [role="dialog"], [role="menu"]',
      )
    )
      return;
    const { webview } = this;
    debug('Refocus Webview is called', this.props.service);
    if (!webview) {
      return;
    }

    if (this.props.service.isActive) {
      webview.view.blur();
      webview.view.focus();
    } else {
      debug('Refocus not required - Not active service');
    }
  };

  startupFailed = (event: Electron.DidFailLoadEvent): void => {
    if (event.isMainFrame && event.errorCode !== -3) this.finishStartup();
  };

  startupStopped = (): void => {
    if (this.props.service.recipe?.id !== 'whatsapp') this.finishStartup();
    this.refocusWebview();
  };

  addWebviewEventListeners(webview: WebviewElement | null): void {
    if (!webview) {
      return;
    }

    if (
      this.props.stores?.services &&
      this.props.service.recipe?.id === 'whatsapp'
    )
      getConversationRuntime(this.props.stores).invalidate(
        this.props.service.id,
      );
    this.accountDocumentEpoch += 1;
    this.uiAdaptersReady = false;
    this.unreadAdapterReady = false;
    this.lastAccountTheme = undefined;
    this.lastAccountPollAt = 0;
    this.lastAppliedZoom = null;

    webview.addEventListener('will-navigate', this.recordPageNavigation);
    webview.addEventListener(
      'did-redirect-navigation',
      this.recordServerRedirect,
    );
    webview.addEventListener('dom-ready', this.handleAccountDomReady);
    webview.addEventListener('did-stop-loading', this.startupStopped);
    webview.addEventListener('did-fail-load', this.startupFailed);
    webview.addEventListener('console-message', this.handleConsoleMessage);
    webview.addEventListener('did-navigate', this.handleDidNavigate);
    webview.addEventListener('page-title-updated', this.handlePageTitleUpdated);
    if (
      this.props.service.recipe?.id === 'whatsapp' ||
      isFacebookBusiness(this.props.service)
    ) {
      if (this.props.service.recipe?.id === 'whatsapp') {
        webview.addEventListener(
          'did-start-loading',
          this.accountNavigationStarted,
        );
        webview.addEventListener('ipc-message', this.handleUnread);
      } else {
        webview.addEventListener(
          'did-start-navigation',
          this.facebookNavigationStarted,
        );
      }
      webview.addEventListener('did-stop-loading', this.pollAccount);
      this.accountPollTimer = setInterval(() => {
        if (
          this.props.service.isActive ||
          this.props.service.accountSnapshot?.status !== 'online' ||
          Date.now() - this.lastAccountPollAt >= 30_000
        )
          this.pollAccount();
      }, 6000);
    }
  }

  removeWebviewEventListeners(webview: WebviewElement | null): void {
    if (this.accountPollTimer) {
      clearInterval(this.accountPollTimer);
      this.accountPollTimer = null;
    }
    if (webview)
      webview.removeEventListener(
        'did-start-navigation',
        this.facebookNavigationStarted,
      );
    if (!webview) {
      return;
    }

    webview.removeEventListener('will-navigate', this.recordPageNavigation);
    webview.removeEventListener(
      'did-redirect-navigation',
      this.recordServerRedirect,
    );
    webview.removeEventListener('dom-ready', this.handleAccountDomReady);
    webview.removeEventListener('did-stop-loading', this.startupStopped);
    webview.removeEventListener('did-fail-load', this.startupFailed);
    webview.removeEventListener('console-message', this.handleConsoleMessage);
    webview.removeEventListener('did-navigate', this.handleDidNavigate);
    webview.removeEventListener(
      'page-title-updated',
      this.handlePageTitleUpdated,
    );
    webview.removeEventListener(
      'did-start-loading',
      this.accountNavigationStarted,
    );
    webview.removeEventListener('did-stop-loading', this.pollAccount);
    webview.removeEventListener('ipc-message', this.handleUnread);
    this.props.service.accountUnreadLive = false;
  }

  @action _setWebview(webview: ElectronWebView | null): void {
    this.webview = webview;
  }

  render(): ReactElement {
    const { service, isSpellcheckerEnabled, stores } = this.props;

    if (this.startupError)
      return (
        <div role="status">
          账号启动超时，后续账号将继续启动。
          <button
            type="button"
            onClick={() => {
              runInAction(() => {
                this.startupError = false;
              });
            }}
          >
            重试此账号
          </button>
        </div>
      );
    if (service.recipe.id === 'whatsapp' && !this.proxyReady) {
      return (
        <div role="status">
          {this.proxyError || '正在准备账号独立网络环境…'}
          {this.proxyError && (
            <button type="button" onClick={this.prepareProxy}>
              重试加载会话
            </button>
          )}
        </div>
      );
    }

    const { sandboxServices } = stores!.settings.app;

    const { sandboxServices: sandboxes } = stores!.app;

    const checkForSandbox = () => {
      const sandbox = sandboxes.find(s => s.services.includes(service.id));

      if (sandbox) {
        return `persist:sandbox-${sandbox.id}`;
      }

      return service.partition;
    };

    const preloadScript = join(
      __dirname,
      '..',
      '..',
      '..',
      'webview',
      'recipe.js',
    );

    return (
      <ElectronWebView
        ref={this.handleWebviewRef}
        autosize
        src={service.url}
        preload={preloadScript}
        partition={
          service.recipe.id === 'whatsapp'
            ? `persist:service-${service.id}`
            : sandboxServices
              ? checkForSandbox()
              : 'persist:general-session'
        }
        onDidAttach={this.handleDidAttach}
        // onUpdateTargetUrl={this.updateTargetUrl} // TODO: [TS DEBT] need to check where its from
        useragent={service.userAgent}
        disablewebsecurity={
          service.recipe.disablewebsecurity ? true : undefined
        }
        allowpopups
        nodeintegration
        webpreferences={`spellcheck=${
          isSpellcheckerEnabled ? 1 : 0
        }, contextIsolation=1, backgroundThrottling=no`}
      />
    );
  }
}

export default ServiceWebview;
