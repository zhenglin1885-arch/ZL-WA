/* eslint-disable no-await-in-loop -- Sequential account setup isolates per-account cache expectations. */
import { observable, runInAction } from 'mobx';
import { collectSendDiagnostics } from '../../../../src/features/accounts/collectSendDiagnostics';
import type ServiceWebviewClass from '../../../../src/components/services/content/ServiceWebview';

type Listener = (...args: any[]) => void;

type MockWebviewElement = {
  addEventListener: jest.Mock;
  blur: jest.Mock;
  focus: jest.Mock;
  getTitle: jest.Mock;
  listenerCount: (eventName: string) => number;
  removeEventListener: jest.Mock;
};

function mockCreateDebugLogger() {
  return jest.fn();
}

function mockObserver<T>(component: T): T {
  return component;
}

function createMockWebviewElement(): MockWebviewElement {
  const listeners = new Map<string, Listener[]>();

  return {
    addEventListener: jest.fn((eventName: string, listener: Listener) => {
      const eventListeners = listeners.get(eventName) ?? [];
      eventListeners.push(listener);
      listeners.set(eventName, eventListeners);
    }),
    blur: jest.fn(),
    focus: jest.fn(),
    getTitle: jest.fn(() => 'Page Title'),
    listenerCount(eventName: string) {
      return listeners.get(eventName)?.length ?? 0;
    },
    removeEventListener: jest.fn((eventName: string, listener: Listener) => {
      const eventListeners = listeners.get(eventName) ?? [];
      listeners.set(
        eventName,
        eventListeners.filter(currentListener => currentListener !== listener),
      );
    }),
  };
}

function createMockWebview(view: MockWebviewElement) {
  return { view };
}

function createProps() {
  const service = {
    _webview: null,
    dialogTitle: '',
    id: 'service-a',
    isActive: false,
    name: 'Service A',
    recipe: { id: 'test' },
  };

  return {
    detachService: jest.fn(),
    isSpellcheckerEnabled: false,
    service,
    setWebviewReference: jest.fn(),
  };
}

jest.mock('mobx-react', () => ({
  observer: mockObserver,
}));
jest.mock('react-electron-web-view', () => 'webview');
jest.mock('../../../../src/features/accountTools/bulkRuntime', () => ({
  ensureBulkLibrary: jest.fn(async () => {}),
}));
jest.mock('electron', () => ({
  ipcRenderer: { invoke: jest.fn().mockImplementation(async () => ({})) },
}));
jest.mock('../../../../src/preload-safe-debug', () => mockCreateDebugLogger);

const ServiceWebview = jest.requireActual<
  typeof import('../../../../src/components/services/content/ServiceWebview')
>('../../../../src/components/services/content/ServiceWebview').default;

