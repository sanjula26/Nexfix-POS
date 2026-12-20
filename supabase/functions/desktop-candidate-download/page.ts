export function renderCandidateDownloadPage(): string {
  return String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Nexfix private test build</title>
  <style>
    :root{color-scheme:dark;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#101827;color:#eef2f7}
    *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px}
    main{width:min(100%,560px);background:#182438;border:1px solid #33445d;border-radius:18px;padding:28px;box-shadow:0 24px 80px #0005}
    h1{font-size:23px;margin:0 0 8px}p{color:#b9c5d5;line-height:1.5;font-size:14px}
    label{display:block;margin:16px 0 6px;font-size:13px;font-weight:650;color:#dce5f0}
    input{width:100%;padding:12px;border-radius:9px;border:1px solid #50627a;background:#0d1726;color:#fff;font:14px ui-monospace,monospace}
    button{margin-top:14px;padding:12px 16px;border:0;border-radius:9px;background:#3b82f6;color:#fff;font-weight:700;cursor:pointer}
    button:disabled{opacity:.5;cursor:wait}.secondary{background:#33445d;margin-left:8px}
    #status{min-height:42px;margin-top:16px;padding:10px;border-radius:8px;background:#0d1726;color:#c9d6e6;overflow-wrap:anywhere}
    .note{font-size:12px;color:#91a2b8}.hidden{display:none}
  </style>
</head>
<body>
<main>
  <h1>Nexfix private test build</h1>
  <p>Shop Admin email OTP එකෙන් sign in වී, registered Windows PC එකට අදාල candidate EXE එක ලබාගන්න. Password එකක් මෙහි ඉල්ලන්නේ නැහැ.</p>
  <p class="note">Access token එක මේ page එකේ memory එකේ පමණක් පවතී. Page එක close/reload කළාම ඉවත් වේ. OTP login එකෙන් අලුත් account එකක් create කරන්නේ නැහැ.</p>
  <label for="email">Shop Admin email</label>
  <input id="email" type="email" autocomplete="email" placeholder="admin@example.com">
  <button id="send">Send OTP</button>
  <section id="otpSection" class="hidden">
    <label for="otp">Email OTP code</label>
    <input id="otp" inputmode="numeric" autocomplete="one-time-code" maxlength="12" placeholder="Enter the code from email">
    <button id="verify">Verify OTP</button>
  </section>
  <section id="downloadSection" class="hidden">
    <label for="device">Registered Windows Device ID</label>
    <input id="device" autocomplete="off" spellcheck="false" placeholder="Copy from POS Settings">
    <label for="sha">Candidate Git commit SHA (40 characters)</label>
    <input id="sha" autocomplete="off" spellcheck="false" maxlength="40" placeholder="40-character commit SHA">
    <button id="download">Verify and download EXE</button>
    <button id="signout" class="secondary">Clear session</button>
  </section>
  <div id="status" role="status" aria-live="polite">Enter the Admin email to request a one-time code.</div>
</main>
<script>
(function(){
  "use strict";
  var SUPABASE_URL = "https://ocmzgamnehwbkuwkjdrr.supabase.co";
  var PUBLISHABLE_KEY = "sb_publishable_9DYtQ1kfcKClSb47Ghh-cQ_FRDz2tK-";
  var accessToken = "";
  var statusNode = document.getElementById("status");
  var sendButton = document.getElementById("send");
  var verifyButton = document.getElementById("verify");
  var downloadButton = document.getElementById("download");
  function status(message){statusNode.textContent=message;}
  function value(id){return document.getElementById(id).value.trim();}
  function busy(button,active){button.disabled=active;}
  async function readJson(response){
    var data={};try{data=await response.json();}catch(_){}
    if(!response.ok) throw new Error(data.msg||data.message||data.error_description||data.error||("Request failed ("+response.status+")"));
    return data;
  }
  sendButton.addEventListener("click",async function(){
    var email=value("email");
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){status("Valid Admin email එකක් ඇතුළත් කරන්න.");return;}
    busy(sendButton,true);status("OTP යවමින්…");
    try{
      await readJson(await fetch(SUPABASE_URL+"/auth/v1/otp",{method:"POST",headers:{"apikey":PUBLISHABLE_KEY,"Content-Type":"application/json"},body:JSON.stringify({email:email,create_user:false})}));
      document.getElementById("otpSection").classList.remove("hidden");
      status("Email එකට ආ OTP code එක ඇතුළත් කරන්න. Password එකක් අවශ්‍ය නැහැ.");
    }catch(error){status("OTP යැවීමට නොහැකි වුණා: "+error.message);}
    finally{busy(sendButton,false);}
  });
  verifyButton.addEventListener("click",async function(){
    var email=value("email"),otp=value("otp");
    if(!email||!otp){status("Email සහ OTP code දෙකම අවශ්‍යයි.");return;}
    busy(verifyButton,true);status("OTP පරීක්ෂා කරමින්…");
    try{
      var session=await readJson(await fetch(SUPABASE_URL+"/auth/v1/verify",{method:"POST",headers:{"apikey":PUBLISHABLE_KEY,"Content-Type":"application/json"},body:JSON.stringify({email:email,token:otp,type:"email"})}));
      if(typeof session.access_token!=="string"||!session.access_token) throw new Error("Cloud session එක ලැබුණේ නැහැ.");
      accessToken=session.access_token;
      document.getElementById("downloadSection").classList.remove("hidden");
      document.getElementById("otpSection").classList.add("hidden");
      status("OTP සාර්ථකයි. දැන් POS Settings හි පෙන්වන registered Device ID සහ commit SHA ඇතුළත් කරන්න.");
    }catch(error){status("OTP verify අසාර්ථකයි: "+error.message);}
    finally{busy(verifyButton,false);}
  });
  downloadButton.addEventListener("click",async function(){
    var device=value("device"),sha=value("sha").toLowerCase();
    if(!accessToken){status("Session එක නැවත ලබාගන්න OTP login කරන්න.");return;}
    if(!device||device.length>200){status("Registered Windows Device ID එක අවශ්‍යයි.");return;}
    if(!/^[a-f0-9]{40}$/.test(sha)){status("Full 40-character commit SHA එක ඇතුළත් කරන්න.");return;}
    busy(downloadButton,true);status("Registered device, active shop Admin role සහ private R2 candidate පරීක්ෂා කරමින්…");
    try{
      var response=await fetch(SUPABASE_URL+"/functions/v1/desktop-candidate-download?sha="+encodeURIComponent(sha),{method:"GET",headers:{"apikey":PUBLISHABLE_KEY,"Authorization":"Bearer "+accessToken,"x-nexfix-device":device}});
      var result=await readJson(response);
      if(result.ok!==true||result.sourceSha!==sha||typeof result.url!=="string") throw new Error("Candidate response validation failed.");
      var target=new URL(result.url);
      if(target.protocol!=="https:"||!target.hostname.endsWith(".r2.cloudflarestorage.com")) throw new Error("Download URL is not an approved private Cloudflare R2 URL.");
      status("Authorization and R2 metadata verified. Downloading "+result.name+" ("+(Number(result.size)/1048576).toFixed(1)+" MB). Installer එක ස්වයංක්‍රීයව run කරන්නේ නැහැ.");
      window.location.assign(target.href);
    }catch(error){status("Download අසාර්ථකයි: "+error.message);}
    finally{busy(downloadButton,false);}
  });
  document.getElementById("signout").addEventListener("click",function(){
    accessToken="";
    document.getElementById("downloadSection").classList.add("hidden");
    document.getElementById("otpSection").classList.add("hidden");
    document.getElementById("otp").value="";
    status("In-memory session cleared. Page reload කළොත් සියලු session data ඉවත් වේ.");
  });
  window.addEventListener("pagehide",function(){accessToken="";});
})();
</script>
</body>
</html>`;
}
