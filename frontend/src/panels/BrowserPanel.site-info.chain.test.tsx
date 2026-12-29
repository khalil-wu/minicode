/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { embeddedBrowserSettings } from '../../tests/support/browser-settings';
import { sidebarWidthHost } from '../../tests/support/sidebar-width-host';
import type { BrowserSitePolicy, EmbeddedBrowserState } from '../desktop/runtime';
import { __resetOpenWebInBrowserForTests } from '../chat/open-web-in-browser';
import { useAppStore } from '../stores';
import { BrowserPanel } from './BrowserPanel';
import { BrowserSiteInfo } from './BrowserPageActions';

const native = vi.hoisted(() => ({
  listeners: new Set<(event: EmbeddedBrowserState) => void>(),
  navigate: vi.fn(), action: vi.fn(async () => true), external: vi.fn(async () => true),
  pageCommand: vi.fn(async (_request: { id: string; conversationId: string; action: string }) => ({ hostname: 'example.com', origin: 'https://example.com', secure: true, cookieCount: 2 })),
  getSitePolicy: vi.fn<() => Promise<BrowserSitePolicy>>(),
  setSitePolicy: vi.fn<(request: { origin?: string; category: string; setting: string }) => Promise<BrowserSitePolicy>>(),
}));
vi.mock('../desktop/runtime', async load => {
  const actual = await load<typeof import('../desktop/runtime')>();
  const api = { embeddedBrowser: { pageCommand: native.pageCommand, getSitePolicy: native.getSitePolicy, setSitePolicy: native.setSitePolicy }, browser: { history: async () => [] }, preferences: { ...sidebarWidthHost, get: async () => ({}), set: async () => ({}), onChanged: () => () => {} } };
  return {
  ...actual,
  isDesktop: () => true,
  desktop: () => api,
  browserHistorySearch: async () => [],
  embeddedBrowserList: async (owner: string) => [page(owner, 'first', true), page(owner, 'second')],
  embeddedBrowserActivate: async () => true, embeddedBrowserSetBounds: async () => true,
  embeddedBrowserNavigate: native.navigate, embeddedBrowserRunAction: native.action,
  embeddedBrowserInspect: async () => ({ ok: true, value: [] }),
  embeddedBrowserGetSettings: async () => embeddedBrowserSettings({ origin: 'https://example.com' }),
  embeddedBrowserCapture: async ({ expectedUrl }: { expectedUrl: string }) => ({ mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', width: 1, height: 1, url: expectedUrl }),
  onEmbeddedBrowserEvent: (listener: (event: EmbeddedBrowserState) => void) => { native.listeners.add(listener); return () => { native.listeners.delete(listener); }; },
  onEmbeddedBrowserSettingsChanged: () => () => {}, openExternal: native.external,
  };
});
function page(owner: string, suffix: string, active = false): EmbeddedBrowserState {
  return { id: `${owner}-${suffix}`, conversationId: owner, type: 'updated', title: `${owner} ${suffix}`, url: `https://example.com/${suffix}`, loading: false, canGoBack: false, canGoForward: false, active };
}
const policy = (): BrowserSitePolicy => ({ categories: [{ id: 'camera', allowedSettings: ['ask', 'allow', 'block'], defaultSettings: ['ask'] }], defaults: { camera: 'ask' }, sites: [], devices: [] });
const pointerClick = (element: Element) => {
  fireEvent.pointerDown(element, { button: 0 }); fireEvent.mouseDown(element, { button: 0 });
  fireEvent.pointerUp(element, { button: 0 }); fireEvent.mouseUp(element, { button: 0 }); fireEvent.click(element, { button: 0, detail: 1 });
};
const trigger = () => screen.getByRole('button', { name: '查看网站信息', exact: true });
const dialog = () => screen.queryByRole('dialog', { name: '站点信息', exact: true });
const reads = () => ({ site: native.pageCommand.mock.calls.filter(([request]) => request.action === 'site-info').length, policy: native.getSitePolicy.mock.calls.length });
async function ready() { render(<BrowserPanel />); await screen.findByRole('tab', { name: 'owner-a first' }); await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); }
async function open() { pointerClick(trigger()); await waitFor(() => expect(dialog()).not.toBeNull()); await within(dialog()!).findByRole('button', { name: 'Cookie 和网站数据' }); expect(reads()).toEqual({ site: 1, policy: 1 }); }

describe('FE-BROWSER-SITE-INFO-ANCHOR-TOGGLE real BrowserPanel → BrowserSiteInfo', () => {
  beforeEach(() => {
    vi.clearAllMocks(); native.listeners.clear(); native.pageCommand.mockReset();
    native.pageCommand.mockImplementation(async () => ({ hostname: 'example.com', origin: 'https://example.com', secure: true, cookieCount: 2 }));
    native.getSitePolicy.mockReset().mockResolvedValue(policy());
    native.setSitePolicy.mockReset().mockResolvedValue({ ...policy(), sites: [{ origin: 'https://example.com', settings: { camera: 'allow' } }] });
    for (const key of Object.keys(localStorage)) if (key.startsWith('minicode.browserWorkbench:')) localStorage.removeItem(key);
    __resetOpenWebInBrowserForTests();
    useAppStore.setState({ conversationId: 'owner-a', pendingConversationSwitchId: null, workingDirectory: '/browser-site-info-fixture', rightStackTab: 'browser', rightPanelOpen: true, rightStackTabLocked: false, conversations: [], sideChats: {}, messages: [], conversationMessages: {}, conversationWorkbenchStates: {}, previewLaunchProcesses: [], previewServers: [], browserAnnotations: [], selectedMentions: [], turnDiffs: {}, diffReview: null, draft: 'Keep composer draft' });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); expect(native.navigate).not.toHaveBeenCalled(); expect(native.external).not.toHaveBeenCalled(); });

  it.each([
    { name: 'home', child: null }, { name: 'connection', child: '连接安全' },
    { name: 'cookies', child: 'Cookie 和网站数据' }, { name: 'permissions', child: '网站设置' },
  ])('a second complete pointer sequence closes from $name without rereading', async ({ name, child }) => {
    await ready();
    const address = screen.getByRole('textbox', { name: '搜索或输入网址' }) as HTMLInputElement;
    fireEvent.change(address, { target: { value: 'https://unsent.example/keep-address-draft' } });
    await open(); if (child) pointerClick(within(dialog()!).getByRole('button', { name: child }));
    if (name === 'permissions') expect(within(dialog()!).getByRole('button', { name: /^摄像头，当前：/ })).toBeTruthy();
    pointerClick(name === 'cookies' ? trigger().querySelector('svg')! : trigger());
    expect(dialog()).toBeNull(); expect(reads()).toEqual({ site: 1, policy: 1 });
    await act(async () => { await Promise.resolve(); });
    expect(dialog()).toBeNull(); expect(reads()).toEqual({ site: 1, policy: 1 });
    expect(address.value).toBe('https://unsent.example/keep-address-draft'); expect(useAppStore.getState().draft).toBe('Keep composer draft');
    expect(native.setSitePolicy).not.toHaveBeenCalled();
  });

  it('positions below the real anchor relative to its offset parent and follows resize', async () => {
    await ready();
    const parent = document.querySelector<HTMLElement>('.mc-browser-panel')!;
    let bottom = 272;
    vi.spyOn(trigger(), 'getBoundingClientRect').mockImplementation(() => ({ bottom } as DOMRect));
    vi.spyOn(parent, 'getBoundingClientRect').mockReturnValue({ top: 200 } as DOMRect);
    Object.defineProperty(parent, 'clientTop', { configurable: true, value: 2 });
    parent.scrollTop = 12;
    vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('mc-browser-site-info') ? parent : null;
    });
    await open();
    expect((dialog() as HTMLElement).style.top).toBe('86px');
    bottom = 310;
    act(() => window.dispatchEvent(new Event('resize')));
    expect((dialog() as HTMLElement).style.top).toBe('124px');
    expect(reads()).toEqual({ site: 1, policy: 1 });
    pointerClick(trigger()); expect(dialog()).toBeNull();
  });

  it('keeps the existing CSS position when a standalone site-info consumer has no anchor', async () => {
    render(<BrowserSiteInfo conversationId="owner-a" tabId="owner-a-first" url="https://example.com/first" onClose={() => {}} />);
    await within(dialog()!).findByRole('button', { name: 'Cookie 和网站数据' });
    expect((dialog() as HTMLElement).style.top).toBe('');
    expect(reads()).toEqual({ site: 1, policy: 1 });
  });

  it('closes while the initial site read is pending and ignores its late reply', async () => {
    let resolve!: (value: { hostname: string; origin: string; secure: boolean; cookieCount: number }) => void;
    native.pageCommand.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await ready(); pointerClick(trigger()); expect(dialog()).not.toBeNull(); expect(reads()).toEqual({ site: 1, policy: 1 });
    pointerClick(trigger()); expect(dialog()).toBeNull();
    await act(async () => resolve({ hostname: 'example.com', origin: 'https://example.com', secure: true, cookieCount: 2 }));
    expect(dialog()).toBeNull(); expect(reads()).toEqual({ site: 1, policy: 1 });
  });

  it('keeps internal clicks and the actual permission listbox open', async () => {
    await ready(); await open(); const surface = dialog()!;
    pointerClick(within(surface).getByText('example.com')); expect(dialog()).toBe(surface);
    pointerClick(within(surface).getByRole('button', { name: '网站设置' }));
    pointerClick(within(surface).getByRole('button', { name: /^摄像头，当前：/ }));
    const list = await screen.findByRole('listbox', { name: '摄像头' });
    pointerClick(within(list).getByRole('option', { name: '允许', exact: true }));
    await waitFor(() => expect(native.setSitePolicy).toHaveBeenCalledWith({ origin: 'https://example.com', category: 'camera', setting: 'allow' }));
    expect(dialog()).toBe(surface); expect(reads()).toEqual({ site: 1, policy: 1 });
  });

  it('keeps outside pointer closure without an extra site read', async () => {
    await ready(); await open(); pointerClick(screen.getByRole('textbox', { name: '搜索或输入网址' }));
    expect(dialog()).toBeNull(); expect(reads()).toEqual({ site: 1, policy: 1 });
  });
  it('keeps the explicit close action', async () => {
    await ready(); await open(); pointerClick(within(dialog()!).getByRole('button', { name: '关闭', exact: true }));
    expect(dialog()).toBeNull(); expect(reads()).toEqual({ site: 1, policy: 1 });
  });
  it('keeps Escape from the cookies child', async () => {
    await ready(); await open(); pointerClick(within(dialog()!).getByRole('button', { name: 'Cookie 和网站数据' }));
    fireEvent.keyDown(dialog()!, { key: 'Escape' }); expect(dialog()).toBeNull(); expect(reads()).toEqual({ site: 1, policy: 1 });
  });
  it.each(['owner', 'tab', 'url'])('keeps existing %s change closure', async change => {
    await ready(); await open();
    if (change === 'owner') act(() => useAppStore.setState({ conversationId: 'owner-b' }));
    else if (change === 'tab') pointerClick(screen.getByRole('tab', { name: 'owner-a second' }));
    else act(() => native.listeners.forEach(listener => listener({ ...page('owner-a', 'first', true), url: 'https://example.com/changed' })));
    await waitFor(() => expect(dialog()).toBeNull()); expect(reads()).toEqual({ site: 1, policy: 1 });
  });
});
