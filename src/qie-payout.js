import { Interface, id, keccak256 } from 'ethers';
import { failure } from './chain-utils.js';

export const qiePayout = new Interface([
    'function pay(bytes32 payoutId, address recipient) payable',
    'event Payout(bytes32 indexed payoutId, address indexed payer, address indexed recipient, uint256 amount)'
]);

// cast keccak "$(forge inspect QiePayout deployedBytecode)"
const runtimeHash = '0x5fa72a233be28991974b98bc7239a36a195b8615cbcdd85f37d90ef3504cdfb9';

export const isNativeQie = asset => !asset.contract && ['qie', 'qietestnet'].includes(asset.network);
export const payoutData = (executionId, destination) => qiePayout.encodeFunctionData('pay', [id(executionId), destination]);

export async function validateQiePayout(provider, address, destination) {
    if (address === destination) throw failure(400, 'Use the recipient wallet address instead of the QIE payout contract');
    if (keccak256(await provider.getCode(address)) !== runtimeHash)
        throw failure(503, 'The QIE payout contract does not match the Fatropay deployment');
}

export function hasQiePayoutReceipt(logs, withdrawal, contract) {
    const payoutId = id(withdrawal.quote_id);
    return logs?.some(log => {
        if (log.address.toLowerCase() !== contract.toLowerCase()) return false;
        try {
            const event = qiePayout.parseLog(log);
            return event?.name === 'Payout' && event.args.payoutId === payoutId &&
                event.args.payer === withdrawal.source && event.args.recipient === withdrawal.destination &&
                event.args.amount === BigInt(withdrawal.amount_units);
        } catch {
            return false;
        }
    });
}
