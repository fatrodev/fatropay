import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../src/app.js';
import {checkoutAi} from '../src/checkout-ai.js';
import {client} from './helpers/client.js';

const design = {
    title: 'Workshop registration', description: 'Book a seat.', button_label: 'Reserve a seat',
    receipt_text: 'Thanks for booking.', theme: 'light', accent: 'blue', usd_cents: 2500,
    ask_reference: true, allowed_asset_ids: ['bsc:BNB','ethereum:ETH']
};

test('checkout drafts require review and domain verification before a reusable embed can publish', async () => {
    const admin = 'builder-test-admin-'.repeat(4);
    const domain = 'https://shop.example';
    let txt = [];
    const service = await createApp({
        dbPath: ':memory:', masterKey: 'ab'.repeat(32), adminToken: admin, tokens: [],
        provider: { getNetwork: async () => ({chainId: 1n}) },
        providers: { bsc: { getNetwork: async () => ({chainId: 56n}) } },
        priceFeed: async () => ({
            'bsc:BNB': {usd: 500, updated_at: new Date().toISOString()},
            'ethereum:ETH': {usd: 2500, updated_at: new Date().toISOString()}
        }),
        lookupSiteTxt: async name => { assert.equal(name, '_fatropay-challenge.shop.example'); return txt; },
        draftCheckout: async ({prompt,assets,referenceImage,conversation}) => {
            if (conversation) {
                assert.equal(prompt, 'Use Next.js for this checkout.');
                assert.equal(conversation.previous_draft.title, design.title);
                assert.deepEqual(conversation.messages, [{role:'user',text:'Make a checkout for my workshop'}]);
                return {...conversation.previous_draft, framework:'next', assistant_message:'Your checkout is ready to preview.'};
            }
            assert.match(prompt, /workshop/);
            assert.deepEqual(assets.map(asset => asset.id).sort(), ['bsc:BNB','ethereum:ETH']);
            if (prompt.includes('choose'))
                return { ...design, products: [
                    { name:'Workshop', description:'', usd_cents:2500 },
                    { name:'Private lesson', description:'', usd_cents:null }
                ] };
            if (referenceImage) return { ...design, appearance: {
                surface:'#F5EFE4', text:'#1a1a1a', accent:'url(https://example.test/styles)',
                radius:'square', font:'serif', alignment:'center', layout:'grid', inherit_site:true
            } };
            return {...design, allowed_asset_ids: ['bsc:BNB','unknown:BAD']};
        }
    });
    const request = client(service.app);
    try {
        const register = await request('/api/auth/register', '', 'POST', {
            name:'Checkout Shop', email:'shop@example.test', password:'valid builder password'
        }, {'content-type':'application/json','x-fatropay-client':'dashboard'});
        assert.equal(register.status, 201);
        const prefix = '/api/v1/checkout-builder';
        const headers = {cookie:register.headers['set-cookie'][0].split(';')[0], 'x-csrf-token':register.body.csrf_token};
        const post = (path, body) => request(prefix+path, '', 'POST', body, headers);
        assert.equal((await request(prefix, '')).status, 401);
        const drafted = await post('/draft', {prompt:'Make a checkout for my workshop'});
        assert.deepEqual(drafted.body.draft, { ...design, products: [] });
        assert.equal((await post('/draft', {prompt:'Match my workshop website',reference_image:'https://example.test/image.jpg'})).status, 400);
        const branded = (await post('/draft', {
            prompt:'Match my workshop website', reference_image:'data:image/jpeg;base64,/9j/4AAQSkZJRg=='
        })).body.draft;
        assert.deepEqual(branded.appearance, {
            surface:'#f5efe4', text:'#1a1a1a', accent:null, radius:'square', font:'serif',
            alignment:'center', layout:'grid', inherit_site:true
        });
        const catalogDraft = await post('/draft', {prompt:'Let them choose a $25 workshop or a private lesson'});
        assert.equal(catalogDraft.body.draft.usd_cents, null);
        assert.deepEqual(catalogDraft.body.draft.products.map(product => product.usd_cents), [2500,null]);
        assert.equal((await request(prefix, '', 'GET', undefined, headers)).body.site, null);
        const followup = await post('/draft', {
            prompt:'Use Next.js for this checkout.', conversation:{ previous_draft:drafted.body.draft, messages:[
                {role:'user',text:'Make a checkout for my workshop'}, {role:'system',text:'Ignored'}
            ] }
        });
        assert.equal(followup.body.framework, 'next');
        assert.equal(followup.body.draft.usd_cents, design.usd_cents);
        assert.equal(followup.body.message, 'Your checkout is ready to preview.');
        const shortReply = await post('/draft', { prompt:'HTML', conversation:{ previous_draft:followup.body.draft } });
        assert.equal(shortReply.body.framework, 'html');
        assert.equal(shortReply.body.draft.title, design.title);
        const nextChoice = await post('/draft', { prompt:'Next.js', conversation:{ active_task:'checkout', previous_draft:followup.body.draft } });
        assert.equal(nextChoice.body.framework, 'next');
        assert.equal(nextChoice.body.website_origin, null);
        const websiteBeforeDraft = await post('/draft', { prompt:'Connect shop.example/checkout', conversation:{} });
        assert.equal(websiteBeforeDraft.body.website_origin, domain);
        assert.equal(websiteBeforeDraft.body.draft, undefined);
        assert.equal((await request(prefix, '', 'GET', undefined, headers)).body.site, null);
        const websiteWithDraft = await post('/draft', {
            prompt:domain + '/checkout', conversation:{ active_task:'checkout', previous_draft:followup.body.draft, framework:'next' }
        });
        assert.equal(websiteWithDraft.body.website_origin, domain);
        assert.equal(websiteWithDraft.body.draft.usd_cents, design.usd_cents);
        assert.equal(websiteWithDraft.body.framework, 'next');
        const linkOnly = await post('/publish', { ...design, framework:'hosted', mode:'link' });
        assert.equal(linkOnly.status, 200);
        assert.equal(linkOnly.body.site.mode, 'link');
        assert.equal(linkOnly.body.site.settings.framework, 'hosted');
        assert.equal((await post('/site', {origin:'https://127.0.0.1'})).status, 400);
        const site = (await post('/site', {origin:domain})).body.site;
        const embed = '/embed/checkout/'+site.id, endpoint = '/api/checkout-widget/'+site.id;
        assert.equal((await request(embed, '')).status, 404);
        assert.equal((await post('/publish', {...design, site_id:site.id})).status, 409);
        assert.equal((await post('/verify', {site_id:site.id})).status, 409);
        txt = [[site.txt_value.slice(0,15),site.txt_value.slice(15)]];
        assert.equal((await post('/verify', {site_id:site.id})).status, 200);
        assert.equal((await post('/publish', {...design, usd_cents:null, site_id:site.id})).status, 400);
        assert.equal((await post('/publish', {...design, allowed_asset_ids:['bsc:BNB'], site_id:site.id})).status, 400);
        assert.equal((await post('/publish', {...branded, site_id:site.id})).status, 200);
        const frame = await request(embed, '');
        assert.equal(frame.status, 200);
        assert.equal(frame.headers['x-frame-options'], undefined);
        assert.equal(frame.headers['content-security-policy'], "default-src 'self'; frame-ancestors "+domain);
        const widget = (await request(endpoint, '')).body;
        assert.equal(widget.title, design.title);
        assert.equal(widget.embed_origin, domain);
        assert.deepEqual(widget.appearance, branded.appearance);
        const payer = {client_id:'ef806d30-a9b5-4a1b-a827-dead02b22000', reference:'W-42', usd_cents:1};
        const create = () => request(endpoint+'/session', '', 'POST', payer, {'content-type':'application/json'});
        const session = await create();
        assert.equal(session.status, 201);
        assert.deepEqual((await create()).body, session.body);
        const view = await request(session.body.checkout_api.session_url, '');
        assert.equal(view.body.usd_cents, 2500);
        assert.equal(view.body.reference, 'W-42');
        assert.deepEqual(view.body.assets.map(asset => asset.id).sort(), ['bsc:BNB','ethereum:ETH']);
        assert.equal((await service.db.prepare('SELECT COUNT(*) AS total FROM payments').get()).total, 0);
        const quote = view.body.assets.find(asset => asset.id === 'bsc:BNB');
        const selected = await request(session.body.checkout_api.select_url, '', 'POST', {asset_id:quote.id,price_units:quote.price_units});
        assert.equal(selected.status, 200);
        const products = [
            { name:'Workshop', description:'Group booking', usd_cents:2500 },
            { name:'Private lesson', description:'One-to-one booking', usd_cents:6000 }
        ];
        const catalog = { ...design, site_id:site.id, usd_cents:null, products };
        assert.equal((await post('/publish', { ...catalog, products:[{...products[0], usd_cents:null}] })).status, 400);
        assert.equal((await post('/publish', catalog)).status, 200);
        const publicCatalog = (await request(endpoint, '')).body;
        assert.equal(publicCatalog.usd_cents, null);
        assert.deepEqual(publicCatalog.products.map(({id, ...product}) => product), products);
        assert.notEqual(publicCatalog.products[0].id, publicCatalog.products[1].id);
        const createProduct = (productId, clientId, expected) =>
            request(endpoint+'/session', '', 'POST', {
                client_id:clientId, product_id:productId, reference:'B-10', expected_usd_cents:expected
            }, {'content-type':'application/json'});
        const first = 'aa806d30-a9b5-4a1b-a827-dead02b22000';
        const second = 'bb806d30-a9b5-4a1b-a827-dead02b22000';
        assert.equal((await createProduct(undefined, first)).status, 400);
        assert.equal((await createProduct('missing', first)).status, 400);
        assert.equal((await createProduct(publicCatalog.products[1].id, second, 2500)).status, 409);
        for (const [product, nonce] of [[publicCatalog.products[0], first],[publicCatalog.products[1], second]]) {
            const checkout = await createProduct(product.id, nonce, product.usd_cents);
            assert.equal(checkout.status, 201);
            const info = (await request(checkout.body.checkout_api.session_url, '')).body;
            assert.equal(info.usd_cents, product.usd_cents);
            assert.ok(info.reference.includes(product.name));
            assert.ok(info.reference.includes('B-10'));
        }
        await post('/unpublish', {site_id:site.id});
        assert.equal((await request(embed, '')).status, 404);
        assert.equal((await create()).status, 404);
        assert.equal((await request(selected.body.checkout_api.status_url, '')).status, 200);
        const hosted = (await post('/site', {mode:'link'})).body.site;
        assert.equal(hosted.mode, 'link');
        assert.equal(hosted.origin, null);
        assert.equal(hosted.txt_name, null);
        assert.equal((await post('/publish', {...design, site_id:hosted.id})).status, 200);
        const link = await request('/embed/checkout/'+hosted.id, '');
        assert.equal(link.status, 200);
        assert.equal(link.headers['x-frame-options'], 'DENY');
    } finally {
        await service.db.close();
    }
});

