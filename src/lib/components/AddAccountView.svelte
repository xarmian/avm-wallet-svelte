<script lang="ts">
	import type { ConnectedAccount } from '../state/types.js';
	import type { WalletId } from '../adapters/types.js';
	import type { WalletInfo } from '../adapters/registry.js';

	import { getContext, onMount } from 'svelte';
	import { SignerDisconnectedError } from '../signing.js';
	import { SCOPE_CONTEXT_KEY, type WalletScope } from '../state/scope.svelte.js';

	import WalletProviderRow from './WalletProviderRow.svelte';

	const { walletStore, providerStore, uiState, registry } =
		getContext<WalletScope>(SCOPE_CONTEXT_KEY);

	interface Props {
		onAccountPicked?: (account: ConnectedAccount) => void;
		accountMode?: 'selection' | 'navigation';
		/** Current account in navigation mode. */
		currentAccount?: Pick<ConnectedAccount, 'address' | 'walletId'> | null;
		/** A wallet to connect again as soon as the view opens. Set to null once that starts. */
		reconnectWalletId?: WalletId | null;
		/** A reconnected wallet does not have the current account: show the list to pick from. */
		onPickNeeded?: () => void;
		autoSignIn?: boolean;
		onBack?: () => void;
		onClose?: () => void;
	}

	let {
		autoSignIn = false,
		onBack,
		onClose,
		onAccountPicked,
		accountMode = 'selection',
		currentAccount = null,
		reconnectWalletId = $bindable(null),
		onPickNeeded
	}: Props = $props();

	// Get available wallets from registry
	const wallets = $derived(registry.getWalletInfo());

	// The attempt in progress, with the number of times its QR dialog had been closed before it.
	let connecting = $state.raw<{ id: WalletId; name: string; dismissals: number } | null>(null);
	const dismissals = (name: string) => uiState.wcDismissals[name] ?? 0;
	// Closing the QR dialog frees the wallets, while the phone may still approve.
	const busyWallet = $derived(
		connecting && dismissals(connecting.name) === connecting.dismissals ? connecting.id : null
	);
	let walletErrors = $state<Partial<Record<WalletId, string>>>({});

	function handleBack() {
		onBack?.();
	}

	// Stays set while the view is open: another try with this wallet is still a reconnect.
	let reconnecting: WalletId | null = null;

	onMount(() => {
		const wallet = wallets.find((w) => w.id === reconnectWalletId);
		reconnectWalletId = null;
		if (!wallet) return;
		reconnecting = wallet.id;
		handleConnect(wallet);
	});

	async function handleConnect(wallet: WalletInfo) {
		if (busyWallet) return;
		const isReconnect = wallet.id === reconnecting;

		const mine = { id: wallet.id, name: wallet.name, dismissals: dismissals(wallet.name) };
		connecting = mine;
		// An approval can come late, after the user moved on.
		const isCurrent = walletStore.beginChoice();
		walletErrors = { ...walletErrors, [wallet.id]: '' };

		try {
			const adapter = registry.getAdapter(wallet.id);
			if (!adapter) {
				throw new Error(`Wallet adapter not found: ${wallet.id}`);
			}

			// Connect to wallet
			const accounts = await adapter.connect();

			if (accounts.length === 0) {
				throw new Error('No accounts returned from wallet');
			}

			// Convert to connected accounts
			const connectedAccounts = accounts.map((a) => ({
				address: a.address,
				walletId: wallet.id,
				authenticated: !wallet.isWatchOnly && !!walletStore.getToken(a.address),
				name: a.name,
				isWatch: wallet.isWatchOnly,
				networkId: providerStore.genesisId
			}));

			const current = accountMode === 'navigation' ? currentAccount : walletStore.selectedAccount;

			// Add accounts to store
			walletStore.addAccounts(connectedAccounts);
			walletStore.updateConnected(wallet.id, adapter.accounts);
			if (!isCurrent()) return;

			// A reconnect keeps the current account, or leaves the choice to the user.
			const picked = isReconnect
				? connectedAccounts.find(
						(a) => a.address === current?.address && a.walletId === current.walletId
					)
				: connectedAccounts[0];
			if (!picked) {
				onPickNeeded?.();
				return;
			}
			const isPicked = (a: ConnectedAccount) =>
				a.walletId === wallet.id && a.address === picked.address;
			const isSignedIn =
				picked.authenticated && walletStore.accounts.some((a) => isPicked(a) && a.authenticated);

			// Auto sign-in if enabled and wallet supports it
			if (autoSignIn && adapter.authenticate && !wallet.isWatchOnly && !isSignedIn) {
				try {
					const finishSignIn = walletStore.beginSignIn(wallet.id, picked.address);
					finishSignIn(await adapter.authenticate(picked.address));
				} catch (signInError) {
					if (signInError instanceof SignerDisconnectedError) {
						walletStore.markNotConnected(picked, adapter.accounts);
					}
					// Sign-in failed, but account is still connected
					console.debug('Auto sign-in failed:', signInError);
				}
			}

			if (!isCurrent()) return;

			// The account may have been removed while the sign-in waited for the wallet.
			if (walletStore.accounts.some(isPicked)) {
				// Select the account in selection mode before reporting the pick.
				if (accountMode === 'selection') walletStore.selectAccount(picked);
				onAccountPicked?.(picked);
			}

			// Close the dropdown after the pick.
			onClose?.();
		} catch (error) {
			console.error(`Failed to connect to ${wallet.name}:`, error);
			if (isCurrent()) {
				walletErrors = {
					...walletErrors,
					[wallet.id]: error instanceof Error ? error.message : 'Connection failed'
				};
			}
		} finally {
			if (connecting === mine) connecting = null;
		}
	}
