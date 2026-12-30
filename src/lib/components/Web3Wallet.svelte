<script lang="ts">
	import '../styles/theme.css';
	import type { Algodv2, Indexer } from 'algosdk';
	import type { Snippet } from 'svelte';
	import type { WalletId, WalletConnectConfig } from '../adapters/types.js';
	import type { ConnectedAccount } from '../state/types.js';

	import { onMount, onDestroy, setContext } from 'svelte';
	import { onSessionStateChange, onWalletConnectModal } from '../adapters/walletconnect.js';
	import {
		createWalletScope,
		getScope,
		registerScope,
		unregisterScope,
		SCOPE_CONTEXT_KEY,
		type WalletScope
	} from '../state/scope.svelte.js';

	import AccountSelector from './AccountSelector.svelte';
	import AddAccountView from './AddAccountView.svelte';
	import AuthModal from './AuthModal.svelte';
	import WalletConnectModal from './WalletConnectModal.svelte';
	import { resolveDropdownAlign } from './dropdown-align.js';

	// Props interface
	interface Props {
		onAccountPicked?: (account: ConnectedAccount) => void;
		/** Account picks update store selection by default; navigation only emits the pick. */
		accountMode?: 'selection' | 'navigation';
		/** Current connected account pair in navigation mode. Omit or pass null for no current row. */
		currentAccount?: Pick<ConnectedAccount, 'address' | 'walletId'> | null;
		/** Shown on the default trigger while no account is connected in this scope. */
		connectLabel?: string;
		/** Algorand node client (required) */
		algodClient: Algodv2;
		/** Indexer client (optional) */
		indexerClient?: Indexer;
		/** Which wallets to enable */
		enabledWallets?: WalletId[];
		/** Allow watch-only accounts */
		allowWatchAccounts?: boolean;
		/** Display mode: dropdown or modal */
		displayMode?: 'dropdown' | 'modal';
		/** Dropdown alignment; auto measures available space when opened. */
		dropdownAlign?: 'auto' | 'start' | 'end';
		/** WalletConnect project configuration */
		wcConfig?: WalletConnectConfig;
		/** Additional CSS classes for the container */
		class?: string;
		/** Instance ID for targeted external control via uiStore.openWalletList(id) */
		id?: string;
		/** Scope identifier for multi-chain support. Omit or 'default' for single-chain backward compat. */
		scope?: string;

		/** Auto sign-in after connecting */
		autoSignIn?: boolean;
		/** Show sign-in button on accounts */
		showSignInButton?: boolean;
		/** Show sign-in status indicator */
		showSignInStatus?: boolean;

		/** Custom trigger button content. selectedAccount always reflects the store selection. */
		trigger?: Snippet<
			[
				{
					selectedAccount: ConnectedAccount | null;
					toggle: () => void;
					isOpen: boolean;
				}
			]
		>;
	}

	let {
		algodClient,
		indexerClient,
		enabledWallets = ['pera', 'defly', 'kibisis', 'lute', 'walletconnect', 'biatec', 'voiwallet'],
		allowWatchAccounts = false,
		displayMode = 'dropdown',
		dropdownAlign = 'auto',
		wcConfig,
		class: className = '',
		id,
		scope,
		autoSignIn = false,
		showSignInButton = false,
		showSignInStatus = true,
		trigger,
		onAccountPicked,
		accountMode = 'selection',
		currentAccount = null,
		connectLabel
	}: Props = $props();

	// Resolve scope (intentionally captured once at init -- scope identity must not change after mount)
	// svelte-ignore state_referenced_locally
	const scopeId = scope ?? 'default';
	const walletScope: WalletScope = getScope(scopeId) ?? createWalletScope(scopeId);
	registerScope(walletScope);

	// Destructure scope for local use
	const { walletStore, providerStore, uiStore, uiState, registry } = walletScope;
	const triggerAccount = $derived(
		accountMode === 'navigation'
			? walletStore.accounts.find(
					(account) =>
						account.address === currentAccount?.address &&
						account.walletId === currentAccount?.walletId
				)
			: walletStore.selectedAccount
	);

	// Set context for child components
	setContext(SCOPE_CONTEXT_KEY, walletScope);

	// Local state
	let containerRef = $state<HTMLElement | null>(null);
	let dropdownRef = $state<HTMLElement | null>(null);
	let autoAlignment = $state<'start' | 'end'>('start');
	const alignment = $derived(dropdownAlign === 'auto' ? autoAlignment : dropdownAlign);
	let initError = $state<string | null>(null);
	let wcUnsubscribe: (() => void) | null = null;
	let destroyed = false;

	// UI state - uses scoped uiStore for external control
	let showList = $state(false);
	let currentView = $state<'selector' | 'add-account'>('selector');
	let reconnectWalletId = $state<WalletId | null>(null);
	let openedViaGlobal = $state(false); // Track if opened via uiStore

	// Effects run after the panel mounts, only in the browser. SSR keeps auto at start.
	// The panel is positioned against the container (left: 0 / right: 0), so the container's rect is
	// what decides overflow, whatever a custom trigger snippet renders inside it. Re-measured on resize
	// while open.
	$effect(() => {
		if (!showList) {
			autoAlignment = 'start';
			return;
		}
		if (displayMode !== 'dropdown' || dropdownAlign !== 'auto' || !dropdownRef || !containerRef) {
			return;
		}
		const measure = () => {
			if (!dropdownRef || !containerRef) return;
			autoAlignment = resolveDropdownAlign(
				containerRef.getBoundingClientRect(),
				dropdownRef.getBoundingClientRect().width,
				document.documentElement.clientWidth || window.innerWidth
			);
		};
		measure();
		window.addEventListener('resize', measure);
		return () => window.removeEventListener('resize', measure);
	});

	// Sync with scoped uiState for external control (e.g., uiStore.openWalletList(id))
	// Only react if this instance is specifically targeted by id
	$effect(() => {
		const globalShowList = uiState.showWalletList;
		const targetInstance = uiState.targetInstance;

		// Only react if we have an id AND we're specifically targeted
		// This prevents instances from reacting to untargeted calls
		const isTargeted = id !== undefined && targetInstance === id;

		if (isTargeted) {
			if (globalShowList && !showList) {
				showList = true;
				currentView = 'selector';
				openedViaGlobal = true;
			} else if (!globalShowList && showList && openedViaGlobal) {
				showList = false;
				currentView = 'selector';
				openedViaGlobal = false;
			}
		}
	});

	// Initialize on mount
	onMount(() => {
		if (typeof document !== 'undefined') {
			document.addEventListener('click', handleClickOutside);
		}
		initializeWallet();
	});

	async function initializeWallet() {
		try {
			// Initialize provider store
			await providerStore.initialize(algodClient, indexerClient, wcConfig);

			// Determine which wallets to enable
			const walletsToEnable = allowWatchAccounts
				? [...enabledWallets, 'watch' as WalletId]
				: enabledWallets;

			// Initialize wallet registry
			await registry.initialize(
				{
					algodClient,
					genesisHash: providerStore.genesisHash,
					genesisId: providerStore.genesisId,
					chainId: providerStore.chainId
				},
				walletsToEnable,
				wcConfig
			);

			const updateConnected = (walletId: WalletId) => {
				const adapter = registry.getAdapter(walletId);
				if (!adapter?.isWatchOnly) walletStore.updateConnected(walletId, adapter?.accounts);
			};
			let restoring = true;

			// Set up WalletConnect modal and session handlers (scoped)
			if (!destroyed) {
				const offModal = onWalletConnectModal((event) => {
					if (event.type === 'show') {
						uiStore.showWalletConnectModal(event.uri, event.walletName);
					} else {
						uiStore.hideWalletConnectModal();
					}
				}, scopeId);
				const offSession = onSessionStateChange((event) => {
					// Until the restore ends, a wallet may just not be restored yet.
					if (!restoring) updateConnected(event.walletId as WalletId);
				}, scopeId);
				wcUnsubscribe = () => {
					offModal();
					offSession();
				};
			}

			// Try to reconnect existing sessions
			const saved = walletStore.accounts;
			const restored = await registry.reconnectAll(saved);
			for (const [walletId, accounts] of restored) {
				const connectedAccounts = accounts.map((a) => ({
					address: a.address,
					walletId,
					authenticated: !!walletStore.getToken(a.address),
					name: a.name,
					isWatch: walletId === 'watch',
					networkId: providerStore.genesisId
				}));
				// Add only what this tab does not list yet. Adding also saves, and opening a page must not
				// bring back an account that another tab removed, or the user during the restore.
				walletStore.addAccounts(
					connectedAccounts.filter(
						(a) =>
							![...saved, ...walletStore.accounts].some(
								(known) => known.walletId === a.walletId && known.address === a.address
							)
					)
				);
			}

			restoring = false;
			registry.getEnabledWalletIds().forEach(updateConnected);

			walletStore.setInitialized(true);
		} catch (error) {
			console.error('Failed to initialize Web3Wallet:', error);
			initError = error instanceof Error ? error.message : 'Failed to initialize';
		}
	}

	onDestroy(() => {
		if (typeof document !== 'undefined') {
			document.removeEventListener('click', handleClickOutside);
		}
		destroyed = true;
		wcUnsubscribe?.();
		unregisterScope(scopeId);
	});

	function handleClickOutside(event: MouseEvent) {
		// Only close if THIS component's list is open AND click is outside
		if (showList && containerRef && !containerRef.contains(event.target as Node)) {
			closeList();
		}
	}

	function toggleWalletList() {
		showList = !showList;
		if (showList) {
			currentView = 'selector';
		}
	}

	function openAddAccount() {
		reconnectWalletId = null;
		currentView = 'add-account';
	}

	function openReconnect(walletId: WalletId) {
		reconnectWalletId = walletId;
		currentView = 'add-account';
	}

	function openSelector() {
		showList = true;
		currentView = 'selector';
	}

	function closeList() {
		showList = false;
		currentView = 'selector';
		// Only close global state if this instance was opened via uiStore
		if (openedViaGlobal) {
			openedViaGlobal = false;
			uiStore.closeWalletList();
		}
	}

	function formatAddress(address: string): string {
		return `${address.slice(0, 6)}...${address.slice(-4)}`;
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			// The modal picker is hidden behind the WalletConnect dialog: close the dialog in view.
			if (showList && displayMode === 'modal' && uiStore.wcModal.show) {
				uiStore.closeWalletConnectModal();
				return;
			}
			closeList();
		}
	}
