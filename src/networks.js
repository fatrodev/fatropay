export const networks = {
  sepolia: {id:'sepolia', name:'Ethereum Sepolia', chain_id:11155111, native_symbol:'ETH', rpc_env:'SEPOLIA_RPC_URL', explorer:'https://sepolia.etherscan.io/address/', max_topup:'0.002', testnet:true},
  qietestnet: {id:'qietestnet', name:'QIE Testnet', chain_id:1983, native_symbol:'QIE', rpc_env:'QIE_TESTNET_RPC_URL', explorer:'https://testnet.qie.digital/address/', testnet:true},
  ethereum: {id:'ethereum', name:'Ethereum', chain_id:1, native_symbol:'ETH', rpc_env:'RPC_URL', explorer:'https://etherscan.io/address/', max_topup:'0.002'},
  bsc: {id:'bsc', name:'BNB Smart Chain', chain_id:56, native_symbol:'BNB', rpc_env:'BSC_RPC_URL', explorer:'https://bscscan.com/address/', max_topup:'0.002'},
  polygon: {id:'polygon', name:'Polygon PoS', chain_id:137, native_symbol:'POL', rpc_env:'POLYGON_RPC_URL', explorer:'https://polygonscan.com/address/', max_topup:'2'},
  avalanche: {id:'avalanche', name:'Avalanche C-Chain', chain_id:43114, native_symbol:'AVAX', rpc_env:'AVALANCHE_RPC_URL', explorer:'https://snowtrace.io/address/', max_topup:'0.02'},
  qie: {id:'qie', name:'QIE', chain_id:1990, native_symbol:'QIEV3', rpc_env:'QIE_RPC_URL', explorer:'https://mainnet.qie.digital/address/'},
  bitcoincash: {id:'bitcoincash',name:'Bitcoin Cash',family:'utxo',chain_id:null,native_symbol:'BCH',native_decimals:8,rpc_env:'BCH_RPC_URL',explorer:'https://blockchair.com/bitcoin-cash/address/'},
  solana: {id:'solana',name:'Solana',family:'solana',chain_id:null,native_symbol:'SOL',native_decimals:9,rpc_env:'SOLANA_RPC_URL',explorer:'https://solscan.io/account/'},
  tron: {id:'tron',name:'Tron',family:'tron',chain_id:null,native_symbol:'TRX',native_decimals:6,rpc_env:'TRON_RPC_URL',explorer:'https://tronscan.org/#/address/'},
  bitcoin: {family:'utxo',native_decimals:8,id:'bitcoin', name:'Bitcoin', chain_id:null, native_symbol:'BTC', explorer:'https://mempool.space/address/'},
};
for (const network of Object.values(networks)) { network.family ||= 'evm'; network.native_decimals ??= 18; }
export const mainnetNetworks = Object.values(networks).filter(n => !n.testnet);
export const evmNetworks = mainnetNetworks.filter(n=>n.family === 'evm');
export function assetNetwork(asset) { return networks[asset.network || 'ethereum']; }
