import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Cookies from 'js-cookie';
import { createWalletStore } from './wallet-store.svelte.js';
import type { ConnectedAccount } from './types.js';

const account = (
	address: string,
	walletId: ConnectedAccount['walletId'] = 'pera'
): ConnectedAccount => ({
	address,
	walletId,
	authenticated: false,
	isWatch: false
});
// setAuthenticated writes a Secure cookie, which jsdom refuses on http.
const seedToken = (scope: string, address: string, token: string) =>
	Cookies.set(`avm-wallet-token-${scope}-${address}`, token);
beforeEach(() => {
	localStorage.clear();
	Object.keys(Cookies.get()).forEach((name) => Cookies.remove(name));
});
afterEach(() => vi.restoreAllMocks());

it('only auto-selects when nothing is selected and preserves a user selection on add', () => {
	const store = createWalletStore('selection-add');
	const a = account('A');
	const b = account('B');
	store.addAccounts([a, b]);
	expect(store.selectedAccount).toEqual(a);
	store.selectAccount(b);
	store.addAccounts([account('C')]);
	expect(store.selectedAccount).toEqual(b);
});

it('restores the persisted selection pair and preserves it on add', () => {
	const accounts = [account('A'), account('A', 'defly')];
	localStorage.setItem(
		'avm-wallet-state-selection-restore',
		JSON.stringify({
			accounts,
			selectedAddress: 'A',
			selectedWalletId: 'defly'
		})
	);
	const store = createWalletStore('selection-restore');
	expect(store.selectedAccount).toEqual(accounts[1]);
	store.addAccounts([account('C')]);
	expect(store.selectedAccount).toEqual(accounts[1]);
});

it('keeps selection when a different address is removed', () => {
	const store = createWalletStore('selection-remove-other');
	const selected = account('C');
	store.addAccounts([account('A'), account('B'), selected]);
	store.selectAccount(selected);
	store.removeAccount('pera', 'B');
	expect(store.selectedAccount).toEqual(selected);
});

it('keeps the selected pair when the same address in another wallet is removed', () => {
	const store = createWalletStore('selection-remove-pair');
	const selected = account('A', 'defly');
	store.addAccounts([account('C'), account('A'), selected]);
	store.selectAccount(selected);
	store.removeAccount('pera', 'A');
	expect(store.selectedAccount).toEqual(selected);
});

it('falls back to the first remaining account, then null, when the selected pair is removed', () => {
	const store = createWalletStore('selection-fallback');
	const a = account('A');
	store.addAccounts([a, account('B', 'defly')]);
	store.selectAccount(store.accounts[1]);
	store.removeAccount('defly');
	expect(store.selectedAccount).toEqual(a);
	store.removeAccount('pera', 'A');
	expect(store.selectedAccount).toBeNull();
});

it('keeps the token until the last wallet with the address is removed', () => {
	const scope = 'token-shared';
	const store = createWalletStore(scope);
	store.addAccounts([account('A'), account('A', 'defly')]);
	seedToken(scope, 'A', 'token-a');
	expect(store.getToken('A')).toBe('token-a');
	store.removeAccount('pera', 'A');
	expect(store.getToken('A')).toBe('token-a');
	store.removeAccount('defly', 'A');
	expect(store.getToken('A')).toBeUndefined();
});

it('removes only the tokens of addresses no other wallet has when a whole wallet is removed', () => {
	const scope = 'token-wallet';
	const store = createWalletStore(scope);
	store.addAccounts([account('A'), account('B'), account('A', 'defly')]);
	seedToken(scope, 'A', 'token-a');
	seedToken(scope, 'B', 'token-b');
	expect(store.getToken('A')).toBe('token-a');
	expect(store.getToken('B')).toBe('token-b');
	store.removeAccount('pera');
	expect(store.getToken('A')).toBe('token-a');
	expect(store.getToken('B')).toBeUndefined();
});

it('removes the token when only a watch entry is left with the address', () => {
	const scope = 'token-watch-left';
	const store = createWalletStore(scope);
	store.addAccounts([account('A'), { ...account('A', 'watch'), isWatch: true }]);
	seedToken(scope, 'A', 'token-a');
	expect(store.getToken('A')).toBe('token-a');
	store.removeAccount('pera', 'A');
	expect(store.getToken('A')).toBeUndefined();
});

it('keeps the token when a watch entry is removed and a wallet still has the address', () => {
	const scope = 'token-watch-removed';
	const store = createWalletStore(scope);
	store.addAccounts([account('A'), { ...account('A', 'watch'), isWatch: true }]);
	seedToken(scope, 'A', 'token-a');
	expect(store.getToken('A')).toBe('token-a');
	store.removeAccount('watch', 'A');
	expect(store.getToken('A')).toBe('token-a');
});

it('removes the token on logout even when another wallet has the address', () => {
	const scope = 'token-logout';
	const store = createWalletStore(scope);
	store.addAccounts([account('A'), account('A', 'defly')]);
	seedToken(scope, 'A', 'token-a');
	expect(store.getToken('A')).toBe('token-a');
	store.logout('pera', 'A');
	expect(store.getToken('A')).toBeUndefined();
});

