import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import AccountSelector from './AccountSelector.svelte';
import { createWalletScope, SCOPE_CONTEXT_KEY } from '../state/scope.svelte.js';
import type { WalletAdapter } from '../adapters/types.js';
import type { ConnectedAccount } from '../state/types.js';

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

it('shows why a sign-in failed and clears it on the next try', async () => {
	const scope = createWalletScope('sign-in-message');
	const account = { authenticated: false, isWatch: false };
	// One address connected through two wallets, plus a second address in the failing wallet.
	const accounts: ConnectedAccount[] = [
		{ ...account, address: 'A', name: 'Pera A', walletId: 'pera' },
		{ ...account, address: 'A', name: 'Defly A', walletId: 'defly' },
		{ ...account, address: 'B', name: 'Defly B', walletId: 'defly' }
	];
	scope.walletStore.addAccounts(accounts);
	const authenticate = vi
		.fn()
		.mockRejectedValueOnce(new Error('Network unreachable'))
		.mockResolvedValueOnce('token');
	vi.spyOn(scope.registry, 'getAdapter').mockReturnValue({
		authenticate
	} as unknown as WalletAdapter);
	vi.spyOn(console, 'error').mockImplementation(() => {});

	const view = render(AccountSelector, {
		context: new Map([[SCOPE_CONTEXT_KEY, scope]]),
		props: { showSignInButton: true }
	});
	const row = view.getByRole('option', { name: /Defly A/ });
	const signIn = within(row).getByRole('button', { name: 'Sign in' });

	await fireEvent.click(signIn);
	const alert = await view.findByRole('alert');
	expect(alert.textContent?.trim()).toBe('Sign-in failed: Network unreachable');
	const follows = (a: Element, b: Element) =>
		!!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
	expect(follows(row, alert)).toBe(true);
	expect(follows(alert, view.getByRole('option', { name: /Defly B/ }))).toBe(true);

	await fireEvent.click(signIn);
	await waitFor(() => expect(within(row).getByRole('button', { name: 'Sign out' })).toBeTruthy());
	expect(authenticate).toHaveBeenCalledTimes(2);
	expect(view.queryByRole('alert')).toBeNull();
});
