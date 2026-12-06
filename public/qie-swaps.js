const chain = '0x7c6';

async function useQieMainnet(provider) {
    if (BigInt(await provider.request({method:'eth_chainId'})) === BigInt(chain)) return;
    try {
        await provider.request({method:'wallet_switchEthereumChain',params:[{chainId:chain}]});
    } catch (error) {
        if (error.code !== 4902) throw error;
        await provider.request({method:'wallet_addEthereumChain',params:[{
            chainId:chain, chainName:'QIE Mainnet', nativeCurrency:{name:'QIE',symbol:'QIE',decimals:18},
            rpcUrls:['https://rpc1mainnet.qie.digital'], blockExplorerUrls:['https://mainnet.qie.digital']
        }]});
        await provider.request({method:'wallet_switchEthereumChain',params:[{chainId:chain}]});
    }
    if (BigInt(await provider.request({method:'eth_chainId'})) !== BigInt(chain))
        throw Error('Switch your wallet to QIE Mainnet to continue.');
}

async function needsApproval(provider, reviewed) {
    if (!reviewed.approval) return false;
    const result = await provider.request({method:'eth_call',params:[reviewed.approval.allowance,'latest']});
    return BigInt(result) < BigInt(reviewed.amount_units);
}

async function waitForReceipt(provider, hash, chain) {
    for (let count = 0; count < 12; count++) {
        if (BigInt(await provider.request({method:'eth_chainId'})) !== BigInt(chain)) return null;
        const receipt = await provider.request({method:'eth_getTransactionReceipt',params:[hash]});
        if (receipt) return BigInt(receipt.status) === 1n ? 'confirmed' : 'failed';
        await new Promise(resolve => setTimeout(resolve, 2000));
    }
    return null;
}

export async function quoteQieSwap(from,to,amount) {
    const wallet = fatropayQieProvider();
    if (!wallet) throw Error('Open Fatropay in the QIE Wallet browser or use the QIE Wallet extension.');
    const [address] = await wallet.request({method:'eth_requestAccounts'});
    if (!address) throw Error('Connect a QIE wallet to continue.');
    await useQieMainnet(wallet);
    const quote = await api('/qie-swaps/quote',{method:'POST',body:JSON.stringify({from,to,amount,wallet:address})});
    return {...quote,wallet};
}

export async function submitWalletSwap(quote,onBroadcast) {
    const {wallet} = quote;
    const expectedChain = quote.chain_id || chain;
    if (BigInt(await wallet.request({method:'eth_chainId'})) !== BigInt(expectedChain))
        throw Error('Switch your wallet back to the source network and get a new quote.');
    const [address] = await wallet.request({method:'eth_accounts'});
    if (address?.toLowerCase() !== (quote.wallet_address || quote.tx.from).toLowerCase()) throw Error('Your connected wallet changed. Get a new quote.');
    const approval = await needsApproval(wallet,quote);
    if (Date.now() >= quote.expires_at) throw Error('That quote expired. Get a fresh quote.');
    if (!approval && quote.signing) {
        const signature = await wallet.request({method:'eth_signTypedData_v4',params:[address,JSON.stringify(quote.signing)]});
        const order = await api('/wallet-swaps/submit-cow',{method:'POST',body:JSON.stringify({submission:quote.submission,signature})});
        return {order};
    }
    const hash = await wallet.request({method:'eth_sendTransaction',params:[approval ? quote.approval.tx : quote.tx]});
    if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(hash))
        throw Error('The wallet did not return a valid transaction hash. Check your wallet activity.');
    onBroadcast(hash,approval);
    const result = await waitForReceipt(wallet,hash,expectedChain).catch(() => null);
    return {approval,result};
}


export async function qieSwapBalances(tokens, connect = false) {
    const wallet = fatropayQieProvider();
    if (!wallet) throw Error('Open Fatropay in QIE Wallet to load your QIEDEX balances.');
    const [address] = await wallet.request({method:connect ? 'eth_requestAccounts' : 'eth_accounts'});
    if (!/^0x[0-9a-f]{40}$/i.test(address || '')) throw Error('Connect your QIE wallet to load its balance.');
    if (connect) await useQieMainnet(wallet);
    if (BigInt(await wallet.request({method:'eth_chainId'})) !== BigInt(chain)) throw Error('Switch to QIE Mainnet to load wallet balances.');
    return readBalances(wallet,address,tokens);
}

function evmWallet() {
    const wallet = window.ethereum || fatropayWalletProviders.values().next().value;
    if (!wallet?.request) throw Error('Open Fatropay in an EVM wallet browser or install a compatible wallet extension.');
    return wallet;
}

async function connectEvm(token,connect) {
    const wallet = evmWallet();
    const [address] = await wallet.request({method:connect ? 'eth_requestAccounts' : 'eth_accounts'});
    if (!/^0x[0-9a-f]{40}$/i.test(address || '')) throw Error('Connect your wallet to continue.');
    const chainId = '0x' + token.chain_id.toString(16);
    if (connect && BigInt(await wallet.request({method:'eth_chainId'})) !== BigInt(chainId))
        await wallet.request({method:'wallet_switchEthereumChain',params:[{chainId}]});
    if (BigInt(await wallet.request({method:'eth_chainId'})) !== BigInt(chainId))
        throw Error('Switch your connected wallet to the source network.');
    return {wallet,address};
}

export async function quoteWalletSwap(from,to,amount,token) {
    const {wallet,address} = await connectEvm(token,true);
    const [balance] = await readBalances(wallet,address,[token]);
    if (/^\d+(?:\.\d+)?$/.test(amount) && amount.length <= 100) {
        const units = value => {
            const [whole,fraction = ''] = value.split('.');
            return BigInt(whole + fraction.padEnd(token.decimals,'0').slice(0,token.decimals));
        };
        if (units(amount) > units(balance))
            throw Error('Your connected wallet has ' + balance + ' available on the selected network. Enter a smaller amount or connect a funded wallet.');
    }
    const quote = await api('/wallet-swaps/quote',{method:'POST',body:JSON.stringify({from,to,amount,wallet:address})});
    return {...quote,wallet};
}

export async function walletSwapBalance(token,connect) {
    const {wallet,address} = await connectEvm(token,connect);
    const [balance] = await readBalances(wallet,address,[token]);
    return balance;
}

function readBalances(wallet,address,tokens) {
    return Promise.all(tokens.map(async token => {
        const result = token.address
            ? await wallet.request({method:'eth_call',params:[{to:token.address,data:'0x70a08231' + address.slice(2).padStart(64,'0')},'latest']})
            : await wallet.request({method:'eth_getBalance',params:[address,'latest']});
        const raw = BigInt(result).toString().padStart(token.decimals + 1,'0');
        if (!token.decimals) return raw;
        const fraction = raw.slice(-token.decimals).replace(/0+$/,'');
        return raw.slice(0,-token.decimals) + (fraction ? '.' + fraction : '');
    }));
}
