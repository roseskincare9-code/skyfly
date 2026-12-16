// DIAGNOSTIC BRANCH ONLY. Read-only: does the PUBLIC live Larose UK page still contain, exactly once each, the
// texts the planned one-time update edits? (No sign-in, nothing changed.)
const FINDS = ["<p class=\"stepdesc\">Pay by card, Apple Pay or Google Pay on our secure Stripe checkout. Then chat with us on WhatsApp to confirm.</p>", "Fill in your details, then you'll go straight to our <strong>secure checkout</strong> to pay.", "  \"Package 1 – The Starter Glow (1kg Soap + Free Glow Oil) – £75\":\"https://buy.stripe.com/bJe14mfCKcSl7xHbsc2cg02\",\n", "    items:[{product:pk?pk.code:'',quantity:1,unitPrice:pk?pk.price:null}],website:''};\n", "  if(r.res&&r.res.ok&&r.data&&r.data.ok&&r.data.reference){ref=r.data.reference;}\n", "    try{await fetch(SHEET,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({data:d})});}catch(e){}\n  }\n", "let skyBusy=false,skyKeyFor=null,skyKeyVal=null;\n"];
const r = await fetch('https://getskyfly.com/p/larose-uk/');
const html = await r.text();
console.log(`HTTP ${r.status}, ${html.length} bytes`);
let ok = true;
FINDS.forEach((f, i) => { const n = html.split(f).length - 1; if (n !== 1) ok = false; console.log(`edit ${i + 1}: found ${n} time(s) — ${JSON.stringify(f.slice(0, 70))}`); });
console.log(ok ? 'ALL EDITS MATCH THE LIVE PAGE' : 'SOME EDITS DO NOT MATCH');
