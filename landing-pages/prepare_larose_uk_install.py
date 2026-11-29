#!/usr/bin/env python3
"""Builds landing-pages/install/larose-uk/ from the owner's live UK page (Larose-Skincare- / index.html).

The page is installed by Skyfly at start-up (src/services/packagedPages.js) into the EXISTING business
"Larose Natural Skincare Nigeria" (#2, larose-nigeria) as the page "Laros UK Campaign", priced in GBP.
Version 1 = the owner's page exactly (embedded images moved to separate files, nothing else changed).
Version 2 = two script changes only (listed in manifest "connect"):
  1. the countdown timer's sessionStorage lines get try/catch (storage is blocked in Skyfly's page sandbox);
  2. doSub(): the order is saved in Skyfly first (name, phone, email, address, package, GBP), then the
     customer goes to the SAME Stripe payment link as before, tagged with the Skyfly order reference
     (client_reference_id). If Skyfly cannot be reached, the order goes to the Google Sheet as before.
The page's own Meta Pixel (1357015185691765: PageView, Lead, InitiateCheckout in GBP) is unchanged.

Usage: python3 landing-pages/prepare_larose_uk_install.py <saved live index.html>
"""
import base64
import hashlib
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, 'install', 'larose-uk')
EXT = {'jpeg': 'jpg', 'jpg': 'jpg', 'png': 'png', 'webp': 'webp', 'gif': 'gif'}

PACKAGES = {  # option value on the page -> (Skyfly product code, product name, price in GBP)
    'Package 1 – The Starter Glow (1kg Soap + Free Glow Oil) – £75': ('uk-package-1', 'UK Package 1 – The Starter Glow (1kg Soap + Free Glow Oil)', 75),
    'Package 2 – The Power Glow (2kg Soap + Free Glow Oil) – £120': ('uk-package-2', 'UK Package 2 – The Power Glow (2kg Soap + Free Glow Oil)', 120),
}

OLD_TIMER = """let end=sessionStorage.getItem('lrEnd');
if(!end){end=Date.now()+24*60*60*1000;sessionStorage.setItem('lrEnd',end);}"""
NEW_TIMER = """let end=null;try{end=sessionStorage.getItem('lrEnd');}catch(e){}
if(!end){end=Date.now()+24*60*60*1000;try{sessionStorage.setItem('lrEnd',end);}catch(e){}}"""


def new_dosub():
    products = {k: {'code': c, 'price': p} for k, (c, _, p) in PACKAGES.items()}
    return """// --- Skyfly (Larose Natural Skincare · page "Laros UK Campaign" · GBP) ------------------------------
// The order is saved in Skyfly first, then the customer continues to the same Stripe payment link as before,
// tagged with the Skyfly order reference. Skyfly unreachable: the order goes to the Google Sheet as before.
const SKYFLY_PAGE="larose-uk";
const SKY_PACKAGES=""" + json.dumps(products, ensure_ascii=False) + """;
let skyBusy=false,skyKeyFor=null,skyKeyVal=null;
function skyKey(t){if(skyKeyFor!==t){skyKeyFor=t;skyKeyVal=(window.crypto&&crypto.randomUUID)?crypto.randomUUID():(Date.now().toString(36)+Math.random().toString(36).slice(2));}return skyKeyVal;}
function skyPhone(p){const d=String(p).replace(/[^\\d+]/g,'');if(d.charAt(0)==='+')return d;if(d.slice(0,2)==='00')return '+'+d.slice(2);if(d.slice(0,2)==='44')return '+'+d;if(d.charAt(0)==='0')return '+44'+d.slice(1);return d;}
async function skySave(order){
  let res=null,data=null;
  for(let attempt=0;attempt<2;attempt++){
    if(attempt)await new Promise(r=>setTimeout(r,1500));
    const ctrl=new AbortController();const timer=setTimeout(()=>ctrl.abort(),25000);
    try{res=await fetch(location.protocol+'//'+location.host+'/api/public/orders',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(order),signal:ctrl.signal});data=await res.json().catch(()=>null);}
    catch(e){res=null;data=null;}finally{clearTimeout(timer);}
    if(res&&res.status<500&&res.status!==429)break;
  }
  return {res:res,data:data};
}
async function doSub(){
  if(skyBusy)return;
  const fn=document.getElementById('fn').value.trim();
  const ph=document.getElementById('ph').value.trim();
  const addr=document.getElementById('addr').value.trim();
  const emv=document.getElementById('em').value.trim();
  const pr=document.getElementById('pr').value;
  if(!fn||!ph||!addr||!emv||!pr){alert('Please fill in all required fields.');return;}
  const pk=SKY_PACKAGES[pr];
  const btn=document.getElementById('sb');
  const label=btn.textContent;
  skyBusy=true;btn.disabled=true;btn.textContent='Saving your order...';
  const q=new URLSearchParams(location.search);
  const order={landingPage:SKYFLY_PAGE,customer:{name:fn,phone:skyPhone(ph),email:emv,address:addr},
    items:[{product:pk?pk.code:'',quantity:1,unitPrice:pk?pk.price:null}],website:''};
  order.idempotencyKey=skyKey(JSON.stringify(order));
  order.attribution={pageUrl:location.href,referrer:document.referrer,utm_source:q.get('utm_source'),utm_medium:q.get('utm_medium'),utm_campaign:q.get('utm_campaign'),utm_content:q.get('utm_content'),utm_term:q.get('utm_term')};
  try{fbq('track','Lead');}catch(e){}
  const r=await skySave(order);
  let ref=null;
  if(r.res&&r.res.ok&&r.data&&r.data.ok&&r.data.reference){ref=r.data.reference;}
  else if(r.data&&r.data.error==='VALIDATION'){
    skyBusy=false;btn.disabled=false;btn.textContent=label;
    const f=r.data.fields||{};alert([r.data.message].concat(Object.keys(f).map(k=>f[k])).join('\\n'));
    return;
  }else{
    // Skyfly could not save it: keep the order in the Google Sheet (as before), so it is never lost.
    const d={timestamp:new Date().toISOString(),fullName:fn,address:addr,phone:ph,email:emv,package:pr,source:'Larose UK Landing Page | NOT IN SKYFLY ('+((r.data&&r.data.error)||'unreachable')+') | ID '+order.idempotencyKey.slice(0,8)};
    try{await fetch(SHEET,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({data:d})});}catch(e){}
  }
  try{localStorage.setItem('lrOrder',JSON.stringify({fn:fn,pr:pr,addr:addr,ref:ref}));}catch(e){}
  let url=PAY[pr];
  const qs=[];
  if(emv)qs.push('prefilled_email='+encodeURIComponent(emv));
  qs.push('client_reference_id='+encodeURIComponent(ref||(fn+'_'+ph).replace(/[^A-Za-z0-9_-]/g,'').slice(0,190)));
  url+=(url.indexOf('?')>-1?'&':'?')+qs.join('&');
  try{fbq('track','InitiateCheckout',{value:pr.indexOf('£120')>-1?120:75,currency:'GBP'});}catch(e){}
  document.getElementById('waFinal').href=url;
  document.getElementById('waFinal').removeAttribute('target');
  document.getElementById('formContent').style.display='none';
  document.getElementById('sb2').style.display='block';
  window.scrollTo({top:document.getElementById('order').offsetTop-80,behavior:'smooth'});
  setTimeout(function(){window.location.href=url;},900);
}
"""


