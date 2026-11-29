import { build } from 'esbuild';

await build({
    entryPoints:['src/walletconnect-browser.js'],
    outfile:'public/vendor/walletconnect.js',
    bundle:true,
    format:'esm',
    platform:'browser',
    target:'safari16',
    minify:true,
    define:{'process.env.NODE_ENV':'"production"'}
});
