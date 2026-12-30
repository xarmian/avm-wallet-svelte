import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import type { Algodv2 } from 'algosdk';
import Web3Wallet from './Web3Wallet.svelte';
import { createWalletScope, getScope, registerScope } from '../state/scope.svelte.js';
import { createWalletStore } from '../state/wallet-store.svelte.js';
import { createPeraAdapter } from '../adapters/pera.js';
import { WalletConnectAdapter } from '../adapters/walletconnect.js';
import type { WalletAdapter } from '../adapters/types.js';

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

let scopeId = 0;
function setup() {
	const scope = createWalletScope(`dropdown-alignment-${++scopeId}`);
	registerScope(scope);
	vi.spyOn(scope.providerStore, 'initialize').mockResolvedValue();
	vi.spyOn(scope.registry, 'initialize').mockResolvedValue();
	vi.spyOn(scope.registry, 'reconnectAll').mockResolvedValue(new Map());
	return { scope: scope.scopeId, algodClient: {} as Algodv2 };
}

it('measures after opening, aligns at the right edge, and remeasures on reopening', async () => {
	const props = setup();
	let left = window.innerWidth - 180;
	const measure = vi
		.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
		.mockImplementation(function (this: HTMLElement) {
			return {
				left,
				right: left + 180,
				width: this.classList.contains('avm-wallet__dropdown') ? 280 : 180,
				top: 0,
				bottom: 40,
				height: 40,
				x: left,
				y: 0,
				toJSON: () => ({})
			};
		});
	const view = render(Web3Wallet, { props });
	expect(measure).not.toHaveBeenCalled();
	const trigger = view.getByRole('button', { name: /Select Account/ });
	await fireEvent.click(trigger);
	expect(view.getByRole('dialog').classList.contains('avm-wallet__dropdown--end')).toBe(true);
	await fireEvent.click(trigger);
	left = 16;
	await fireEvent.click(trigger);
	expect(view.getByRole('dialog').classList.contains('avm-wallet__dropdown--end')).toBe(false);
});

it.each(['start', 'end'] as const)(
	'honors explicit %s alignment without measuring',
	async (dropdownAlign) => {
		const props = setup();
		const measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
		const view = render(Web3Wallet, { props: { ...props, dropdownAlign } });
		await fireEvent.click(view.getByRole('button', { name: /Select Account/ }));
		expect(view.getByRole('dialog').classList.contains('avm-wallet__dropdown')).toBe(true);
		expect(view.getByRole('dialog').classList.contains('avm-wallet__dropdown--end')).toBe(
			dropdownAlign === 'end'
		);
		expect(measure).not.toHaveBeenCalled();
	}
);

function rect(left: number, width: number) {
	return {
		left,
		right: left + width,
		width,
		top: 0,
		bottom: 40,
		height: 40,
		x: left,
		y: 0,
		toJSON: () => ({})
	};
}

it('decides by the container the panel is positioned against, not the first child', async () => {
	const props = setup();
	vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
		this: HTMLElement
	) {
		if (this.classList.contains('avm-wallet__dropdown')) return rect(0, 280);
		// The container sits at the right edge; its first child (a hidden or offset element) reports far left.
		if (this.classList.contains('avm-wallet')) return rect(window.innerWidth - 180, 180);
		return rect(16, 180);
	});
	const view = render(Web3Wallet, { props });
	await fireEvent.click(view.getByRole('button', { name: /Select Account/ }));
	expect(view.getByRole('dialog').classList.contains('avm-wallet__dropdown--end')).toBe(true);
});

it('re-measures when the window is resized while the dropdown is open', async () => {
	const props = setup();
	let left = 16;
	vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
		this: HTMLElement
	) {
		return rect(left, this.classList.contains('avm-wallet__dropdown') ? 280 : 180);
	});
	const view = render(Web3Wallet, { props });
	await fireEvent.click(view.getByRole('button', { name: /Select Account/ }));
	expect(view.getByRole('dialog').classList.contains('avm-wallet__dropdown--end')).toBe(false);
	// The layout narrows: the trigger now sits at the right edge.
	left = window.innerWidth - 180;
	await fireEvent(window, new Event('resize'));
	expect(view.getByRole('dialog').classList.contains('avm-wallet__dropdown--end')).toBe(true);
});

