import { PeraWalletConnect } from '@perawallet/connect';
import type { Transaction } from 'algosdk';
import { BaseWalletAdapter } from './base.js';
import { MobileSession } from './mobile-session.js';
import type { WalletAccount, SigningOptions } from './types.js';
import peraIcon from '../icons/perawallet-icon.png';

/**
 * Pera Wallet adapter.
 */
export class PeraWalletAdapter extends BaseWalletAdapter {
	readonly id = 'pera' as const;
	readonly name = 'Pera Wallet';
	readonly icon = peraIcon;
	readonly supportsAuth = true;

	private wallet: PeraWalletConnect | null = null;
	private session: MobileSession | null = null;

	protected async onInitialize(): Promise<void> {
		this.wallet = new PeraWalletConnect();
		this.session = new MobileSession(this.wallet, this.id, this.name);
	}

	async connect(): Promise<WalletAccount[]> {
		if (!this.session) {
			throw new Error('Pera adapter not initialized');
		}

		try {
			const addresses = await this.session.connect();
			const accounts = addresses.map((address: string) => ({ address }));
			this.setConnected(accounts);
			return accounts;
		} catch (error) {
			this.clearConnected();
			throw error;
		}
	}

	async reconnect(): Promise<WalletAccount[] | null> {
		if (!this.session) return null;

		try {
			const addresses = await this.session.restore();
			if (addresses.length === 0) return null;

			const accounts = addresses.map((address: string) => ({ address }));
			this.setConnected(accounts);
			return accounts;
		} catch {
			return null;
		}
	}

	async disconnect(): Promise<void> {
		try {
			await this.session?.disconnect();
		} finally {
			this.clearConnected();
		}
	}

	async signTransactions(
		transactions: Transaction[][],
		_options?: SigningOptions
	): Promise<Uint8Array[]> {
		if (!this.session) {
			throw new Error('Pera adapter not initialized');
		}

		return await this.session.sign(transactions);
	}
}

/**
 * Factory function for creating Pera adapter instances.
 */
export function createPeraAdapter(): PeraWalletAdapter {
	return new PeraWalletAdapter();
}
