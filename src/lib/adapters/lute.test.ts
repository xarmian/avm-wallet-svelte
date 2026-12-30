import { describe, expect, it, vi } from 'vitest';
import algosdk from 'algosdk';
import vm from 'node:vm';
import { LuteWalletAdapter } from './lute.js';
import { WalletRegistry } from './registry.js';
import { createWalletStore } from '../state/wallet-store.svelte.js';
import type { WalletScope } from '../state/scope.svelte.js';
import { createSigning, SignerResultMismatchError } from '../signing.js';

const a = algosdk.generateAccount();
const b = algosdk.generateAccount();

function payment(amount = 1) {
	return algosdk.makePaymentTxnWithSuggestedParamsFromObject({
		sender: a.addr,
		receiver: b.addr,
		amount,
		suggestedParams: {
			fee: 1000,
			minFee: 1000,
			flatFee: true,
			firstValid: 1,
			lastValid: 100,
			genesisHash: new Uint8Array(32),
			genesisID: 'test-v1'
		}
	});
}

function adapterReturning(result: unknown) {
	const adapter = new LuteWalletAdapter();
	const signTxns = vi.fn(async () => result);
	(adapter as unknown as { wallet: unknown }).wallet = { signTxns };
	return { adapter, signTxns };
}

it('disconnect clears the connection without calling the SDK', async () => {
	const adapter = new LuteWalletAdapter();
	Object.assign(adapter, {
		config: { genesisId: 'test-v1' },
		wallet: { connect: async () => ['A'] }
	});
	await adapter.connect();
	expect(adapter.isConnected()).toBe(true);

	await adapter.disconnect();
	expect(adapter.isConnected()).toBe(false);
	expect(adapter.accounts).toEqual([]);
});

describe('LuteWalletAdapter.signTransactions', () => {
	it('returns the raw signed bytes lute-connect resolves with', async () => {
		const txn = payment();
		const signed = txn.signTxn(a.sk);
		const { adapter } = adapterReturning([signed]);
		const out = await adapter.signTransactions([[txn]]);
		expect(out).toHaveLength(1);
		expect(algosdk.decodeSignedTransaction(out[0]).txn.txID()).toBe(txn.txID());
	});

	it('still accepts results wrapped as { blob }', async () => {
		const txn = payment();
		const signed = txn.signTxn(a.sk);
		const { adapter } = adapterReturning([{ blob: signed }]);
		const out = await adapter.signTransactions([[txn]]);
		expect(algosdk.decodeSignedTransaction(out[0]).txn.txID()).toBe(txn.txID());
	});

	it('returns an empty entry for an unsigned (null) result so the signer refuses it', async () => {
		const txn = payment();
		const { adapter } = adapterReturning([null]);
		const out = await adapter.signTransactions([[txn]]);
		expect(out).toHaveLength(1);
		expect(out[0].length).toBe(0);
	});

	it('accepts signed bytes created in another realm', async () => {
		const txn = payment();
		const foreign = vm.runInNewContext('new Uint8Array(bytes)', { bytes: txn.signTxn(a.sk) });
		expect(foreign instanceof Uint8Array).toBe(false);
		const { adapter } = adapterReturning([foreign]);
		const out = await adapter.signTransactions([[txn]]);
		expect(algosdk.decodeSignedTransaction(out[0]).txn.txID()).toBe(txn.txID());
	});

	it('returns empty bytes for an entry that is neither bytes nor { blob }', async () => {
		const { adapter } = adapterReturning([{ blob: 'abc' }]);
		const out = await adapter.signTransactions([[payment()]]);
		expect(out[0].length).toBe(0);
	});

	it('keeps one entry per requested transaction across groups', async () => {
		const t1 = payment(1);
		const t2 = payment(2);
		const { adapter } = adapterReturning([t1.signTxn(a.sk), t2.signTxn(a.sk)]);
		const out = await adapter.signTransactions([[t1], [t2]]);
		expect(out.map((blob) => algosdk.decodeSignedTransaction(blob).txn.txID())).toEqual([
			t1.txID(),
			t2.txID()
		]);
	});
});