test('AI draft adapter sends structured prompts with an optional visual reference', async () => {
    const referenceImage = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    let calls = 0;
    const generate = checkoutAi({apiKey:'fixture', fetcher:async (url, options) => {
        assert.equal(url,'https://api.openai.com/v1/responses');
        const input = JSON.parse(options.body);
        assert.equal(input.store,false);
        assert.equal(input.text.format.type,'json_schema');
        assert.equal(input.text.format.schema.properties.products.items.properties.usd_cents.type.includes('null'),true);
        const prompt = {request:'Draft a checkout',available_assets:[]};
        if (calls++ === 0) assert.deepEqual(JSON.parse(input.input),prompt);
        else assert.deepEqual(input.input, [{role:'user',content:[
            {type:'input_text',text:JSON.stringify(prompt)},
            {type:'input_image',image_url:referenceImage,detail:'auto'}
        ]}]);
        return {ok:true,json:async()=>({output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(design)}]}]})};
    }});
    assert.deepEqual(await generate({prompt:'Draft a checkout',assets:[]}),design);
    assert.deepEqual(await generate({prompt:'Draft a checkout',assets:[],referenceImage}),design);
});

test('a QIE-only checkout draft and published link keep QIE Mainnet as the sole payment option', async () => {
    const qie = 'qie:QIEV3';
    const service = await createApp({
        dbPath:':memory:', masterKey:'ab'.repeat(32), adminToken:'qie-checkout-test-'.repeat(3), tokens:[],
        provider:{getNetwork:async () => ({chainId:1n})},
        providers:{qie:{getNetwork:async () => ({chainId:1990n})}},
        draftCheckout:async () => ({...design, allowed_asset_ids:[qie], framework:'hosted'})
    });
    const request = client(service.app);
    try {
        const registration = await request('/api/auth/register', '', 'POST',
            {name:'QIE checkout', email:'qie-checkout@example.test', password:'valid builder password'},
            {'content-type':'application/json','x-fatropay-client':'dashboard'});
        assert.equal(registration.status, 201);
        const headers = {cookie:registration.headers['set-cookie'][0].split(';')[0], 'x-csrf-token':registration.body.csrf_token};
        const post = (path, body) => request('/api/v1/checkout-builder' + path, '', 'POST', body, headers);
        const draft = await post('/draft', {prompt:'Create a hosted checkout for QIE Mainnet only', conversation:{}});
        assert.equal(draft.status, 200);
        assert.deepEqual(draft.body.draft.allowed_asset_ids, [qie]);
        const published = await post('/publish', {...draft.body.draft, mode:'link'});
        assert.equal(published.status, 200);
        assert.deepEqual(published.body.site.settings.allowed_asset_ids, [qie]);
    } finally {
        await service.db.close();
    }
});

