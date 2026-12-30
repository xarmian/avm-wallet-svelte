<script lang="ts">
	import { getContext } from 'svelte';
	import { SCOPE_CONTEXT_KEY, type WalletScope } from '../state/scope.svelte.js';
	import type { ConnectedAccount } from '../state/types.js';
	import type { WalletId } from '../adapters/types.js';
	import { SignerDisconnectedError } from '../signing.js';

	import AccountRow from './AccountRow.svelte';

	const { walletStore, uiStore, registry } = getContext<WalletScope>(SCOPE_CONTEXT_KEY);

	interface Props {
		onAccountPicked?: (account: ConnectedAccount) => void;
		accountMode?: 'selection' | 'navigation';
		currentAccount?: Pick<ConnectedAccount, 'address' | 'walletId'> | null;
		showSignInStatus?: boolean;
		showSignInButton?: boolean;
		autoSignIn?: boolean;
		onAddAccount?: () => void;
		/** Asks to connect a wallet again. Without it no Reconnect button is shown. */
		onReconnect?: (walletId: WalletId) => void;
		onClose?: () => void;
	}

	let {
		showSignInStatus = false,
		showSignInButton = false,
		autoSignIn = false, // eslint-disable-line @typescript-eslint/no-unused-vars
		onAccountPicked,
		accountMode = 'selection',
		currentAccount = null,
		onAddAccount,
		onReconnect,
		onClose
	}: Props = $props();

	// Get accounts and selection from store
	const accounts = $derived(walletStore.accounts);
	const selectedAccount = $derived(
		accountMode === 'navigation' ? currentAccount : walletStore.selectedAccount
	);

	// Group accounts by wallet
	const accountsByWallet = $derived(() => {
		// The registry is not reactive: read the names and icons again once the wallets are ready.
		void walletStore.initialized;
		// eslint-disable-next-line svelte/prefer-svelte-reactivity
		const grouped = new Map<
			string,
			{ walletId: WalletId; walletName: string; icon?: string; accounts: typeof accounts }
		>();

		for (const account of accounts) {
			if (!grouped.has(account.walletId)) {
				const walletInfo = registry.getWalletInfo().find((w) => w.id === account.walletId);
				grouped.set(account.walletId, {
					walletId: account.walletId,
					walletName: walletInfo?.name || account.walletId,
					icon: walletInfo?.icon,
					accounts: []
				});
			}
			grouped.get(account.walletId)!.accounts.push(account);
		}

		return Array.from(grouped.values());
	});

	// Track which account is being signed in
	let signingInAddress = $state<string | null>(null);

	// The last failed sign-in. An address can be connected through two wallets, so keep both keys.
	let signInError = $state<
		(Pick<ConnectedAccount, 'address' | 'walletId'> & { message: string; canceled: boolean }) | null
	>(null);

	function describeSignInError(error: unknown) {
		// Some wallets reject with a plain object instead of an Error.
		const raw = typeof error === 'string' ? error : (error as { message?: unknown })?.message;
		const reason = typeof raw === 'string' ? raw.trim() : '';
		if (/reject|cancel|declin|denied/i.test(reason)) {
			return { message: 'Sign-in canceled', canceled: true };
		}
		return { message: reason ? `Sign-in failed: ${reason}` : 'Sign-in failed', canceled: false };
	}

	function handleSelect(account: ConnectedAccount) {
		walletStore.beginChoice();
		if (accountMode === 'selection') walletStore.selectAccount(account);
		onAccountPicked?.(account);
		onClose?.();
	}

	async function handleSignIn(account: ConnectedAccount) {
		if (signingInAddress) return;

		signingInAddress = account.address;
		signInError = null;
		uiStore.clearAuthError();

		try {
			const adapter = registry.getAdapter(account.walletId);
			if (!adapter?.authenticate) {
				throw new Error('Wallet does not support authentication');
			}

			// A token that arrives after the account was removed or signed out is ignored
			const finishSignIn = walletStore.beginSignIn(account.walletId, account.address);
			finishSignIn(await adapter.authenticate(account.address));
		} catch (error) {
			console.error('Sign-in failed:', error);
			if (error instanceof SignerDisconnectedError) {
				walletStore.markNotConnected(account, registry.getAdapter(account.walletId)?.accounts);
			}
			uiStore.setAuthError(error instanceof Error ? error.message : 'Sign-in failed');
			signInError = {
				address: account.address,
				walletId: account.walletId,
				...describeSignInError(error)
			};
		} finally {
			signingInAddress = null;
		}
	}

	function handleSignOut(account: ConnectedAccount) {
		walletStore.logout(account.walletId, account.address);
	}

	async function handleDisconnect(account: ConnectedAccount) {
		try {
			const adapter = registry.getAdapter(account.walletId);
			if (adapter) {
				await adapter.disconnect();
			}
			// Remove all accounts from this wallet (no address = remove all)
			walletStore.removeAccount(account.walletId);
		} catch (error) {
			console.error('Failed to disconnect:', error);
		}
	}

	function handleAddAccount(event: MouseEvent) {
		event.stopPropagation();
		onAddAccount?.();
	}
</script>

