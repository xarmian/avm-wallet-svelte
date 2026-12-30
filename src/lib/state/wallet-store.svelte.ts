import { BROWSER } from 'esm-env';
import Cookies from 'js-cookie';
import type { WalletAccount, WalletId } from '../adapters/types.js';
import type {
	ConnectedAccount,
	PersistedState,
	AccountAddedHandler,
	AccountAuthenticatedHandler,
	AccountRemovedHandler
} from './types.js';

type SavedAccount = PersistedState['accounts'][number];
type AccountKey = Pick<ConnectedAccount, 'address' | 'walletId'>;

const keyOf = (a: AccountKey) => `${a.walletId}:${a.address}`;

/**
 * Create the wallet store.
 * Uses Svelte 5 runes for reactive state management.
 * @param scopeId - Scope identifier for storage key namespacing. 'default' preserves existing keys.
 */
export function createWalletStore(scopeId = 'default') {
	const STORAGE_KEY = scopeId === 'default' ? 'avm-wallet-state' : `avm-wallet-state-${scopeId}`;
	const TOKEN_PREFIX = scopeId === 'default' ? 'avm-wallet-token-' : `avm-wallet-token-${scopeId}-`;

	/**
	 * Load persisted state from localStorage.
	 */
	function loadPersistedState(): PersistedState | null {
		if (!BROWSER) return null;

		try {
			const stored = localStorage.getItem(STORAGE_KEY);
			if (stored) {
				return JSON.parse(stored);
			}
		} catch (e) {
			console.warn('Failed to load persisted wallet state:', e);
		}
		return null;
	}

	/**
	 * Save state to localStorage.
	 */
	function persistState(state: PersistedState): void {
		if (!BROWSER) return;

		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
		} catch (e) {
			console.warn('Failed to persist wallet state:', e);
		}
	}

	// Load initial state
	const persisted = loadPersistedState();

	// Core state using $state rune
	let accounts = $state<ConnectedAccount[]>([]);
	let selectedAccount = $state<ConnectedAccount | null>(null);
	let initialized = $state(false);
	let loading = $state(false);
	/** Keys of the listed accounts that their wallet cannot sign for now. Never saved. */
	let notConnected = $state.raw<string[]>([]);

	// Restore persisted accounts (without auth status - tokens are in cookies)
	if (persisted?.accounts) {
		accounts = persisted.accounts.map((a) => ({
			address: a.address,
			walletId: a.walletId,
			isWatch: a.isWatch,
			name: a.name,
			networkId: a.networkId,
			authenticated: hasValidToken(a.address)
		}));

		// Restore selected account
		if (persisted.selectedAddress && persisted.selectedWalletId) {
			selectedAccount =
				accounts.find(
					(a) =>
						a.address === persisted.selectedAddress && a.walletId === persisted.selectedWalletId
				) ?? null;
		}
	}

	// Event handlers
	let onAccountAdded: AccountAddedHandler | null = null;
	let onAccountAuthenticated: AccountAuthenticatedHandler | null = null;
	let onAccountRemoved: AccountRemovedHandler | null = null;

	/**
	 * Check if an address has a valid auth token.
	 */
	function hasValidToken(address: string): boolean {
		if (!BROWSER) return false;
		const token = Cookies.get(`${TOKEN_PREFIX}${address}`);
		return !!token;
	}

	/**
	 * Apply one change to the saved accounts and save this tab's selection.
	 */
	function persist(change: (saved: SavedAccount[]) => SavedAccount[] = (saved) => saved): void {
		// Read at write time: another tab, or a handler, may have saved since this tab last read.
		const latest = loadPersistedState();
		const saved = change(latest?.accounts ?? []).map((a) => ({
			address: a.address,
			walletId: a.walletId,
			isWatch: a.isWatch,
			name: a.name,
			networkId: a.networkId
		}));

		const find = (address?: string | null, walletId?: WalletId | null) =>
			saved.find((a) => a.address === address && a.walletId === walletId);
		const selected =
			find(selectedAccount?.address, selectedAccount?.walletId) ??
			find(latest?.selectedAddress, latest?.selectedWalletId) ??
			saved[0];

		persistState({
			accounts: saved,
			selectedAddress: selected?.address ?? null,
			selectedWalletId: selected?.walletId ?? null
		});
	}

	function setAuthenticated(walletId: WalletId, address: string, token: string): void {
		// Store token in cookie
		Cookies.set(`${TOKEN_PREFIX}${address}`, token, {
			secure: true,
			sameSite: 'strict',
			expires: 90 // days
		});

		// Update account state
		accounts = accounts.map((a) => {
			if (a.walletId === walletId && a.address === address) {
				const updated = { ...a, authenticated: true };
				onAccountAuthenticated?.(updated);
				return updated;
			}
			return a;
		});

		// Update selected account if it matches
		if (selectedAccount?.address === address && selectedAccount?.walletId === walletId) {
			selectedAccount = { ...selectedAccount, authenticated: true };
		}

		persist();
	}

	/** How often sign-ins were ended for one account, for a whole wallet, or for all (key ''). */
	const endings: Record<string, number> = {};

	function endSignIns(walletId?: WalletId, address?: string): void {
		const key = [walletId, address].filter(Boolean).join(':');
		endings[key] = (endings[key] ?? 0) + 1;
	}

	/** Grows with every removal, sign-out or reset that covers the account. */
	function signInEndings(walletId: WalletId, address: string): number {
		return ['', walletId, `${walletId}:${address}`].reduce((n, key) => n + (endings[key] ?? 0), 0);
	}

	/** Grows whenever the user starts to connect or picks an account. */
	let choices = 0;

	return {
		// Getters for reactive state
		get accounts() {
			return accounts;
		},
		get selectedAccount() {
			return selectedAccount;
		},
		get initialized() {
			return initialized;
		},
		get loading() {
			return loading;
		},

		// Derived getters
		get connectedWalletIds(): WalletId[] {
			return [...new Set(accounts.map((a) => a.walletId))];
		},

		get authenticatedAccounts(): ConnectedAccount[] {
			return accounts.filter((a) => a.authenticated);
		},

		get hasAccounts(): boolean {
			return accounts.length > 0;
		},

		/**
		 * Whether a listed account cannot sign until its wallet is connected again. False until the
		 * saved sessions have been restored, as an account may just not be restored yet.
		 */
		needsReconnect(account: AccountKey): boolean {
			return initialized && notConnected.includes(keyOf(account));
		},

		// Actions
		/**
		 * Mark which listed accounts of a wallet are not connected, from the accounts its adapter
		 * holds now. An adapter that does not tell leaves the marks as they are.
		 */
		updateConnected(walletId: WalletId, held: readonly WalletAccount[] | undefined): void {
			if (!held) return;
			const missing = accounts.filter(
				(a) => a.walletId === walletId && !a.isWatch && !held.some((h) => h.address === a.address)
			);
			notConnected = [
				...notConnected.filter((key) => !key.startsWith(`${walletId}:`)),
				...missing.map(keyOf)
			];
		},

		/**
		 * Mark a listed account as not connected, after its wallet refused to sign for it. The
		 * wallet's other accounts are marked from those its adapter still holds.
		 */
		markNotConnected(account: AccountKey, held?: readonly WalletAccount[]): void {
			this.updateConnected(account.walletId, held);
			const key = keyOf(account);
			if (notConnected.includes(key)) return;
			if (accounts.some((a) => keyOf(a) === key && !a.isWatch)) {
				notConnected = [...notConnected, key];
			}
		},

		setInitialized(value: boolean): void {
			initialized = value;
		},

		setLoading(value: boolean): void {
			loading = value;
		},

		/**
		 * Add accounts to the store.
		 */
		addAccounts(newAccounts: ConnectedAccount[]): void {
			if (newAccounts.length === 0) return;

			const notIn = (list: SavedAccount[]) => {
				const existing = new Set(list.map((a) => `${a.walletId}:${a.address}`));
				return newAccounts.filter((a) => !existing.has(`${a.walletId}:${a.address}`));
			};
			const toAdd = notIn(accounts);

			if (toAdd.length > 0) {
				accounts = [...accounts, ...toAdd];

				// Auto-select first account if none selected
				if (!selectedAccount && accounts.length > 0) {
					selectedAccount = accounts[0];
				}
			}

			const added = newAccounts.map(keyOf);
			notConnected = notConnected.filter((key) => !added.includes(key));

			persist((saved) => [...saved, ...notIn(saved)]);

			// Notify handlers
			toAdd.forEach((a) => onAccountAdded?.(a));
		},

		/**
		 * Remove accounts from the store.
		 */
		removeAccount(walletId: WalletId, address?: string): void {
			endSignIns(walletId, address);

			const isRemoved = (a: SavedAccount) =>
				a.walletId === walletId && (!address || a.address === address);
			const toRemove = accounts.filter(isRemoved);

			// The token is stored per address, so keep it while another entry that can sign in has
			// the address. A watch entry cannot: it has no sign-in status and no way to sign out.
			// The saved list decides, because another tab may have added or removed entries.
			const savedAccounts = () => loadPersistedState()?.accounts ?? [];
			const addresses = new Set(
				[...toRemove, ...savedAccounts().filter(isRemoved)].map((a) => a.address)
			);
			const removeUnusedToken = (address: string) => {
				if (!savedAccounts().some((a) => a.address === address && !a.isWatch && !isRemoved(a))) {
					Cookies.remove(`${TOKEN_PREFIX}${address}`);
				}
			};

			addresses.forEach(removeUnusedToken);
			toRemove.forEach((a) => onAccountRemoved?.(a));

			// A handler may have removed the last other entry with the address
			addresses.forEach(removeUnusedToken);

			// An entry another tab removed is still listed here, and may just have lost its token
			const refreshStatus = (a: ConnectedAccount) =>
				a.authenticated && addresses.has(a.address) && !hasValidToken(a.address)
					? { ...a, authenticated: false }
					: a;
			accounts = accounts.filter((a) => !isRemoved(a)).map(refreshStatus);
			const removed = toRemove.map(keyOf);
			notConnected = notConnected.filter((key) => !removed.includes(key));
			if (selectedAccount) selectedAccount = refreshStatus(selectedAccount);

			// Update selection if needed
			if (
				selectedAccount &&
				toRemove.some(
					(a) => a.address === selectedAccount?.address && a.walletId === selectedAccount?.walletId
				)
			) {
				selectedAccount = accounts[0] ?? null;
			}

			// Disconnecting the watch wallet passes no address. Keep watch accounts that another tab
			// saved and this tab never showed.
			const isUnseenWatch = (a: SavedAccount) =>
				a.isWatch && !address && !toRemove.some((seen) => seen.address === a.address);

			persist((saved) => saved.filter((a) => !isRemoved(a) || isUnseenWatch(a)));
		},

		/**
		 * Select an account.
		 */
		selectAccount(account: ConnectedAccount): void {
			const found = accounts.find(
				(a) => a.address === account.address && a.walletId === account.walletId
			);

			if (found) {
				selectedAccount = found;
				persist();
			}
		},

		/**
		 * Note that the user starts to connect a wallet or picks an account. The returned function
		 * says whether that is still their latest choice. Selecting an account in the store is not
		 * a choice by itself: the store and the app also do that on their own.
		 */
		beginChoice(): () => boolean {
			const choice = ++choices;
			return () => choice === choices;
		},

		/**
		 * Select account by address.
		 */
		selectByAddress(address: string): void {
			const found = accounts.find((a) => a.address === address);
			if (found) {
				selectedAccount = found;
				persist();
			}
		},

		/**
		 * Set an account as authenticated and store its token.
		 */
		setAuthenticated,

		/**
		 * Begin a sign-in. Call the returned function with the token the wallet answers with: it
		 * stores the token and returns true, or does nothing and returns false when the account
		 * is no longer listed, or was removed or signed out since the sign-in began.
		 */
		beginSignIn(walletId: WalletId, address: string): (token: string) => boolean {
			const isListed = (list: SavedAccount[]) =>
				list.some((a) => a.walletId === walletId && a.address === address);
			// Not saved when storage is out of reach. Else another tab can remove it there.
			const isSaved = () => isListed(loadPersistedState()?.accounts ?? []);
			const begun = signInEndings(walletId, address);
			const wasSaved = isSaved();
			return (token) => {
				if (
					signInEndings(walletId, address) !== begun ||
					!isListed(accounts) ||
					(wasSaved && !isSaved())
				) {
					return false;
				}
				setAuthenticated(walletId, address, token);
				return true;
			};
		},

		/**
		 * Log out an account (remove auth token).
		 */
		logout(walletId: WalletId, address: string): void {
			endSignIns(walletId, address);
			Cookies.remove(`${TOKEN_PREFIX}${address}`);

			accounts = accounts.map((a) => {
				if (a.walletId === walletId && a.address === address) {
					return { ...a, authenticated: false };
				}
				return a;
			});

			// Update selected account if it matches
			if (selectedAccount?.address === address && selectedAccount?.walletId === walletId) {
				selectedAccount = { ...selectedAccount, authenticated: false };
			}

			persist();
		},

		/**
		 * Get the auth token for an address.
		 */
		getToken(address: string): string | undefined {
			if (!BROWSER) return undefined;
			return Cookies.get(`${TOKEN_PREFIX}${address}`);
		},

		/**
		 * Update account name (e.g., from Envoi resolution).
		 */
		updateAccountName(address: string, name: string): void {
			accounts = accounts.map((a) => {
				if (a.address === address) {
					return { ...a, name };
				}
				return a;
			});

			if (selectedAccount?.address === address) {
				selectedAccount = { ...selectedAccount, name };
			}

			persist((saved) => saved.map((a) => (a.address === address ? { ...a, name } : a)));
		},

		/**
		 * Clear all accounts and tokens.
		 */
		reset(): void {
			endSignIns();
			accounts.forEach((a) => {
				Cookies.remove(`${TOKEN_PREFIX}${a.address}`);
			});

			accounts = [];
			notConnected = [];
			selectedAccount = null;

			if (BROWSER) {
				localStorage.removeItem(STORAGE_KEY);
			}
		},

		// Event handler registration
		onAdd(handler: AccountAddedHandler): () => void {
			onAccountAdded = handler;
			return () => {
				onAccountAdded = null;
			};
		},

		onAuth(handler: AccountAuthenticatedHandler): () => void {
			onAccountAuthenticated = handler;
			return () => {
				onAccountAuthenticated = null;
			};
		},

		onRemove(handler: AccountRemovedHandler): () => void {
			onAccountRemoved = handler;
			return () => {
				onAccountRemoved = null;
			};
		}
	};
}

/**
 * Singleton wallet store instance.
 */
export const walletStore = createWalletStore();