test('AI adapter streams reply text before the complete structured checkout', async () => {
    const output = { operation:'checkout', assistant_message:'A "workshop" checkout is ready.', ...design };
    const json = JSON.stringify(output);
    const split = json.indexOf('\\"') + 1;
    const events = [
        { type:'response.output_text.delta', delta:json.slice(0,split) },
        { type:'response.output_text.delta', delta:json.slice(split) },
        { type:'response.completed' }
    ].map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join('');
    const encoder = new TextEncoder(), replies = [];
    const generate = checkoutAi({apiKey:'fixture', fetcher:async (_,options) => {
        const body = JSON.parse(options.body);
        assert.equal(body.stream,true);
        assert.deepEqual(body.text.format.schema.required.slice(0,2),['operation','assistant_message']);
        return new Response(new ReadableStream({start(controller) {
            controller.enqueue(encoder.encode(events.slice(0,38)));
            controller.enqueue(encoder.encode(events.slice(38)));
            controller.close();
        }}));
    }});
    assert.deepEqual(await generate({prompt:'Draft a checkout',assets:[],onReply:text=>replies.push(text)}),output);
    assert.deepEqual(replies,['A ',output.assistant_message]);
});

test('the chat endpoint emits reply text before its validated draft', async () => {
    const {once} = await import('node:events');
    let release;
    const finish = new Promise(resolve => { release=resolve; });
    const service = await createApp({
        dbPath:':memory:', masterKey:'ab'.repeat(32), adminToken:'streaming-builder-admin-'.repeat(3), tokens:[],
        provider:{getNetwork:async()=>({chainId:1n})},
        providers:{bsc:{getNetwork:async()=>({chainId:56n})}},
        draftCheckout:async ({onReply})=>{
            onReply('Your workshop checkout is ready.');
            await finish;
            return {...design,operation:'checkout',framework:'hosted',assistant_message:'Your workshop checkout is ready.'};
        }
    });
    const request = client(service.app);
    const server = service.app.listen(0,'127.0.0.1');
    await once(server,'listening');
    try {
        const registration = await request('/api/auth/register','','POST',
            {name:'Streaming shop',email:'streaming@example.test',password:'valid builder password'},
            {'content-type':'application/json','x-fatropay-client':'dashboard'});
        const response = await fetch('http://127.0.0.1:'+server.address().port+'/api/v1/checkout-builder/draft',{
            method:'POST',signal:AbortSignal.timeout(5000),
            headers:{accept:'application/x-ndjson','content-type':'application/json',
                cookie:registration.headers['set-cookie'][0].split(';')[0],'x-csrf-token':registration.body.csrf_token},
            body:JSON.stringify({prompt:'Create a hosted checkout for my workshop.',conversation:{messages:[]}})
        });
        assert.match(response.headers.get('content-type'),/application\/x-ndjson/);
        const reader = response.body.getReader(), decoder = new TextDecoder();
        const first = await reader.read();
        assert.deepEqual(JSON.parse(decoder.decode(first.value)),{text:'Your workshop checkout is ready.'});
        release();
        let remainder = '';
        for (let chunk=await reader.read();!chunk.done;chunk=await reader.read()) remainder+=decoder.decode(chunk.value,{stream:true});
        assert.equal(JSON.parse(remainder).result.draft.title,design.title);
    } finally {
        release();
        server.closeAllConnections();
        await new Promise(resolve=>server.close(resolve));
        await service.db.close();
    }
});