<div class="account-selector">
	{#if accounts.length > 0}
		<div
			class="account-selector__list"
			role="listbox"
			aria-label={accountMode === 'navigation' ? 'Your accounts' : 'Connected accounts'}
		>
			{#each accountsByWallet() as wallet (wallet.walletId)}
				<div class="account-selector__wallet-group">
					<div class="account-selector__wallet-header">
						<div class="account-selector__wallet-info">
							{#if wallet.icon}
								<img src={wallet.icon} alt="" class="account-selector__wallet-icon" />
							{/if}
							<span class="account-selector__wallet-name">{wallet.walletName}</span>
						</div>
						{#if onReconnect && wallet.accounts.some((a) => walletStore.needsReconnect(a))}
							<button
								type="button"
								class="account-selector__reconnect"
								onclick={(e) => {
									e.stopPropagation();
									onReconnect(wallet.walletId);
								}}
								title="Reconnect to {wallet.walletName}"
							>
								Reconnect
							</button>
						{/if}
						<button
							type="button"
							class="account-selector__disconnect"
							onclick={(e) => {
								e.stopPropagation();
								handleDisconnect(wallet.accounts[0]);
							}}
							title="Disconnect from {wallet.walletName}"
						>
							Disconnect
						</button>
					</div>
					{#each wallet.accounts as account (account.address)}
						<AccountRow
							{account}
							{accountMode}
							isSelected={selectedAccount?.address === account.address &&
								selectedAccount?.walletId === account.walletId}
							{showSignInStatus}
							{showSignInButton}
							signingIn={signingInAddress === account.address}
							notConnected={walletStore.needsReconnect(account)}
							signInError={signInError?.address === account.address &&
							signInError.walletId === account.walletId
								? signInError
								: null}
							onSelect={() => handleSelect(account)}
							onSignIn={() => handleSignIn(account)}
							onSignOut={() => handleSignOut(account)}
						/>
					{/each}
				</div>
			{/each}
		</div>
	{:else}
		<div class="account-selector__empty">
			<p class="account-selector__empty-text">No accounts connected</p>
			<p class="account-selector__empty-hint">Add an account to get started</p>
		</div>
	{/if}

	<div class="account-selector__footer">
		<button type="button" class="account-selector__add" onclick={handleAddAccount}>
			<svg
				class="account-selector__add-icon"
				viewBox="0 0 20 20"
				fill="currentColor"
				aria-hidden="true"
			>
				<path
					d="M10 3a1 1 0 011 1v5h5a1 1 0 110 2h-5v5a1 1 0 11-2 0v-5H4a1 1 0 110-2h5V4a1 1 0 011-1z"
				/>
			</svg>
			Add Account
		</button>
	</div>
</div>

<style>
	.account-selector {
		display: flex;
		flex-direction: column;
	}

	.account-selector__list {
		display: flex;
		flex-direction: column;
		padding: var(--avm-spacing-xs);
		max-height: 320px;
		overflow-y: auto;
	}

	.account-selector__wallet-group {
		margin-bottom: var(--avm-spacing-xs);
	}

	.account-selector__wallet-group:last-child {
		margin-bottom: 0;
	}

	.account-selector__wallet-header {
		display: flex;
		align-items: center;
		padding: var(--avm-spacing-xs) var(--avm-spacing-sm);
		border-bottom: 1px solid rgb(var(--avm-border-color));
		margin-bottom: var(--avm-spacing-xs);
	}

	.account-selector__wallet-info {
		display: flex;
		flex: 1;
		min-width: 0;
		align-items: center;
		gap: var(--avm-spacing-xs);
	}

	.account-selector__wallet-icon {
		flex-shrink: 0;
		width: 16px;
		height: 16px;
		object-fit: contain;
	}

	.account-selector__wallet-name {
		font-size: var(--avm-font-size-xs);
		font-weight: var(--avm-font-weight-semibold);
		color: rgb(var(--avm-text-secondary));
		text-transform: uppercase;
		letter-spacing: 0.02em;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.account-selector__reconnect,
	.account-selector__disconnect {
		flex-shrink: 0;
		padding: 2px 8px;
		font-size: 11px;
		font-weight: var(--avm-font-weight-medium);
		background: none;
		border: none;
		border-radius: var(--avm-radius-sm);
		cursor: pointer;
		transition: all var(--avm-transition-fast);
	}

	.account-selector__reconnect {
		color: rgb(var(--avm-color-primary));
	}

	.account-selector__reconnect:hover {
		background-color: rgb(var(--avm-bg-hover));
	}

	.account-selector__disconnect {
		color: rgb(var(--avm-text-tertiary));
	}

	.account-selector__disconnect:hover {
		color: rgb(var(--avm-color-error));
		background-color: rgb(var(--avm-color-error) / 0.1);
	}

	.account-selector__empty {
		padding: var(--avm-spacing-xl) var(--avm-spacing-md);
		text-align: center;
	}

	.account-selector__empty-text {
		margin: 0;
		font-size: var(--avm-font-size-sm);
		font-weight: var(--avm-font-weight-medium);
		color: rgb(var(--avm-text-primary));
	}

	.account-selector__empty-hint {
		margin: var(--avm-spacing-xs) 0 0;
		font-size: var(--avm-font-size-xs);
		color: rgb(var(--avm-text-tertiary));
	}

	.account-selector__footer {
		padding: var(--avm-spacing-xs);
		border-top: 1px solid rgb(var(--avm-border-color));
	}

	.account-selector__add {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: var(--avm-spacing-xs);
		width: 100%;
		padding: var(--avm-spacing-sm) var(--avm-spacing-md);
		background-color: rgb(var(--avm-color-primary));
		border: none;
		border-radius: var(--avm-radius-md);
		font-size: var(--avm-font-size-sm);
		font-weight: var(--avm-font-weight-medium);
		color: rgb(var(--avm-color-on-primary));
		cursor: pointer;
		transition: all var(--avm-transition-fast);
	}

	.account-selector__add:hover {
		background-color: rgb(var(--avm-color-primary-hover));
	}

	.account-selector__add-icon {
		width: 16px;
		height: 16px;
	}
</style>
