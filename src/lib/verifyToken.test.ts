import * as ed from '@noble/ed25519';
import algosdk from 'algosdk';
import { Buffer } from 'buffer';
import { describe, expect, it } from 'vitest';
import { verifySignature, verifyToken } from './wallets.js';

const smallOrderPoints = [
	'0100000000000000000000000000000000000000000000000000000000000000',
	'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
	'0000000000000000000000000000000000000000000000000000000000000000',
	'0000000000000000000000000000000000000000000000000000000000000080',
	'26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
	'26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
	'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
	'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa'
];

function authTransaction(address: string) {
	return algosdk.makePaymentTxnWithSuggestedParamsFromObject({
		from: address,
		to: address,
		amount: 0,
		note: new TextEncoder().encode(`avm-wallet-auth ${Date.now() + 60_000}`),
		suggestedParams: {
			fee: 0,
			flatFee: true,
			firstRound: 10,
			lastRound: 10,
			genesisHash: Buffer.alloc(32).toString('base64'),
			genesisID: 'test'
		}
	});
}

function forgedTransaction(txn: algosdk.Transaction, r: string) {
	// Ed25519 signatures encode R followed by S. Leave S at zero.
	const sig = new Uint8Array(64);
	sig.set(Buffer.from(r, 'hex'));
	return algosdk.encodeObj({ sig, txn: txn.get_obj_for_encoding() });
}

describe('verifyToken', () => {
	it('accepts a token signed by the sender', async () => {
		const { addr, sk } = algosdk.generateAccount();
		const token = Buffer.from(authTransaction(addr).signTxn(sk)).toString('base64');
		await expect(verifyToken(addr, token)).resolves.toBe(true);
	});

	it('rejects a token signed by another key', async () => {
		const { addr } = algosdk.generateAccount();
		const other = algosdk.generateAccount();
		const token = Buffer.from(authTransaction(addr).signTxn(other.sk)).toString('base64');
		await expect(verifyToken(addr, token)).resolves.toBe(false);
	});

	it.each(smallOrderPoints)('rejects small-order public key %s', async (key) => {
		const address = algosdk.encodeAddress(Buffer.from(key, 'hex'));
		const txn = authTransaction(address);
		for (const r of smallOrderPoints) {
			const token = Buffer.from(forgedTransaction(txn, r)).toString('base64');
			expect.soft(await verifyToken(address, token), `R = ${r}`).toBe(false);
		}
	});
});

describe('verifySignature', () => {
	it('accepts a transaction signed by the sender', async () => {
		const { addr, sk } = algosdk.generateAccount();
		await expect(verifySignature(authTransaction(addr).signTxn(sk))).resolves.toBe(true);
	});

	it.each(smallOrderPoints)('rejects small-order public key %s', async (key) => {
		const txn = authTransaction(algosdk.encodeAddress(Buffer.from(key, 'hex')));
		for (const r of smallOrderPoints) {
			expect.soft(await verifySignature(forgedTransaction(txn, r)), `R = ${r}`).toBe(false);
		}
	});
});

it('confirms noble accepts the all-zero key by default', () => {
	const address = algosdk.encodeAddress(new Uint8Array(32));
	const signed = forgedTransaction(authTransaction(address), smallOrderPoints[0]);
	const { sig, txn } = algosdk.decodeSignedTransaction(signed);
	expect(ed.verify(sig!, txn.bytesToSign(), txn.from.publicKey)).toBe(true);
});
