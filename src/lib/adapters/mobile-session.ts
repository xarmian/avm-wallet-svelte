import client from '@walletconnect/client';
import type { Transaction } from 'algosdk';

// A bundler hands over the class itself; Node, and the package's types, wrap it in a module.
type WalletConnect = InstanceType<typeof client.default>;
const WalletConnect = client.default ?? (client as unknown as typeof client.default);

type MobileWalletId = 'pera' | 'defly';
type Session = WalletConnect['session'];

/** The part of the Pera and Defly SDKs used here. */
interface MobileSdk {
	connector: WalletConnect | null;
	readonly platform: 'mobile' | 'web' | null;
	connect(): Promise<string[]>;
	reconnectSession(): Promise<string[]>;
	disconnect(): Promise<void>;
	signTransaction(groups: { txn: Transaction }[][]): Promise<Uint8Array[]>;
}

/** The key under which both SDKs save their session. */
const SHARED_KEY = 'walletconnect';

/** What each SDK saves when a phone connects. */
const MARKERS = {
	pera: { key: 'PeraWallet.Wallet', type: 'pera-wallet' },
	defly: { key: 'DeflyWallet.Wallet', type: 'defly-wallet' }
} as const;

const pointerKey = (id: MobileWalletId) => `avm-wallet:wc1:${id}`;

// Each session has its own key, so a connector left over from an ended session can only
// update or clear that session, never the one made after it.
const sessionKey = (id: MobileWalletId, clientId: string) => `${pointerKey(id)}:${clientId}`;

function readJson<T>(key: string): Partial<T> | null {
	try {
		return JSON.parse(localStorage.getItem(key) ?? 'null');
	} catch {
		return null;
	}
}

function readSession(key: string): Session | null {
	const session = readJson<Session>(key);
	return session?.connected ? (session as Session) : null;
}

function savedSession(id: MobileWalletId): Session | null {
	const clientId = localStorage.getItem(pointerKey(id));
	return clientId ? readSession(sessionKey(id, clientId)) : null;
}

function saveSession(id: MobileWalletId, session: Session): void {
	localStorage.setItem(sessionKey(id, session.clientId), JSON.stringify(session));
	localStorage.setItem(pointerKey(id), session.clientId);
}

function forgetSession(id: MobileWalletId): void {
	const clientId = localStorage.getItem(pointerKey(id));
	localStorage.removeItem(pointerKey(id));
	if (clientId) localStorage.removeItem(sessionKey(id, clientId));
}

function openConnector(id: MobileWalletId, session: Session): WalletConnect {
	return new WalletConnect({
		bridge: session.bridge,
		storageId: sessionKey(id, session.clientId)
	});
}

function markedWallets(): MobileWalletId[] {
	return (['pera', 'defly'] as const).filter(
		(id) => readJson<{ type: string }>(MARKERS[id].key)?.type === MARKERS[id].type
	);
}

/**
 * Moves a session saved under the shared key to the wallet it belongs to. With markers of
 * both wallets the owner is unknown, so the session stays where it is.
 */
function moveSharedSession(): void {
	const session = readSession(SHARED_KEY);
	if (!session) return;

	const owners = markedWallets();
	if (owners.length !== 1 || savedSession(owners[0])) return;

	saveSession(owners[0], session);
	localStorage.removeItem(SHARED_KEY);
}

/**
 * Keeps the WalletConnect session of one mobile wallet apart from the other's. Both SDKs
 * save their session under the same key, where they restore and erase each other's.
 */
export class MobileSession {
	private sdk: MobileSdk;
	private openRequests = 0;

	constructor(
		private readonly createSdk: () => MobileSdk,
		private readonly id: MobileWalletId,
		private readonly walletName: string
	) {
		this.sdk = createSdk();
	}

	async restore(): Promise<string[]> {
		moveSharedSession();
		if (this.sdk.platform !== 'web') return this.openSaved();

		try {
			return await this.sdk.reconnectSession();
		} finally {
			// The SDK also opens whatever session it finds under the shared key.
			if (this.openRequests === 0) this.dropConnector();
		}
	}

