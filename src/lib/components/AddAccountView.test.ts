import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import AccountSelector from './AccountSelector.svelte';
import AddAccountView from './AddAccountView.svelte';
import WalletConnectModal from './WalletConnectModal.svelte';
import { createWalletScope, SCOPE_CONTEXT_KEY } from '../state/scope.svelte.js';
import type { WalletAccount, WalletAdapter } from '../adapters/types.js';

vi.mock('qrcode', () => ({ default: { toCanvas: vi.fn().mockResolvedValue(undefined) } }));

let id = 0;
beforeEach(() => localStorage.clear());
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

/** Voi Wallet shows a QR code and waits for the phone. Each entry of `pairings` is one attempt. */
function setup() {
	const scope = createWalletScope(`add-account-${++id}`);
	const pairings: {
		approve: (accounts: WalletAccount[]) => void;
		reject: (error: Error) => void;
	}[] = [];
	const voi = {
		connect: vi.fn(() => {
			scope.uiStore.showWalletConnectModal('wc:test@2', 'Voi Wallet');
			return new Promise<WalletAccount[]>((approve, reject) => pairings.push({ approve, reject }));
		}),
		authenticate: vi.fn().mockResolvedValue('token')
	};
	const pera = { connect: vi.fn(() => new Promise<WalletAccount[]>(() => {})) };
	const info = { icon: '', isWatchOnly: false, supportsAuth: true };
	vi.spyOn(scope.registry, 'getWalletInfo').mockReturnValue([
		{ ...info, id: 'voiwallet', name: 'Voi Wallet' },
		{ ...info, id: 'pera', name: 'Pera' }
	]);
	vi.spyOn(scope.registry, 'getAdapter').mockImplementation(
		(walletId) => (walletId === 'pera' ? pera : voi) as unknown as WalletAdapter
	);
	const context = new Map([[SCOPE_CONTEXT_KEY, scope]]);
	const props = { autoSignIn: true, onAccountPicked: vi.fn(), onClose: vi.fn() };
	const dialog = render(WalletConnectModal, { context });
	const view = render(AddAccountView, { context, props });
	return { scope, context, pairings, voi, pera, props, dialog, view };
}

it('closing the QR dialog frees the other wallets', async () => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
	const { pairings, voi, pera, dialog, view } = setup();
	const connectVoi = () => fireEvent.click(view.getByRole('button', { name: /Voi Wallet/ }));
	const closeDialog = () => fireEvent.click(dialog.getByRole('button', { name: 'Close' }));

	await connectVoi();
	expect(view.getByText('Connecting...')).toBeTruthy();
	await closeDialog();
	expect(view.queryByText('Connecting...')).toBeNull();

	await connectVoi();
	expect(voi.connect).toHaveBeenCalledTimes(2);
	pairings[0].reject(new Error('replaced'));
	await waitFor(() => expect(console.error).toHaveBeenCalled());
	expect(view.queryByText('replaced')).toBeNull();
	expect(view.getByText('Connecting...')).toBeTruthy();

	await closeDialog();
	await fireEvent.click(view.getByRole('button', { name: /Pera/ }));
	expect(pera.connect).toHaveBeenCalledTimes(1);
});

it('a late approval does not replace a newer selection', async () => {
	const { scope, context, pairings, voi, props, dialog, view } = setup();
	const { walletStore } = scope;
	const a = { address: 'A', walletId: 'pera' as const, authenticated: false, isWatch: false };
	const b = { ...a, address: 'B' };
	walletStore.addAccounts([a, b]);

	await fireEvent.click(view.getByRole('button', { name: /Voi Wallet/ }));
	await fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
	view.unmount();
	const list = render(AccountSelector, { context });
	await fireEvent.click(list.getAllByRole('option')[1].querySelector('button')!);
	expect(walletStore.selectedAccount).toEqual(b);
	pairings[0].approve([{ address: 'C' }]);

	await waitFor(() => expect(walletStore.accounts.map((x) => x.address)).toEqual(['A', 'B', 'C']));
	await new Promise((resolve) => setTimeout(resolve));
	expect(walletStore.selectedAccount).toEqual(b);
	expect(voi.authenticate).not.toHaveBeenCalled();
	expect(props.onAccountPicked).not.toHaveBeenCalled();
	expect(props.onClose).not.toHaveBeenCalled();
});