def main(src_path):
    html = open(src_path, encoding='utf-8').read()
    # The live page's essentials, checked before anything is built (stop if the page changed).
    for needle in ['fbq(\'init\',\'1357015185691765\')', 'https://buy.stripe.com/bJe14mfCKcSl7xHbsc2cg02',
                   'https://buy.stripe.com/28E6oG2PY6tXg4d3ZK2cg03', OLD_TIMER, 'async function doSub(){', *PACKAGES.keys()]:
        if needle not in html:
            sys.exit(f'live page changed: not found: {needle[:80]}')
    os.makedirs(os.path.join(OUT, 'images'), exist_ok=True)
    names = {}

    def repl(m):
        kind, data = m.group(1), m.group(2)
        raw = base64.b64decode(data)
        digest = hashlib.sha256(raw).hexdigest()[:12]
        name = names.get(digest) or f'images/img-{len(names) + 1:02d}-{digest}.{EXT.get(kind, kind)}'
        names[digest] = name
        with open(os.path.join(OUT, name), 'wb') as f:
            f.write(raw)
        return name

    page = re.sub(r'data:image/([a-z]+);base64,([A-Za-z0-9+/=]+)', repl, html)
    with open(os.path.join(OUT, 'index.html'), 'w', encoding='utf-8') as f:
        f.write(page)

    start = page.index('async function doSub(){')
    end = page.index('</script>', start)
    old_dosub = page[start:end]
    if page.count(old_dosub) != 1 or page.count(OLD_TIMER) != 1:
        sys.exit('connection text is not unique')
    manifest = {
        'about': 'The owner\'s UK landing page (repository Larose-Skincare-, index.html, live at roseskincare9-code.github.io/Larose-Skincare-), installed into the EXISTING business #2 "Larose Natural Skincare Nigeria" as the page "Laros UK Campaign", priced in GBP (orders recorded with currency GBP; the business\'s NGN currency and orders are unchanged). Version 1 is the page with its embedded images moved to separate files; version 2 changes only the two script parts in "connect": storage-safe timer, and the order saved in Skyfly before the same Stripe payment link.',
        'business': {'id': 2, 'slug': 'larose-nigeria', 'name': 'Larose Natural Skincare Nigeria'},
        'page': {'name': 'Laros UK Campaign', 'slug': 'larose-uk', 'orderDestination': 'checkout', 'currency': 'GBP',
                 'notes': 'UK campaign page (GBP). Payment by the owner\'s Stripe payment links; each order is saved in Skyfly first and the Stripe link carries the Skyfly order reference (client_reference_id). Mark an order Paid after checking it in Stripe.',
                 # Customers pay on Stripe after the order is saved: Purchase counts only once the order is marked Paid.
                 'purchaseOn': 'payment',
                 # Only the page's own pixel 1357015185691765: the business's other tracking IDs keep their
                 # other pages (the Nigerian pages) but get no events from the UK campaign.
                 'pixelsOnly': True},
        'products': [{'code': c, 'name': n, 'price': p, 'currency': 'GBP', 'sortOrder': 100 + i, 'description': 'UK campaign package (Laros UK Campaign page)'}
                     for i, (c, n, p) in enumerate(PACKAGES.values(), start=1)],
        # The page's own Meta Pixel, for this page only. Purchase is not sent from the browser: payment happens
        # on Stripe, so a purchase is only known once the order is marked Paid.
        'pixels': [{'platform': 'meta', 'name': 'Laros UK pixel', 'pixelId': '1357015185691765', 'events': ['PageView', 'InitiateCheckout', 'Lead']}],
        'connect': [
            {'find': OLD_TIMER, 'replace': NEW_TIMER},
            {'find': old_dosub, 'replace': new_dosub()},
        ],
    }
    with open(os.path.join(OUT, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write('\n')
    print(f'{OUT}: index.html ({len(page)} bytes), {len(names)} images, manifest with {len(manifest["connect"])} connection steps')


if __name__ == '__main__':
    main(sys.argv[1])