</script>

<div class="add-account">
	<header class="add-account__header">
		<button
			type="button"
			class="add-account__back"
			onclick={handleBack}
			aria-label={accountMode === 'navigation'
				? 'Back to Your accounts'
				: 'Back to account selector'}
		>
			<svg viewBox="0 0 20 20" fill="currentColor">
				<path
					fill-rule="evenodd"
					d="M12.79 5.23a.75.75 0 01-.02 1.06L8.832 10l3.938 3.71a.75.75 0 11-1.04 1.08l-4.5-4.25a.75.75 0 010-1.08l4.5-4.25a.75.75 0 011.06.02z"
					clip-rule="evenodd"
				/>
			</svg>
		</button>
		<h2 class="add-account__title">Add Account</h2>
	</header>

	<div class="add-account__list">
		{#each wallets as wallet (wallet.id)}
			<WalletProviderRow
				{wallet}
				connecting={busyWallet === wallet.id}
				error={walletErrors[wallet.id] || null}
				onConnect={() => handleConnect(wallet)}
			/>
		{/each}

		{#if wallets.length === 0}
			<div class="add-account__empty">
				<p>No wallets available</p>
			</div>
		{/if}
	</div>
</div>

<style>
	.add-account {
		display: flex;
		flex-direction: column;
	}

	.add-account__header {
		display: flex;
		align-items: center;
		gap: var(--avm-spacing-sm);
		padding: var(--avm-spacing-sm) var(--avm-spacing-md);
		border-bottom: 1px solid rgb(var(--avm-border-color));
	}

	.add-account__back {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 28px;
		height: 28px;
		padding: 0;
		background: none;
		border: none;
		border-radius: var(--avm-radius-sm);
		color: rgb(var(--avm-text-secondary));
		cursor: pointer;
		transition: all var(--avm-transition-fast);
	}

	.add-account__back:hover {
		background-color: rgb(var(--avm-bg-hover));
		color: rgb(var(--avm-text-primary));
	}

	.add-account__back svg {
		width: 16px;
		height: 16px;
	}

	.add-account__title {
		margin: 0;
		font-size: var(--avm-font-size-sm);
		font-weight: var(--avm-font-weight-semibold);
		color: rgb(var(--avm-text-primary));
	}

	.add-account__list {
		display: flex;
		flex-direction: column;
		padding: var(--avm-spacing-xs);
		max-height: 320px;
		overflow-y: auto;
	}

	.add-account__empty {
		padding: var(--avm-spacing-xl);
		text-align: center;
		color: rgb(var(--avm-text-tertiary));
		font-size: var(--avm-font-size-sm);
	}

	.add-account__empty p {
		margin: 0;
	}
</style>
