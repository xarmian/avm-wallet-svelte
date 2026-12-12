import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import algosdk from 'algosdk';
import { Buffer } from 'buffer';
import * as ed from '@noble/ed25519';
import { verifyToken } from './verify.js';

const owner = algosdk.generateAccount();
const other = algosdk.generateAccount();
const address = owner.addr.toString();
const now = Date.UTC(2026, 0, 1);
const day90 = 90 * 24 * 60 * 60 * 1000;
const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;

type TokenOptions = {
	sender?: string;
	receiver?: string;
	firstValid?: number;
	lastValid?: number;
	prefix?: string;
	expiry?: number;
	note?: string;
	key?: Uint8Array;
	sig?: Uint8Array;
};

function authTxn({
	sender = address,
	receiver = sender,
	firstValid = 10,
	lastValid = 10,
	prefix = 'avm-wallet-auth',
	expiry = now + day90,
	note
}: TokenOptions = {}) {
	return algosdk.makePaymentTxnWithSuggestedParamsFromObject({
		sender,
		receiver,
		amount: 0,
		suggestedParams: {
			fee: 0,
			flatFee: true,
			firstValid,
			lastValid,
			genesisHash: new Uint8Array(32),
			genesisID: 'test-v1',
			minFee: 1000
		},
		note: Uint8Array.from(new TextEncoder().encode(note ?? `${prefix} ${expiry}`))
	});
}

function token(options: TokenOptions = {}) {
	const txn = authTxn(options);
	if (!options.sig) {
		return Buffer.from(txn.signTxn(options.key ?? owner.sk)).toString('base64');
	}
	// Encode the signature field raw: the SignedTransaction schema omits a byte array that is
	// all zeros, which would drop the signature this test means to attach.
	const encoded = algosdk.msgpackRawEncode({
		txn: txn.getEncodingSchema().prepareMsgpack(txn.toEncodingData()),
		sig: options.sig
	});
	const decoded = algosdk.decodeSignedTransaction(encoded);
	if (!decoded.sig || Buffer.compare(Buffer.from(decoded.sig), Buffer.from(options.sig)) !== 0) {
		throw new Error('signature did not round-trip through the encoding');
	}
	return Buffer.from(encoded).toString('base64');
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(now);
	for (const method of consoleMethods) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
	try {
		for (const method of consoleMethods) expect(console[method]).not.toHaveBeenCalled();
	} finally {
		vi.restoreAllMocks();
		vi.useRealTimers();
	}
});

describe('verifyToken', () => {
	it('accepts a signed auth token for its own address', async () => {
		await expect(verifyToken(address, token())).resolves.toBe(true);
	});
	it('rejects the same token for another address', async () => {
		await expect(verifyToken(other.addr.toString(), token())).resolves.toBe(false);
	});
	it('rejects a signature made by another key', async () => {
		await expect(verifyToken(address, token({ key: other.sk }))).resolves.toBe(false);
	});
	it('rejects a receiver different from the sender', async () => {
		await expect(verifyToken(address, token({ receiver: other.addr.toString() }))).resolves.toBe(
			false
		);
	});
	it.each([{ firstValid: 9 }, { lastValid: 11 }])(
		'rejects wrong validity rounds: %j',
		async (rounds) => {
			await expect(verifyToken(address, token(rounds))).resolves.toBe(false);
		}
	);
	it('rejects a wrong note prefix', async () => {
		await expect(verifyToken(address, token({ prefix: 'other-auth' }))).resolves.toBe(false);
	});
	it.each([
		['past', now - 1],
		['too far ahead', now + day90 + 30 * 60 * 1000 + 1]
	])('throws when expiry is %s', async (_label, expiry) => {
		await expect(verifyToken(address, token({ expiry: Number(expiry) }))).rejects.toThrow(
			'Token expired, authenticate again'
		);
	});
	it.each([
		['non-numeric', 'avm-wallet-auth nope'],
		['Infinity', 'avm-wallet-auth Infinity'],
		['beyond the double range', 'avm-wallet-auth 1e999'],
		['empty', 'avm-wallet-auth '],
		['absent', 'avm-wallet-auth']
	])('throws when the expiry is %s', async (_label, note) => {
		await expect(verifyToken(address, token({ note }))).rejects.toThrow(
			'Token expired, authenticate again'
		);
	});
	it('accepts a valid numeric expiry shortly ahead', async () => {
		await expect(verifyToken(address, token({ expiry: now + 1000 }))).resolves.toBe(true);
	});
	it.each(['not base64!!!', Buffer.from('not a transaction').toString('base64')])(
		'rejects malformed token %s',
		async (garbage) => {
			await expect(verifyToken(address, garbage)).rejects.toThrow();
		}
	);
});

const smallOrderKeys = [
	'0100000000000000000000000000000000000000000000000000000000000000',
	'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
	'0000000000000000000000000000000000000000000000000000000000000000',
	'0000000000000000000000000000000000000000000000000000000000000080',
	'26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
	'26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
	'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
	'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa'
].map((hex) => Uint8Array.from(Buffer.from(hex, 'hex')));

// A 64-byte signature with R set to the given point and S set to zero.
const constantSig = (r: Uint8Array) => {
	const sig = new Uint8Array(64);
	sig.set(r, 0);
	return sig;
};

describe('verifyToken with small-order public keys', () => {
	it.each(smallOrderKeys.map((key) => [Buffer.from(key).toString('hex'), key] as const))(
		'rejects a constant signature for key %s',
		async (_hex, key) => {
			const sender = algosdk.encodeAddress(key);
			for (const r of smallOrderKeys) {
				await expect(verifyToken(sender, token({ sender, sig: constantSig(r) }))).resolves.toBe(
					false
				);
			}
		}
	);
	it('uses signatures that default verification would accept', () => {
		const key = new Uint8Array(32);
		const txn = authTxn({ sender: algosdk.encodeAddress(key) });
		const accepted = smallOrderKeys.filter((r) =>
			ed.verify(constantSig(r), txn.bytesToSign(), key)
		);
		expect(accepted.length).toBeGreaterThan(0);
	});
});