describe('ServiceWebview', () => {
  it('records renderer navigation and main-frame redirects without cancelling navigation or retaining URLs', async () => {
    const props = createProps();
    Object.assign(props.service, { recipe: { id: 'whatsapp' } });
    const component = new ServiceWebview(props as any);
    const view = Object.assign(createMockWebviewElement(), {
      executeJavaScript: jest.fn(async () => ({ unavailable: true })),
    });
    component._setWebview(createMockWebview(view) as any);
    const event = {
      isMainFrame: true,
      url: 'https://web.whatsapp.com/private?secret=PRIVATE',
      preventDefault: jest.fn(),
    };
    try {
      (component.recordPageNavigation as any)(event);
      component.recordServerRedirect({ isMainFrame: false });
      component.recordServerRedirect(event);
      const r = await collectSendDiagnostics(
        { isError: false, errorMessage: '', webview: component.webview!.view! },
        async () => ({}),
      );
      expect(r.page.transitions.map(x => x.event)).toEqual([
        'page-navigation-requested',
        'server-redirect',
      ]);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(JSON.stringify(r.page.transitions)).not.toContain('PRIVATE');
    } finally {
      component.componentWillUnmount();
    }
  });

  it('retries only a confirmed startup error document, at most twice, using the same webview', async () => {
    jest.useFakeTimers();
    const props = createProps();
    Object.assign(props.service, {
      recipe: { id: 'whatsapp' },
      isActive: true,
      isEnabled: true,
      accountSnapshot: { status: 'error' },
    });
    const component = new ServiceWebview(props as any);
    const surface = { state: 'error-document', recoveryRecommended: true };
    const view: any = {
      ...createMockWebviewElement(),
      executeJavaScript: jest.fn(async () => surface),
      loadURL: jest.fn(async () => {}),
    };
    runInAction(() => {
      component.webview = { view } as any;
    });
    try {
      component.trackPageHealth(surface, component.webview!.view!);
      await jest.advanceTimersByTimeAsync(5000);
      expect(view.loadURL).toHaveBeenCalledWith('https://web.whatsapp.com/');
      component.trackPageHealth(surface, component.webview!.view!);
      await jest.advanceTimersByTimeAsync(12_000);
      component.trackPageHealth(surface, component.webview!.view!);
      await jest.advanceTimersByTimeAsync(20_000);
      expect(view.loadURL).toHaveBeenCalledTimes(2);
    } finally {
      component.componentWillUnmount();
      jest.useRealTimers();
    }
  });
  it('does not reload a startup page after a chat or editable surface has appeared', async () => {
    jest.useFakeTimers();
    const props = createProps();
    Object.assign(props.service, {
      recipe: { id: 'whatsapp' },
      isActive: true,
      isEnabled: true,
      accountSnapshot: { status: 'error' },
    });
    const component = new ServiceWebview(props as any);
    const view: any = {
      ...createMockWebviewElement(),
      executeJavaScript: jest.fn(async () => ({
        state: 'error-overlay',
        recoveryRecommended: false,
      })),
      loadURL: jest.fn(async () => {}),
    };
    runInAction(() => {
      component.webview = { view } as any;
    });
    try {
      component.trackPageHealth(
        { state: 'error-document', recoveryRecommended: true },
        view,
      );
      await jest.advanceTimersByTimeAsync(5000);
      expect(view.loadURL).not.toHaveBeenCalled();
      component.trackPageHealth({ state: 'chat' }, view);
      component.trackPageHealth(
        { state: 'error-document', recoveryRecommended: true },
        view,
      );
      await jest.advanceTimersByTimeAsync(15_000);
      expect(view.loadURL).not.toHaveBeenCalled();
    } finally {
      component.componentWillUnmount();
      jest.useRealTimers();
    }
  });

  it.each(['login', 'chat', 'error-overlay'])(
    'does not recover by reloading when the awaited page check already reports %s',
    async state => {
      jest.useFakeTimers();
      const props = createProps();
      Object.assign(props.service, {
        recipe: { id: 'whatsapp' },
        isActive: true,
        isEnabled: true,
      });
      const component = new ServiceWebview(props as any);
      const raw: any = {
        ...createMockWebviewElement(),
        executeJavaScript: jest.fn(async () => ({
          state,
          recoveryRecommended: false,
        })),
        loadURL: jest.fn(async () => {}),
      };
      runInAction(() => {
        component.webview = { view: raw } as any;
      });
      const view = component.webview!.view!;
      try {
        component.trackPageHealth(
          { state: 'error-document', recoveryRecommended: true },
          view,
        );
        await jest.advanceTimersByTimeAsync(5000);
        expect(raw.executeJavaScript).toHaveBeenCalledTimes(1);
        expect(raw.loadURL).not.toHaveBeenCalled();
      } finally {
        component.componentWillUnmount();
        jest.useRealTimers();
      }
    },
  );

  it('invalidates the aggregate cache when a WhatsApp document starts navigating', () => {
    const props = createProps();
    Object.assign(props.service, {
      recipe: { id: 'whatsapp' },
      accountSnapshot: { status: 'online' },
    });
    const stores: any = { services: { all: [props.service] } };
    const { getConversationRuntime } = jest.requireActual<
      typeof import('../../../../src/features/conversations/runtime')
    >('../../../../src/features/conversations/runtime');
    const runtime = getConversationRuntime(stores);
    const invalidate = jest.spyOn(runtime, 'invalidate');
    const component = new ServiceWebview({ ...props, stores } as any);
    component.accountNavigationStarted();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith(props.service.id);
    component.componentWillUnmount();
    runtime.dispose();
    invalidate.mockRestore();
  });

  it('keeps an already loaded WhatsApp page alive while history sync exceeds the startup budget', () => {
    jest.useFakeTimers();
    const props = createProps();
    Object.assign(props.service, {
      recipe: { id: 'whatsapp' },
      isLoading: false,
      accountSnapshot: { status: 'loading' },
    });
    const onStartupReady = jest.fn();
    const component = new ServiceWebview({
      ...props,
      onStartupReady,
    } as any) as ServiceWebviewClass;
    const view = Object.assign(createMockWebviewElement(), {
      stop: jest.fn(),
      executeJavaScript: jest.fn(async () => false),
    });
    component._setWebview(createMockWebview(view) as any);
    try {
      component.componentDidMount();
      jest.advanceTimersByTime(45_001);
      expect(view.stop).not.toHaveBeenCalled();
      expect(component.startupError).toBe(false);
      expect(onStartupReady).toHaveBeenCalledTimes(1);
    } finally {
      component.componentWillUnmount();
      jest.useRealTimers();
    }
  });
  it('waits for proxy preparation before navigating and keeps accounts isolated under shared-session settings', async () => {
    // esbuild-runner uses classic JSX; the real renderer supplies global React.
    const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
    Object.defineProperty(globalThis, 'React', {
      configurable: true,
      value: jest.requireActual('react'),
    });
    const props = createProps();
    Object.assign(props.service, {
      recipe: { id: 'whatsapp' },
      partition: 'persist:shared',
    });
    const component = new ServiceWebview({
      ...props,
      stores: {
        settings: { app: { sandboxServices: false } },
        app: { sandboxServices: [] },
      },
    } as any) as ServiceWebviewClass;
    try {
      expect(component.render().props.partition).toBeUndefined();
      component.componentDidMount();
      await Promise.resolve();
      expect(
        jest.requireMock('electron').ipcRenderer.invoke,
      ).toHaveBeenCalledWith('account-tools-prepare', 'service-a');
      expect(component.render().props.partition).toBe(
        'persist:service-service-a',
      );
    } finally {
      component.componentWillUnmount();
      if (originalReact)
        Object.defineProperty(globalThis, 'React', originalReact);
      else Reflect.deleteProperty(globalThis, 'React');
    }
  });

  it('retries unsuccessful theme changes and repairs a reset without reloading the chat', async () => {
    const props = createProps();
    Object.assign(props.service, {
      recipe: { id: 'whatsapp' },
      isDarkModeEnabled: true,
      accountSnapshot: { status: 'loading' },
    });
    let themeReady = true;
    const applyTheme = jest
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const view = Object.assign(createMockWebviewElement(), {
      executeJavaScript: jest.fn(async (code: string) => {
        if (code.includes('readWhatsAppSnapshot'))
          return { status: 'logged-out', themeReady };
        if (code.includes('applyWhatsAppTheme')) return applyTheme();
        return true;
      }),
    });
    const component = new ServiceWebview(props as any);
    component._setWebview(createMockWebview(view) as any);
    try {
      await component.pollAccount();
      await component.pollAccount();
      await component.pollAccount();
      expect(applyTheme).toHaveBeenCalledTimes(2);
      themeReady = false;
      await component.pollAccount();
      expect(applyTheme).toHaveBeenCalledTimes(3);
    } finally {
      component.componentWillUnmount();
    }
  });

  it('defers private adapters on login and initializes them when the same page becomes online', async () => {
    const props = createProps();
    Object.assign(props.service, {
      recipe: { id: 'whatsapp' },
      isActive: true,
      accountSnapshot: { status: 'loading' },
    });
    let status = 'logged-out';
    const view = Object.assign(createMockWebviewElement(), {
      setZoomFactor: jest.fn(),
      executeJavaScript: jest.fn(async (code: string) =>
        code.includes('readWhatsAppSnapshot')
          ? { status, pageHealth: status === 'online' ? 'chat' : 'login' }
          : true,
      ),
    });
    const component = new ServiceWebview(props as any);
    component._setWebview(createMockWebview(view) as any);
    try {
      await component.pollAccount();
      expect(
        view.executeJavaScript.mock.calls.some(([code]) =>
          /configureWhatsAppVoice|watchWhatsAppUnread|configureWhatsAppLayout/.test(
            code,
          ),
        ),
      ).toBe(false);
      view.executeJavaScript.mockClear();
      status = 'online';
      await component.pollAccount();
      const scripts = view.executeJavaScript.mock.calls
        .map(([code]) => code)
        .join('\n');
      expect(scripts).toContain('configureWhatsAppVoice');
      expect(scripts).toContain('watchWhatsAppUnread');
      expect(scripts).toContain('configureWhatsAppLayout');
    } finally {
      component.componentWillUnmount();
    }
  });

  it('mounts the split handle before unread adapters that may fail after WhatsApp changes', async () => {
    const props = createProps();
    Object.assign(props.service, {
      recipe: { id: 'whatsapp' },
      isActive: true,
      accountSnapshot: { status: 'online' },
    });
    const component = new ServiceWebview(props as any) as ServiceWebviewClass;
    const view = Object.assign(createMockWebviewElement(), {
      executeJavaScript: jest.fn(async (code: string) => {
        if (code.includes('watchWhatsAppUnread'))
          throw new Error('Unread module not ready');
        if (code.includes('readWhatsAppSnapshot'))
          return { status: 'online', pageHealth: 'chat' };
        return true;
      }),
    });
    component._setWebview(createMockWebview(view) as any);
    try {
      await component.pollAccount();
      expect(view.executeJavaScript).toHaveBeenCalledTimes(6);
      expect(view.executeJavaScript.mock.calls[2][0]).toContain(
        'configureWhatsAppLayout',
      );
      expect(view.executeJavaScript.mock.calls[3][0]).toContain(
        'configureWhatsAppVoice',
      );
      expect(view.executeJavaScript.mock.calls[4][0]).toContain(
        'watchWhatsAppUnread',
      );
      expect(view.executeJavaScript.mock.calls[0][0]).toContain(
        'readWhatsAppPageHealth',
      );
    } finally {
      component.componentWillUnmount();
    }
  });

  it('does not steal keyboard focus from an open account menu or dialog', () => {
    const originalDocument = Object.getOwnPropertyDescriptor(
      globalThis,
      'document',
    );
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { querySelector: () => ({}) },
    });
    const props = createProps();
    props.service.isActive = true;
    const component = new ServiceWebview(props as any) as ServiceWebviewClass;
    const view = createMockWebviewElement();
    component._setWebview(createMockWebview(view) as any);
    try {
      component.refocusWebview();
      expect(view.focus).not.toHaveBeenCalled();
    } finally {
      component.componentWillUnmount();
      if (originalDocument)
        Object.defineProperty(globalThis, 'document', originalDocument);
      else Reflect.deleteProperty(globalThis, 'document');
    }
  });

  it('moves webview listeners from old webview to replacement webview', () => {
    const component = new ServiceWebview(
      createProps() as any,
    ) as ServiceWebviewClass;
    const firstView = createMockWebviewElement();
    const secondView = createMockWebviewElement();

    component._setWebview(createMockWebview(firstView) as any);
    component._setWebview(createMockWebview(secondView) as any);

    expect(firstView.listenerCount('console-message')).toBe(0);
    expect(firstView.listenerCount('did-navigate')).toBe(0);
    expect(firstView.listenerCount('did-stop-loading')).toBe(0);
    expect(secondView.listenerCount('console-message')).toBe(1);
    expect(secondView.listenerCount('did-navigate')).toBe(1);
    expect(secondView.listenerCount('did-stop-loading')).toBe(1);
  });

  it('does not duplicate listeners when the same webview is set twice', () => {
    const component = new ServiceWebview(
      createProps() as any,
    ) as ServiceWebviewClass;
    const view = createMockWebviewElement();
    const webview = createMockWebview(view);

    component._setWebview(webview as any);
    component._setWebview(webview as any);

    expect(view.listenerCount('console-message')).toBe(1);
    expect(view.listenerCount('did-navigate')).toBe(1);
    expect(view.listenerCount('did-stop-loading')).toBe(1);
  });

  it('removes listeners and detaches service on unmount', () => {
    const props = createProps();
    const component = new ServiceWebview(props as any) as ServiceWebviewClass;
    const view = createMockWebviewElement();

    component._setWebview(createMockWebview(view) as any);
    component.componentWillUnmount();

    expect(view.listenerCount('console-message')).toBe(0);
    expect(view.listenerCount('did-navigate')).toBe(0);
    expect(view.listenerCount('did-stop-loading')).toBe(0);
    expect(props.detachService).toHaveBeenCalledWith({
      service: props.service,
    });
  });

  it('cancels a pending did-attach update on unmount', () => {
    jest.useFakeTimers();
    const props = createProps();
    const component = new ServiceWebview(props as any) as ServiceWebviewClass;

    component.handleDidAttach();
    component.componentWillUnmount();
    jest.runOnlyPendingTimers();

    expect(props.setWebviewReference).not.toHaveBeenCalled();
    jest.useRealTimers();
  });
  it('keeps 25 background accounts live while reusing adapters and reducing status maintenance frequency', async () => {
    jest.useFakeTimers();
    const components: ServiceWebviewClass[] = [];
    const views: any[] = [];
    try {
      for (let i = 0; i < 25; i += 1) {
        const props = createProps();
        Object.assign(props.service, {
          id: `background-${i}`,
          recipe: { id: 'whatsapp' },
          isEnabled: true,
          accountSnapshot: { status: 'online' },
        });
        const component = new ServiceWebview(
          props as any,
        ) as ServiceWebviewClass;
        const view: any = Object.assign(createMockWebviewElement(), {
          setZoomFactor: jest.fn(),
          executeJavaScript: jest.fn(async (code: string) =>
            code.includes('readWhatsAppSnapshot')
              ? {
                  status: 'online',
                  ownerId: '8613800000001@c.us',
                  ownerIds: ['8613800000001@c.us'],
                  unreadMessages: 0,
                }
              : true,
          ),
        });
        component._setWebview(createMockWebview(view) as any);
        components.push(component);
        views.push(view);
        await component.pollAccount();
      }
      const calls = () =>
        views.reduce(
          (sum, view) => sum + view.executeJavaScript.mock.calls.length,
          0,
        );
      expect(calls()).toBe(75);
      const snapshots = components.map(
        component => component.props.service.accountSnapshot,
      );
      // Background online accounts refresh their status every 30 s.
      await jest.advanceTimersByTimeAsync(24_000);
      expect(calls()).toBe(75);
      await jest.advanceTimersByTimeAsync(6000);
      expect(calls()).toBe(100);
      expect(
        components.every(
          (component, i) =>
            component.props.service.accountSnapshot === snapshots[i],
        ),
      ).toBe(true);
      expect(
        views.every(
          view =>
            !view.executeJavaScript.mock.calls.some(
              ([code]) =>
                code.includes('configureWhatsAppAudioUpload') ||
                code.includes('configureWhatsAppLayout'),
            ),
        ),
      ).toBe(true);
      expect(
        jest.requireMock('../../../../src/features/accountTools/bulkRuntime')
          .ensureBulkLibrary,
      ).not.toHaveBeenCalled();
      for (const component of components)
        expect(component.props.service.isHibernating).not.toBe(true);
    } finally {
      for (const component of components) component.componentWillUnmount();
      jest.useRealTimers();
    }
  });
  it('installs active account tools immediately on selection and reinstalls them after navigation', async () => {
    jest.useFakeTimers();
    const props = createProps();
    props.service = observable({
      ...props.service,
      recipe: { id: 'whatsapp' },
      isEnabled: true,
      accountSnapshot: { status: 'online' },
    }) as any;
    const component = new ServiceWebview(props as any) as ServiceWebviewClass;
    const view: any = Object.assign(createMockWebviewElement(), {
      setZoomFactor: jest.fn(),
      executeJavaScript: jest.fn(async (code: string) =>
        code.includes('readWhatsAppSnapshot')
          ? {
              status: 'online',
              ownerId: '8613800000001@c.us',
              unreadMessages: 0,
            }
          : true,
      ),
    });
    component._setWebview(createMockWebview(view) as any);
    try {
      await component.pollAccount();
      runInAction(() => {
        props.service.isActive = true;
      });
      await jest.advanceTimersByTimeAsync(1);
      const uploads = () =>
        view.executeJavaScript.mock.calls.filter(([code]: [string]) =>
          code.includes('configureWhatsAppAudioUpload'),
        ).length;
      expect(uploads()).toBe(1);
      expect(
        jest.requireMock('../../../../src/features/accountTools/bulkRuntime')
          .ensureBulkLibrary,
      ).toHaveBeenCalled();
      await component.pollAccount();
      expect(uploads()).toBe(1);
      component.accountNavigationStarted();
      await component.pollAccount();
      expect(uploads()).toBe(2);
    } finally {
      component.componentWillUnmount();
      jest.useRealTimers();
    }
  });
  it('applies global send mode changes in place and avoids repeating unchanged guest work', async () => {
    const props: any = createProps();
    Object.assign(props.service, {
      recipe: { id: 'whatsapp' },
      isActive: true,
    });
    props.stores = { settings: { app: { messageSendMode: 'enter' } } };
    const component = new ServiceWebview(props) as ServiceWebviewClass;
    const view: any = Object.assign(createMockWebviewElement(), {
      executeJavaScript: jest.fn(async () => true),
      reload: jest.fn(),
    });
    component._setWebview(createMockWebview(view) as any);
    try {
      await component.applySendMode();
      await component.applySendMode();
      expect(view.executeJavaScript).toHaveBeenCalledTimes(1);
      expect(view.executeJavaScript.mock.calls[0][0]).toContain('("enter")');
      props.stores.settings.app.messageSendMode = 'shift-enter';
      await component.applySendMode();
      expect(view.executeJavaScript).toHaveBeenCalledTimes(2);
      expect(view.executeJavaScript.mock.calls[1][0]).toContain(
        '("shift-enter")',
      );
      expect(view.reload).not.toHaveBeenCalled();
    } finally {
      component.componentWillUnmount();
    }
  });

  it('retries send mode installation after a guest rejects it without caching a failed attempt', async () => {
    const props: any = createProps();
    Object.assign(props.service, {
      recipe: { id: 'whatsapp' },
      isActive: true,
    });
    const component = new ServiceWebview(props) as ServiceWebviewClass;
    const view: any = Object.assign(createMockWebviewElement(), {
      executeJavaScript: jest
        .fn()
        .mockRejectedValueOnce(new Error('Document replaced'))
        .mockResolvedValue(true),
    });
    component._setWebview(createMockWebview(view) as any);
    try {
      await component.applySendMode();
      await component.applySendMode();
      expect(view.executeJavaScript).toHaveBeenCalledTimes(2);
    } finally {
      component.componentWillUnmount();
    }
  });
});