it('keeps an account that a remove handler adds', () => {
	const store = createWalletStore('remove-handler-add');
	store.addAccounts([account('A')]);
	store.onRemove(() => store.addAccounts([account('B', 'defly')]));
	store.removeAccount('pera', 'A');
	expect(store.accounts).toEqual([account('B', 'defly')]);
});

it('removes the token when a remove handler removes the other wallet with the address', () => {
	const scope = 'token-handler';
	const store = createWalletStore(scope);
	store.addAccounts([account('A'), account('A', 'defly')]);
	seedToken(scope, 'A', 'token-a');
	expect(store.getToken('A')).toBe('token-a');
	store.onRemove((removed) => {
		if (removed.walletId === 'pera') store.removeAccount('defly', 'A');
	});
	store.removeAccount('pera', 'A');
	expect(store.accounts).toEqual([]);
	expect(store.getToken('A')).toBeUndefined();
});

it('keeps accounts another tab saved when this tab adds, selects or renames', () => {
	const scope = 'tabs-keep';
	const savedAddresses = () => createWalletStore(scope).accounts.map((a) => a.address);
	const other = createWalletStore(scope);
	other.addAccounts([account('A')]);
	const stale = createWalletStore(scope);

	other.addAccounts([account('B')]);
	stale.addAccounts([account('C')]);
	expect(savedAddresses()).toEqual(['A', 'B', 'C']);

	other.addAccounts([account('D')]);
	stale.selectAccount(account('C'));
	expect(savedAddresses()).toEqual(['A', 'B', 'C', 'D']);
	expect(createWalletStore(scope).selectedAccount).toEqual(account('C'));

	other.addAccounts([account('E')]);
	stale.updateAccountName('A', 'Alice');
	expect(savedAddresses()).toEqual(['A', 'B', 'C', 'D', 'E']);
	expect(createWalletStore(scope).accounts[0].name).toBe('Alice');
});

it('does not bring back an account another tab removed', () => {
	const scope = 'tabs-removed';
	const other = createWalletStore(scope);
	other.addAccounts([account('A'), account('B')]);
	const stale = createWalletStore(scope);

	other.removeAccount('pera', 'B');
	stale.selectAccount(account('B'));
	expect(createWalletStore(scope).accounts).toEqual([account('A')]);
	expect(createWalletStore(scope).selectedAccount).toEqual(account('A'));

	stale.addAccounts([account('B')]);
	expect(createWalletStore(scope).accounts).toEqual([account('A'), account('B')]);
});

it('keeps watch accounts this tab never showed when the watch wallet is disconnected', () => {
	const scope = 'tabs-watch';
	const watch = (address: string) => ({ ...account(address, 'watch'), isWatch: true });
	const other = createWalletStore(scope);
	other.addAccounts([watch('A')]);
	const stale = createWalletStore(scope);

	other.addAccounts([watch('B')]);
	stale.removeAccount('watch');
	expect(createWalletStore(scope).accounts).toEqual([watch('B')]);

	stale.removeAccount('watch', 'B');
	expect(createWalletStore(scope).accounts).toEqual([]);
});

it('decides which tokens to remove from the saved accounts, not from what this tab lists', () => {
	const scope = 'tabs-token';
	const other = createWalletStore(scope);
	other.addAccounts([account('A'), account('B'), account('B', 'lute')]);
	['A', 'B', 'C'].forEach((address) => seedToken(scope, address, `token-${address}`));
	const stale = createWalletStore(scope);
	other.addAccounts([account('A', 'lute'), account('C')]);
	other.removeAccount('lute', 'B');

	stale.removeAccount('pera');
	expect(createWalletStore(scope).accounts).toEqual([
		{ ...account('A', 'lute'), authenticated: true }
	]);
	expect(stale.getToken('A')).toBe('token-A');
	expect(stale.getToken('B')).toBeUndefined();
	expect(stale.getToken('C')).toBeUndefined();
	// Still listed here, but no longer signed in
	expect(stale.accounts).toEqual([account('B', 'lute')]);
	expect(stale.selectedAccount).toEqual(account('B', 'lute'));
});

it.each<[string, (store: ReturnType<typeof createWalletStore>) => void]>([
	['the account is removed', (store) => store.removeAccount('pera', 'A')],
	[
		'its wallet is removed and connected again',
		(store) => {
			store.removeAccount('pera');
			store.addAccounts([account('A')]);
		}
	],
	['the account is signed out', (store) => store.logout('pera', 'A')],
	[
		'another tab reset the store',
		(store) => {
			createWalletStore('late-token').reset();
			expect(store.hasAccounts).toBe(true);
		}
	]
])('does not sign in with a token that arrives after %s', (_, change) => {
	const store = createWalletStore('late-token');
	const setCookie = vi.spyOn(Cookies, 'set');
	store.addAccounts([account('A')]);
	const finishSignIn = store.beginSignIn('pera', 'A');
	change(store);
	expect(finishSignIn('token-a')).toBe(false);
	expect(setCookie).not.toHaveBeenCalled();
	expect(store.authenticatedAccounts).toEqual([]);

	// A new attempt counts
	store.addAccounts([account('A')]);
	expect(store.beginSignIn('pera', 'A')('token-a')).toBe(true);
	expect(setCookie).toHaveBeenCalledOnce();
	expect(store.accounts).toEqual([{ ...account('A'), authenticated: true }]);
});