it('shows connectLabel on the default trigger when no account is connected', () => {
	const props = setup();
	const view = render(Web3Wallet, { props: { ...props, connectLabel: 'Connect Wallet' } });
	expect(view.getByRole('button', { name: /Connect Wallet/ })).toBeTruthy();
	expect(view.queryByRole('button', { name: /Select Account/ })).toBeNull();
});

it('keeps the Select Account placeholder when connectLabel is omitted', () => {
	const props = setup();
	const view = render(Web3Wallet, { props });
	expect(view.getByRole('button', { name: /Select Account/ })).toBeTruthy();
});

it('ignores connectLabel once an account is connected but not the trigger account', () => {
	// Selection mode auto-selects on add, so "connected but none shown" is reached in
	// navigation mode with no current account.
	const props = setup();
	getScope(props.scope)!.walletStore.addAccounts([
		{ address: 'ADDR', walletId: 'pera', authenticated: false, isWatch: false }
	]);
	const view = render(Web3Wallet, {
		props: {
			...props,
			accountMode: 'navigation',
			currentAccount: null,
			connectLabel: 'Connect Wallet'
		}
	});
	expect(view.getByRole('button', { name: /Your accounts/ })).toBeTruthy();
	expect(view.queryByRole('button', { name: /Connect Wallet/ })).toBeNull();
});

it('shows connectLabel in navigation mode when no account is connected', () => {
	const props = setup();
	const view = render(Web3Wallet, {
		props: { ...props, accountMode: 'navigation', connectLabel: 'Connect Wallet' }
	});
	expect(view.getByRole('button', { name: /Connect Wallet/ })).toBeTruthy();
	expect(view.queryByRole('button', { name: /Your accounts/ })).toBeNull();
});

it('shows the WalletConnect modal in a scope after another wallet on it unmounts', async () => {
	const props = setup();
	const { uiState, registry } = getScope(props.scope)!;
	const adapter = new WalletConnectAdapter('voiwallet');
	adapter.setScopeId(props.scope);
	// A pairing that waits for approval
	const pairing = { uri: 'wc:after@2', approval: () => new Promise(() => {}) };
	Object.assign(adapter, {
		initialized: true,
		provider: { client: { connect: async () => pairing } }
	});
	const first = render(Web3Wallet, { props });
	render(Web3Wallet, { props });
	// Each wallet subscribes to modal events just before it restores sessions.
	await vi.waitFor(() => expect(registry.reconnectAll).toHaveBeenCalledTimes(2));
	first.unmount();
	void adapter.connect();
	await vi.waitFor(() =>
		expect(uiState.wcModal).toEqual({ show: true, uri: 'wc:after@2', walletName: adapter.name })
	);
});

it('hides the modal picker behind the WalletConnect dialog and restores it afterward', async () => {
	const props = setup();
	const { uiStore } = getScope(props.scope)!;
	const view = render(Web3Wallet, { props: { ...props, displayMode: 'modal' } });
	await fireEvent.click(view.getByRole('button', { name: /Select Account/ }));
	await fireEvent.click(view.getByRole('button', { name: 'Add Account' }));
	const back = view.getByRole('button', { name: 'Back to account selector' });

	uiStore.showWalletConnectModal('wc:test@2', 'Voi Wallet');
	await tick();
	expect(view.getByRole('dialog', { name: /Connect to Voi Wallet/ })).toBeTruthy();
	// Role queries skip anything that is not displayed.
	expect(view.queryByRole('dialog', { name: 'Account selector' })).toBeNull();
	expect(back.isConnected).toBe(true);

	uiStore.closeWalletConnectModal();
	await tick();
	expect(view.getByRole('dialog', { name: 'Account selector' })).toBeTruthy();
	expect(view.getByRole('button', { name: 'Back to account selector' })).toBe(back);
});