</script>

<svelte:window onkeydown={handleKeydown} />

<!-- Auth Modal -->
<AuthModal />

<!-- WalletConnect QR Modal -->
<WalletConnectModal />

<div bind:this={containerRef} class="avm-wallet {className}">
	<!-- Trigger Button -->
	{#if trigger}
		{@render trigger({
			selectedAccount: walletStore.selectedAccount,
			toggle: toggleWalletList,
			isOpen: showList
		})}
	{:else}
		<button
			type="button"
			class="avm-wallet__trigger"
			onclick={toggleWalletList}
			aria-expanded={showList}
			aria-haspopup="listbox"
		>
			{#if initError}
				<span class="avm-wallet__error">Error</span>
			{:else if triggerAccount}
				<span class="avm-wallet__account">
					{triggerAccount.name || formatAddress(triggerAccount.address)}
				</span>
			{:else}
				<span class="avm-wallet__placeholder">
					{connectLabel && walletStore.accounts.length === 0
						? connectLabel
						: accountMode === 'navigation'
							? 'Your accounts'
							: 'Select Account'}
				</span>
			{/if}

			<svg
				class="avm-wallet__chevron"
				class:avm-wallet__chevron--open={showList}
				viewBox="0 0 20 20"
				fill="currentColor"
				aria-hidden="true"
			>
				<path
					fill-rule="evenodd"
					d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
					clip-rule="evenodd"
				/>
			</svg>
		</button>
	{/if}

	<!-- Dropdown/Modal Content -->
	{#if showList}
		{#if displayMode === 'dropdown'}
			<div
				bind:this={dropdownRef}
				class="avm-wallet__dropdown"
				class:avm-wallet__dropdown--end={alignment === 'end'}
				role="dialog"
				aria-label={accountMode === 'navigation' ? 'Your accounts' : 'Account selector'}
			>
				{#if currentView === 'selector'}
					<AccountSelector
						{accountMode}
						{currentAccount}
						{showSignInStatus}
						{showSignInButton}
						{autoSignIn}
						{onAccountPicked}
						onAddAccount={openAddAccount}
						onReconnect={openReconnect}
						onClose={closeList}
					/>
				{:else if currentView === 'add-account'}
					<AddAccountView
						{accountMode}
						{currentAccount}
						bind:reconnectWalletId
						{autoSignIn}
						{onAccountPicked}
						onBack={() => (currentView = 'selector')}
						onPickNeeded={openSelector}
						onClose={closeList}
					/>
				{/if}
			</div>
		{:else}
			<!-- Modal mode. Hidden, not unmounted, behind the WalletConnect dialog: the view inside
			     finishes the pending connection and shows its error. -->
			<!-- svelte-ignore a11y_interactive_supports_focus -->
			<div
				class="avm-wallet__backdrop"
				style:display={uiStore.wcModal.show ? 'none' : undefined}
				role="dialog"
				aria-modal="true"
				aria-label={accountMode === 'navigation' ? 'Your accounts' : 'Account selector'}
				onclick={() => closeList()}
				onkeydown={(e) => e.key === 'Escape' && closeList()}
			>
				<!-- svelte-ignore a11y_no_noninteractive_element_interactions a11y_click_events_have_key_events -->
				<div class="avm-wallet__modal" onclick={(e) => e.stopPropagation()} role="document">
					{#if currentView === 'selector'}
						<header class="avm-wallet__modal-header">
							<h2 class="avm-wallet__modal-title">
								{accountMode === 'navigation' ? 'Your accounts' : 'Select Account'}
							</h2>
							<button
								type="button"
								class="avm-wallet__modal-close"
								onclick={() => closeList()}
								aria-label="Close"
							>
								<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
									<path d="M6 18L18 6M6 6l12 12" />
								</svg>
							</button>
						</header>
						<div class="avm-wallet__modal-body">
							<AccountSelector
								{accountMode}
								{currentAccount}
								{showSignInStatus}
								{showSignInButton}
								{autoSignIn}
								{onAccountPicked}
								onAddAccount={openAddAccount}
								onReconnect={openReconnect}
								onClose={closeList}
							/>
						</div>
					{:else if currentView === 'add-account'}
						<div class="avm-wallet__modal-body avm-wallet__modal-body--no-header">
							<AddAccountView
								{accountMode}
								{currentAccount}
								bind:reconnectWalletId
								{autoSignIn}
								{onAccountPicked}
								onBack={() => (currentView = 'selector')}
								onPickNeeded={openSelector}
								onClose={closeList}
							/>
						</div>
					{/if}
				</div>
			</div>
		{/if}
	{/if}
</div>

<style>
	.avm-wallet {
		position: relative;
		font-family: var(--avm-font-family);
		font-size: var(--avm-font-size-sm);
	}

	/* Trigger Button */
	.avm-wallet__trigger {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--avm-spacing-sm);
		min-width: 180px;
		padding: 10px 14px;
		background-color: rgb(var(--avm-bg-primary));
		color: rgb(var(--avm-text-primary));
		font-size: var(--avm-font-size-sm);
		font-weight: var(--avm-font-weight-medium);
		border: 1px solid rgb(var(--avm-border-color));
		border-radius: var(--avm-radius-md);
		cursor: pointer;
		transition: all var(--avm-transition-fast);
	}

	.avm-wallet__trigger:hover {
		border-color: rgb(var(--avm-text-tertiary));
	}

	.avm-wallet__trigger:focus-visible {
		outline: 2px solid rgb(var(--avm-color-primary));
		outline-offset: 2px;
	}

	.avm-wallet__account {
		font-family: var(--avm-font-mono);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.avm-wallet__placeholder {
		color: rgb(var(--avm-text-secondary));
	}

	.avm-wallet__error {
		color: rgb(var(--avm-color-error));
	}

	.avm-wallet__chevron {
		width: 16px;
		height: 16px;
		flex-shrink: 0;
		color: rgb(var(--avm-text-tertiary));
		transition: transform var(--avm-transition-fast);
	}

	.avm-wallet__chevron--open {
		transform: rotate(180deg);
	}

	/* Dropdown */
	.avm-wallet__dropdown {
		position: absolute;
		top: calc(100% + 4px);
		left: 0;
		min-width: min(280px, calc(100vw - 1rem));
		max-width: min(360px, calc(100vw - 1rem));
		background-color: rgb(var(--avm-bg-primary));
		border: 1px solid rgb(var(--avm-border-color));
		border-radius: var(--avm-radius-lg);
		box-shadow: var(--avm-shadow-lg);
		z-index: var(--avm-z-dropdown);
		overflow: hidden;
	}

	.avm-wallet__dropdown--end {
		left: auto;
		right: 0;
	}

	/* Modal Backdrop */
	.avm-wallet__backdrop {
		position: fixed;
		inset: 0;
		background-color: rgb(var(--avm-bg-overlay) / var(--avm-bg-overlay-opacity));
		backdrop-filter: blur(4px);
		display: flex;
		align-items: center;
		justify-content: center;
		z-index: var(--avm-z-modal-backdrop);
	}

	/* Modal */
	.avm-wallet__modal {
		width: 340px;
		max-width: calc(100vw - 32px);
		background-color: rgb(var(--avm-bg-primary));
		border-radius: var(--avm-radius-xl);
		box-shadow: var(--avm-shadow-xl);
		z-index: var(--avm-z-modal);
		overflow: hidden;
	}

	.avm-wallet__modal-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: var(--avm-spacing-md);
		border-bottom: 1px solid rgb(var(--avm-border-color));
	}

	.avm-wallet__modal-title {
		margin: 0;
		font-size: var(--avm-font-size-base);
		font-weight: var(--avm-font-weight-semibold);
		color: rgb(var(--avm-text-primary));
	}

	.avm-wallet__modal-close {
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

	.avm-wallet__modal-close:hover {
		background-color: rgb(var(--avm-bg-hover));
		color: rgb(var(--avm-text-primary));
	}

	.avm-wallet__modal-close svg {
		width: 16px;
		height: 16px;
	}

	.avm-wallet__modal-body {
		max-height: 60vh;
		overflow-y: auto;
	}

	.avm-wallet__modal-body--no-header {
		max-height: calc(60vh + 60px);
	}
</style>