describe('LuteWalletAdapter.signAndSendTransactions', () => {
	it('sends nothing when one transaction of a group is not signed', async () => {
		const t1 = payment(1);
		const t2 = payment(2);
		const { adapter } = adapterReturning([t1.signTxn(a.sk), null]);
		const sendRawTransaction = vi.fn(() => ({ do: async () => Promise.reject(new Error('sent')) }));
		(adapter as unknown as { config: unknown }).config = { algodClient: { sendRawTransaction } };

		await expect(adapter.signAndSendTransactions([[t1, t2]])).rejects.toThrow('did not sign');
		expect(sendRawTransaction).not.toHaveBeenCalled();
	});
});

describe('LuteWalletAdapter.authenticate', () => {
	it('rejects when lute-connect returns a null signature', async ({ onTestFinished }) => {
		const { adapter } = adapterReturning([null]);
		const params = { genesisHash: new Uint8Array(32), genesisID: 'test-v1', minFee: 1000 };
		(adapter as unknown as { config: unknown }).config = {
			algodClient: { getTransactionParams: () => ({ do: async () => params }) }
		};
		// Keep the authentication note in the same realm as the transaction.
		const encoder = new TextEncoder();
		const encode = encoder.encode.bind(encoder);
		const spy = vi
			.spyOn(TextEncoder.prototype, 'encode')
			.mockImplementation((text) => Uint8Array.from(encode(text)));
		onTestFinished(() => spy.mockRestore());

		await expect(adapter.authenticate(a.addr.toString())).rejects.toThrow(
			'Failed to sign authentication transaction'
		);
	});
});

describe('Lute adapter through the signer', () => {
	const signer = { address: a.addr.toString(), walletId: 'lute' as const };

	it('a saved Lute account signs after a reload', async () => {
		const scopeId = 'lute-reload-test';
		createWalletStore(scopeId).addAccounts([{ ...signer, authenticated: false, isWatch: false }]);
		const walletStore = createWalletStore(scopeId);
		const registry = new WalletRegistry(scopeId);
		await registry.initialize({ genesisId: 'test-v1' } as never, ['lute']);
		const txn = payment();
		const wallet = { connect: vi.fn(), signTxns: vi.fn(async () => [txn.signTxn(a.sk)]) };
		Object.assign(registry.getAdapter('lute')!, { wallet });

		const restored = await registry.reconnectAll(() => walletStore.accounts);
		expect(wallet.connect).not.toHaveBeenCalled();
		const { signTransactions } = createSigning({
			walletStore,
			registry,
			providerStore: { algodClient: null }
		} as unknown as WalletScope);
		expect(await signTransactions([[txn]], signer)).toHaveLength(1);
		expect(restored.get('lute')).toMatchObject([{ address: signer.address }]);
	});

	function signing(result: unknown) {
		const { adapter } = adapterReturning(result);
		vi.spyOn(adapter, 'isConnected').mockReturnValue(true);
		const walletStore = createWalletStore('lute-signing-test');
		walletStore.addAccounts([{ ...signer, authenticated: false, isWatch: false }]);
		const scope = {
			walletStore,
			registry: { getAdapter: () => adapter },
			providerStore: { algodClient: null }
		} as unknown as Pick<WalletScope, 'walletStore' | 'registry' | 'providerStore'>;
		return createSigning(scope);
	}

	it('accepts raw signed bytes for the requested transaction', async () => {
		const txn = payment();
		const out = await signing([txn.signTxn(a.sk)]).signTransactions([[txn]], signer);
		expect(out).toHaveLength(1);
	});

	it('still refuses a different transaction', async () => {
		const error = await signing([payment(2).signTxn(a.sk)])
			.signTransactions([[payment(1)]], signer)
			.catch((e) => e);
		expect(error).toBeInstanceOf(SignerResultMismatchError);
		expect(error).toMatchObject({ reason: 'mismatch', index: 0 });
	});

	it('refuses a null entry as empty', async () => {
		const error = await signing([null])
			.signTransactions([[payment()]], signer)
			.catch((e) => e);
		expect(error).toMatchObject({ reason: 'empty', index: 0 });
	});

	it('refuses a result shorter than the request', async () => {
		const t1 = payment(1);
		const t2 = payment(2);
		const error = await signing([t1.signTxn(a.sk)])
			.signTransactions([[t1, t2]], signer)
			.catch((e) => e);
		expect(error).toBeInstanceOf(SignerResultMismatchError);
		expect(error).toMatchObject({ reason: 'count' });
	});
});
