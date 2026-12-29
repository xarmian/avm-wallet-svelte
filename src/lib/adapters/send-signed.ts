import algosdk from 'algosdk';
import type { SignAndSendResult } from './types.js';

function signedTxId(blob: Uint8Array): string | null {
	if (!blob?.length) return null;
	try {
		return algosdk.decodeSignedTransaction(blob).txn.txID();
	} catch {
		return null;
	}
}

/**
 * Sends each requested group in order and waits for its confirmation. Every transaction of
 * every group must have a signed result, matched by transaction ID, or nothing is sent.
 */
export async function sendSignedGroups(
	algodClient: algosdk.Algodv2,
	groups: algosdk.Transaction[][],
	signed: Uint8Array[]
): Promise<SignAndSendResult> {
	const signedById = new Map(signed.map((blob) => [signedTxId(blob), blob]));
	const signedGroups = groups.map((group) => {
		if (group.length === 0) throw new Error('A transaction group is empty');
		return group.map((txn) => {
			const blob = signedById.get(txn.txID());
			if (!blob) throw new Error('The wallet did not sign every transaction');
			return blob;
		});
	});

	const txIds: string[] = [];
	let confirmedRound = BigInt(0);

	for (const group of signedGroups) {
		const { txid } = await algodClient.sendRawTransaction(group).do();
		txIds.push(txid);

		const result = await algosdk.waitForConfirmation(algodClient, txid, 4);
		if (result.confirmedRound) {
			confirmedRound = result.confirmedRound;
		}
	}

	return { txIds, confirmedRound };
}