it('leaves the saved accounts alone when it restores sessions this tab already lists', async () => {
	const props = setup();
	const { registry, walletStore } = getScope(props.scope)!;
	const account = (address: string) => ({
		address,
		walletId: 'walletconnect' as const,
		authenticated: false,
		isWatch: false
	});
	walletStore.addAccounts([account('A'), account('B')]);
	const otherTab = createWalletStore(props.scope);
	otherTab.selectAccount(account('B'));
	otherTab.removeAccount('walletconnect', 'A');

	vi.mocked(registry.reconnectAll).mockResolvedValue(
		new Map([['walletconnect', [{ address: 'A' }, { address: 'B' }]]])
	);
	render(Web3Wallet, { props });
	await vi.waitFor(() => expect(walletStore.initialized).toBe(true));
	const saved = createWalletStore(props.scope);
	expect(saved.accounts.map((a) => a.address)).toEqual(['B']);
	expect(saved.selectedAccount?.address).toBe('B');
});

/** Saves accounts A and B with B selected, then loads the page with `adapter` in the registry. */
async function reload(adapter: WalletAdapter, signedIn?: string) {
	const walletId = adapter.id as 'pera' | 'voiwallet';
	const id = `dropdown-alignment-${scopeId + 1}`;
	const before = createWalletStore(id);
	const account = { walletId, authenticated: false, isWatch: false };
	const b = { ...account, address: 'B', name: 'Account B' };
	before.addAccounts([{ ...account, address: 'A', name: 'Account A' }, b]);
	before.selectAccount(b);
	if (signedIn) document.cookie = `avm-wallet-token-${id}-${signedIn}=token`;

	const props = { ...setup(), onAccountPicked: vi.fn() };
	const { registry, walletStore } = getScope(id)!;
	const { name, icon } = adapter;
	vi.spyOn(registry, 'getEnabledWalletIds').mockReturnValue([walletId]);
	vi.spyOn(registry, 'getWalletInfo').mockReturnValue([
		{ id: walletId, name, icon, supportsAuth: true, isWatchOnly: false }
	]);
	vi.spyOn(registry, 'getAdapter').mockReturnValue(adapter);
	const view = render(Web3Wallet, { props });
	await vi.waitFor(() => expect(walletStore.initialized).toBe(true));
	await fireEvent.click(view.getByRole('button', { name: 'Account B' }));
	return { view, walletStore, props };
}

it('a saved Pera account that is not restored is marked and keeps its selection and sign-in', async () => {
	const { view, walletStore } = await reload(createPeraAdapter(), 'B');

	const [a, b] = view.getAllByRole('option');
	expect(a.textContent).toContain('Not connected');
	expect(b.textContent).toContain('Not connected');
	expect(b.textContent).toContain('Signed in');
	expect(view.getByTitle('Reconnect to Pera Wallet')).toBeTruthy();
	expect(walletStore.accounts).toHaveLength(2);
	expect(walletStore.selectedAccount).toMatchObject({ address: 'B', authenticated: true });
	expect(walletStore.getToken('B')).toBe('token');
});

it('an ended WalletConnect session marks its account until it connects again', async () => {
	const adapter = new WalletConnectAdapter('voiwallet');
	adapter.setScopeId(`dropdown-alignment-${scopeId + 1}`);
	const namespaces = {
		algorand: { methods: ['algo_signTxn'], accounts: ['algorand:test:A', 'algorand:test:B'] }
	};
	const pairing = { uri: 'wc:again@2', approval: async () => ({ topic: 'new', namespaces }) };
	Object.assign(adapter, {
		initialized: true,
		session: { topic: 'old', namespaces },
		_accounts: [{ address: 'A' }, { address: 'B' }],
		provider: { client: { connect: async () => pairing, session: { getAll: () => [] } } }
	});
	const { view, walletStore, props } = await reload(adapter);
	expect(view.queryByText('Not connected')).toBeNull();

	await adapter.validateSession();
	await tick();
	expect(view.getAllByText('Not connected')).toHaveLength(2);
	expect(walletStore.selectedAccount?.address).toBe('B');

	await fireEvent.click(view.getByTitle('Reconnect to Voi Wallet'));
	await vi.waitFor(() => expect(props.onAccountPicked).toHaveBeenCalledTimes(1));
	expect(props.onAccountPicked.mock.calls[0][0]).toMatchObject({ address: 'B' });
	expect(walletStore.selectedAccount?.address).toBe('B');
	expect(walletStore.accounts.some((a) => walletStore.needsReconnect(a))).toBe(false);
});
