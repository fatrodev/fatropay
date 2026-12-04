const $=s=>document.querySelector(s);let token='',keyTimer=null,generation=0;
function node(tag,text){const n=document.createElement(tag);n.textContent=text;return n;}
function clearKey(){clearTimeout(keyTimer);$('#admin-recovery-key').value='';}
function resetAdmin(){$('#support-dialog').close();clearAdminWallet();generation++;token='';clearKey();$('#admin-recovery').close();$('#admin-controls').hidden=true;$('#admin-lock').hidden=true;$('#admin-login').hidden=false;$('#admin-payments').replaceChildren();$('#admin-check').replaceChildren();$('#admin-check-dialog').close();}
function lock(){
    try { sessionStorage.removeItem('fatropay-admin-session'); } catch {}
    resetAdmin();
}
async function api(path,body){const version=generation;const response=await fetch('/api/admin'+path,{method:body?'POST':'GET',credentials:'same-origin',cache:'no-store',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})}),data=await response.json();if(version!==generation)throw Error('Admin controls locked. Unlock and retry.');if(response.status===401)lock();if(!response.ok)throw Error(data.error||'Admin request failed');return data;}
async function action(button,fn){button.disabled=true;$('#admin-message').textContent='Working…';try{await fn();$('#admin-message').textContent='';}catch(e){$('#admin-message').textContent=e.message;}finally{button.disabled=false;}}
async function list(){const data=await api('/payments?search='+encodeURIComponent($('#search').value.trim()));$('#admin-payments').replaceChildren();for(const p of data.data){const row=node('tr',''),identity=node('td',p.reference||p.id);identity.className='activity-identity';const address=node('small',p.address);address.className='activity-address';identity.append(node('small',p.id),address,node('small',p.merchant_id));const amount=node('td',p.amount+' '+p.currency);amount.className='activity-amount';amount.append(node('small',p.network_name),node('small',new Date(p.created_at).toLocaleString()+' — '+new Date(p.expires_at).toLocaleString()));const actionCell=node('td',''),controls=node('div',''),check=node('button','Check received funds'),recover=node('button','Recovery key');check.type=recover.type='button';actionCell.className='activity-actions';controls.className='activity-controls';check.className='activity-primary';actionCell.append(controls);
 check.onclick=()=>action(check,async()=>{const r=await api('/payments/'+encodeURIComponent(p.id)+'/check',{}),panel=$('#admin-check');panel.replaceChildren(node('h2',r.funding_status.toUpperCase()),node('p','Address: '+r.payment.address));for(const [label,value]of [['Requested',r.payment.amount],['Received',r.received_amount],['Confirmed received',r.confirmed_received_amount],['Difference',r.difference],['Current address balance',r.live_address_balance]])panel.append(node('p',label+': '+value+' '+r.payment.currency));panel.append(node('p','Payment window: '+new Date(r.payment_window.starts_at).toLocaleString()+' — '+new Date(r.payment_window.expires_at).toLocaleString()),node('p',r.observed_within_window?'Funds observed within the payment window.':'Receipt within the payment window is not verified.'),node('p',r.timing_note));$('#admin-check-dialog').showModal();});
 recover.onclick=()=>action(recover,async()=>{clearKey();if(!confirm('Reveal the private key for '+p.address+'? Automatic settlement continues.'))return;const r=await api('/payments/'+encodeURIComponent(p.id)+'/recovery-key',{});if(!token||document.hidden)return;$('#admin-recovery-address').textContent=r.address+' · '+r.format;$('#admin-recovery-key').value=r.private_key;$('#admin-recovery').showModal();keyTimer=setTimeout(clearKey,60000);});const sweep=node('button','Sweep and collect fee');sweep.type='button';sweep.onclick=()=>action(sweep,async()=>{const result=await api('/payments/'+encodeURIComponent(p.id)+'/reconcile',{});showReconciliation(result);await loadAdminWallet();});controls.append(check,recover,sweep);row.append(identity,amount,actionCell);$('#admin-payments').append(row);}if(!data.data.length){const row=node('tr',''),cell=node('td','No matching payments');cell.colSpan=3;row.append(cell);$('#admin-payments').append(row);}}
async function showAdmin(){
    await list();
    await loadAdminWallet();
    $('#admin-controls').hidden = false;
    $('#admin-lock').hidden = false;
    $('#admin-login').hidden = true;
}

$('#admin-login').onsubmit = event => {
    event.preventDefault();
    const field = $('#admin-token');
    token = field.value;
    field.value = '';
    generation++;
    return action(event.submitter, async () => {
        try {
            const session = await api('/session', {});
            token = session.token;
            try { sessionStorage.setItem('fatropay-admin-session', token); } catch {}
        } catch (error) {
            token = '';
            throw error;
        }
        await showAdmin();
    });
};

function restoreAdmin(){
    if (token) return;
    try { token = sessionStorage.getItem('fatropay-admin-session') || ''; } catch {}
    if (!token) return;
    generation++;
    return action($('#admin-unlock'), showAdmin);
}
document.addEventListener('DOMContentLoaded', restoreAdmin);
window.addEventListener('pageshow', event => { if (event.persisted) restoreAdmin(); });
$('#admin-search').onsubmit=e=>{e.preventDefault();return action(e.submitter,list);};$('#admin-lock').onclick=lock;$('#admin-recovery').addEventListener('close',clearKey);document.addEventListener('visibilitychange',()=>{if(document.hidden)clearKey();});window.addEventListener('pagehide',resetAdmin);$('#admin-recovery-copy').onclick=()=>{if($('#admin-recovery-key').value)navigator.clipboard.writeText($('#admin-recovery-key').value).catch(()=>{$('#admin-message').textContent='Clipboard unavailable. Select the key to copy it.';});};