	async connect(): Promise<string[]> {
		const restored = await this.restore();
		if (restored.length > 0) return restored;

		// The SDK looks up its connector late, after a config download. With an SDK of its own, a
		// new pairing can not receive a request meant for the session before it.
		this.end(this.sdk.connector);
		const sdk = (this.sdk = this.createSdk());

		localStorage.removeItem(SHARED_KEY);
		try {
			const accounts = await sdk.connect();
			const connector = sdk.connector;
			if (connector?.connected && sdk.platform === 'mobile') {
				const session = connector.session;
				saveSession(this.id, session);
				connector.transportClose();
				sdk.connector = openConnector(this.id, session);
			} else {
				forgetSession(this.id);
				sdk.connector = null;
				this.end(connector);
			}
			return accounts;
		} catch (error) {
			const connector = sdk.connector;
			sdk.connector = null;
			this.end(connector);
			throw error;
		} finally {
			localStorage.removeItem(SHARED_KEY);
		}
	}

	async sign(transactions: Transaction[][]): Promise<Uint8Array[]> {
		const groups = transactions.map((group) => group.map((txn) => ({ txn })));

		if (this.sdk.platform === 'web') {
			await this.restore();
			return this.sdk.signTransaction(groups);
		}

		moveSharedSession();
		if (!savedSession(this.id)) throw this.connectionEnded();
		this.openSaved();
		const connector = this.sdk.connector!;

		this.openRequests++;
		try {
			// The connector never settles a request whose session ends.
			const ended = new Promise<never>((_, reject) =>
				connector.on('disconnect', () => reject(this.connectionEnded()))
			);
			return await Promise.race([this.sdk.signTransaction(groups), ended]);
		} catch (error) {
			const current = connector.connected && this.sdk.connector === connector;
			throw current ? error : this.connectionEnded();
		} finally {
			this.openRequests--;
		}
	}

	async disconnect(): Promise<void> {
		moveSharedSession();
		const session = savedSession(this.id);
		const connector = this.sdk.connector ?? (session && openConnector(this.id, session));
		this.sdk.connector = null;
		forgetSession(this.id);

		// Without a connector the SDK only clears storage, before its first await. A session
		// under the shared key is not this wallet's to erase, unless both wallets are marked:
		// with one marker gone, it would look like the other wallet's.
		const shared = markedWallets().length > 1 ? null : localStorage.getItem(SHARED_KEY);
		const cleared = this.sdk.disconnect();
		if (shared !== null) localStorage.setItem(SHARED_KEY, shared);

		this.end(connector);
		await cleared;
	}

	/** Opens the saved session on a fresh socket, as an idle one may have gone dead. */
	private openSaved(): string[] {
		const session = savedSession(this.id);
		const connector = this.sdk.connector;
		// The answer to an open request arrives on the connector that sent it.
		if (connector && this.openRequests > 0) return session ? connector.accounts : [];

		if (session) {
			this.dropConnector();
			this.sdk.connector = openConnector(this.id, session);
			return this.sdk.connector.accounts;
		}
		// One that is not connected may be a pairing that waits for the phone.
		if (connector?.connected) this.dropConnector();
		return [];
	}

	private dropConnector(): void {
		this.sdk.connector?.transportClose();
		this.sdk.connector = null;
	}

	/** Ends a session, or gives up a pairing that the phone may still approve. */
	private end(connector: WalletConnect | null): void {
		if (!connector) return;
		// Not awaited: the phone or the bridge may be out of reach.
		const kill = () => void connector.killSession().catch(() => {});
		if (connector.connected) return kill();

		// Drops the SDK's listener, which would mark the wallet as connected. A socket that is
		// still connecting can not be closed, so a late approval has to be ended when it comes.
		connector.off('connect');
		connector.on('connect', kill);
		connector.transportClose();
	}

	private connectionEnded(): Error {
		return new Error(`${this.walletName} is no longer connected. Connect it again.`);
	}
}
