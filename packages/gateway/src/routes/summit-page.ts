// Self-contained, mobile-first PCC beta signup page — served public at GET /summit.
// Submitted steps and role selections are saved through POST /api/waitlist.
// A stable client leadId groups submissions into one record.
// `source` defaults to "aiscience" (override via ?ref=).
export const SUMMIT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#0a0e0d">
<title>Get on the PCC beta — Physical Capability Cloud</title>
<style>
:root{--bg:#0a0e0d;--card:#12181a;--ink:#e8f0ee;--mut:#8aa39c;--grn:#10B981;--line:#1f2a28}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:24px 18px}
.card{width:100%;max-width:440px;background:var(--card);border:1px solid var(--line);border-radius:18px;padding:24px 22px 22px}
.steps{display:flex;gap:6px;margin-bottom:18px}
.dot{height:4px;flex:1;background:var(--line);border-radius:2px;transition:background .2s}
.dot.on{background:var(--grn)}
h1{font-size:25px;line-height:1.15;margin:0 0 8px}
.sub{color:var(--mut);margin:0 0 18px;font-size:15px}
input,textarea{width:100%;background:#0c1211;border:1px solid var(--line);color:var(--ink);border-radius:11px;padding:13px 14px;font-size:16px;margin-bottom:10px;outline:none;font-family:inherit}
input:focus,textarea:focus{border-color:var(--grn)}
.consent{display:flex;align-items:flex-start;gap:8px;margin-bottom:10px;font-size:14px}
.consent input{width:16px;height:16px;flex-shrink:0;margin:3px 0 0;padding:0;accent-color:var(--grn)}
button{font:inherit;cursor:pointer;border:none;border-radius:11px}
.go{width:100%;background:var(--grn);color:#04110c;font-weight:700;padding:14px;font-size:16px}
.go:disabled{opacity:.6}
.row{display:flex;gap:10px}
.row .go{flex:1}
.back{background:transparent;color:var(--mut);border:1px solid var(--line);padding:14px 16px;min-width:54px}
.cards{display:flex;flex-direction:column;gap:10px;margin-bottom:10px}
.side{display:flex;flex-direction:column;align-items:flex-start;text-align:left;background:#0c1211;border:1px solid var(--line);color:var(--ink);padding:14px 15px;border-radius:12px}
.side b{font-size:16px}
.side span{color:var(--mut);font-size:13px;margin-top:2px}
.side.sel{border-color:var(--grn);background:#0e1614}
.hp{position:absolute;left:-9999px;width:1px;height:1px;opacity:0}
.share{color:var(--mut);font-size:13px;margin-top:16px}
a{color:var(--grn);text-decoration:none}
</style>
</head>
<body>
<div class="wrap"><main class="card">
<div class="steps">
  <div class="dot" data-d="0"></div><div class="dot" data-d="1"></div><div class="dot" data-d="2"></div><div class="dot" data-d="3"></div>
</div>

<section data-screen="0">
  <h1>Get on the PCC beta.</h1>
  <p class="sub">Put your lab's or tool's capabilities on the network &mdash; or run the ones already there. Every call permissioned, every result traceable.</p>
  <form id="fEmail" autocomplete="on">
    <input id="email" type="email" inputmode="email" autocomplete="email" required placeholder="you@lab.org">
    <input id="hp" name="website" class="hp" tabindex="-1" autocomplete="off" aria-hidden="true">
    <div class="consent"><input id="notifyConsent" type="checkbox"><label for="notifyConsent">Email me when access opens</label></div>
    <div class="consent"><input id="contactConsent" type="checkbox"><label for="contactConsent">You may contact me about what I want to run</label></div>
    <button type="submit" class="go">Continue &rarr;</button>
  </form>
</section>

<section data-screen="1" hidden>
  <h1>Your name?</h1>
  <p class="sub">So we know who we're talking to.</p>
  <form id="fName">
    <input id="name" autocomplete="name" placeholder="Ada Lovelace">
    <div class="row">
      <button type="button" class="back" data-back="1">&larr;</button>
      <button type="submit" class="go">Continue &rarr;</button>
    </div>
  </form>
</section>

<section data-screen="2" hidden>
  <h1>Company or individual?</h1>
  <p class="sub">Where you're coming from.</p>
  <form id="fCompany">
    <input id="company" autocomplete="organization" placeholder="Company name &mdash; or &ldquo;Individual&rdquo;">
    <div class="row">
      <button type="button" class="back" data-back="2">&larr;</button>
      <button type="submit" class="go">Continue &rarr;</button>
    </div>
  </form>
</section>

<section data-screen="3" hidden>
  <h1>What brings you to PCC?</h1>
  <p class="sub">Tell us what you'd host or run.</p>
  <div class="cards">
    <button type="button" class="side" data-side="operator"><b>I host capabilities</b><span>Instruments, a lab, a skill, an asset to put on the network</span></button>
    <button type="button" class="side" data-side="user"><b>I run workflows</b><span>I want to use capabilities on the network</span></button>
    <button type="button" class="side" data-side="both"><b>Both</b><span>A bit of each</span></button>
  </div>
  <form id="fRest">
    <textarea id="pitch" rows="2" placeholder="What can you run, or what do you want to run?"></textarea>
    <input id="invite" placeholder="Invite code? Skip the queue.">
    <div class="row">
      <button type="button" class="back" data-back="3">&larr;</button>
      <button type="submit" class="go">Finish &rarr;</button>
    </div>
  </form>
</section>

<section data-screen="done" hidden>
  <h1 id="doneTitle">You're in.</h1>
  <p class="sub" id="doneSub">We'll be in touch.</p>
  <button type="button" class="go" id="retrySave" hidden>Try again</button>
  <p class="share">Pull a builder in &mdash; <a href="/summit">capability.network</a></p>
</section>

</main></div>
<script>
(function(){
  var source=(new URLSearchParams(location.search).get("ref"))||"aiscience";
  var leadId="lead-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,8);
  var data={leadId:leadId,source:source};
  var role="";
  function $(id){return document.getElementById(id);}
  var SCREENS=["0","1","2","3","done"];
  function show(s){
    SCREENS.forEach(function(x){var el=document.querySelector('[data-screen="'+x+'"]');if(el)el.hidden=(x!==s);});
    var idx=(s==="done")?3:parseInt(s,10);
    Array.prototype.forEach.call(document.querySelectorAll(".dot"),function(d){var di=parseInt(d.getAttribute("data-d"),10);d.classList.toggle("on",!isNaN(idx)&&di<=idx);});
  }
  // Progressive save: each one sends the whole record, one at a time. A save made while another is under
  // way waits for its answer and then sends the newest state, so the server's last row is what the
  // screen shows. A save counts when the server answered 2xx; otherwise it tries again by itself, three
  // times, after the server's Retry-After or 2, 5 and 15 seconds. Leaving the page sends a waiting state.
  // The last screen says "You're in." only after the newest state is confirmed.
  var WAITS=[2,5,15];
  var seq=0,sent=0,state="idle",finished=false,busy=false;
  function paint(){
    if(!finished)return;
    $("doneTitle").textContent=(state==="saved")?"You're in.":((state==="failed")?"This isn't saved yet.":"Saving...");
    $("retrySave").hidden=(state!=="failed");
  }
  function post(body){return fetch("/api/waitlist",{method:"POST",headers:{"content-type":"application/json"},body:body,keepalive:true});}
  function attempt(tries){
    busy=true;
    var mine=seq;sent=mine;
    var body=JSON.stringify(data);
    function next(){busy=false;if(seq!==mine){attempt(0);return true;}return false;}
    function retry(after){
      if(seq!==mine){attempt(0);return;}
      if(tries>=WAITS.length){if(!next()){state="failed";paint();}return;}
      var wait=(after>0&&after<=3600)?after:WAITS[tries];
      setTimeout(function(){attempt(seq!==mine?0:tries+1);},wait*1000);
    }
    try{
      post(body).then(function(r){
        if(r&&r.ok){if(!next()){state="saved";paint();}return;}
        var h=(r&&r.headers&&r.headers.get)?parseInt(r.headers.get("Retry-After"),10):NaN;
        retry(isNaN(h)?0:h);
      },function(){retry(0);});
    }catch(e){retry(0);}
  }
  function save(){
    if(!data.email)return;
    seq++;state="saving";paint();
    if(!busy)attempt(0);
  }
  window.addEventListener("pagehide",function(){if(busy&&sent!==seq){sent=seq;try{post(JSON.stringify(data));}catch(e){}}});
  $("retrySave").addEventListener("click",save);

  $("fEmail").addEventListener("submit",function(e){e.preventDefault();var v=$("email").value.trim();if(!v)return;if($("hp").value)data.website=$("hp").value;data.email=v;data.notifyConsent=$("notifyConsent").checked;data.contactConsent=$("contactConsent").checked;save();show("1");});
  $("fName").addEventListener("submit",function(e){e.preventDefault();var v=$("name").value.trim().slice(0,200);if(v)data.name=v;save();show("2");});
  $("fCompany").addEventListener("submit",function(e){e.preventDefault();var v=$("company").value.trim().slice(0,200);if(v)data.company=v;save();show("3");});
  Array.prototype.forEach.call(document.querySelectorAll(".side"),function(btn){btn.addEventListener("click",function(){role=btn.getAttribute("data-side");data.role=role;Array.prototype.forEach.call(document.querySelectorAll(".side"),function(x){x.classList.remove("sel");});btn.classList.add("sel");save();});});
  $("fRest").addEventListener("submit",function(e){e.preventDefault();var p=$("pitch").value.trim().slice(0,1000);if(p)data.useCase=p;var inv=$("invite").value.trim().slice(0,200);if(inv)data.inviteCode=inv;data.completed=true;var b=e.target.querySelector(".go");b.disabled=true;b.textContent="...";save();done();});
  Array.prototype.forEach.call(document.querySelectorAll(".back"),function(btn){btn.addEventListener("click",function(){var cur=parseInt(btn.getAttribute("data-back"),10);if(!isNaN(cur)&&cur>0)show(String(cur-1));});});

  function done(){finished=true;paint();show("done");$("doneSub").textContent=(role==="operator")?"Next: publish a capability.":((role==="user")?"Next: browse capabilities to run.":"We'll be in touch.");}
  show("0");
})();
</script>
</body>
</html>`;
