let player, iframeApi, pulse;
const host = "https://www.youtube-nocookie.com";
const parentOrigin = new URL(location.href).origin;
const params = new URLSearchParams(location.hash.slice(1));
const videoId = params.get("v");
const send = (type,data)=>parent.postMessage({wtPlayer:1,type,data},parentOrigin);
function sample() {
  if(!player?.getPlayerState) return;
  send("sample",{time:player.getCurrentTime(),duration:player.getDuration(),state:player.getPlayerState()});
}
function start() {
  if(player || !iframeApi || !/^[a-zA-Z0-9_-]{11}$/.test(videoId||"")) return;
  const iframe=document.createElement("iframe");
  iframe.title="YouTube";
  iframe.allow="autoplay; fullscreen; picture-in-picture; encrypted-media";
  iframe.allowFullscreen=true;
  iframe.referrerPolicy="strict-origin-when-cross-origin";
  iframe.src=host+"/embed/"+videoId+"?enablejsapi=1&playsinline=1&controls=1&rel=0&autoplay=0";
  document.body.append(iframe);
  player=new YT.Player(iframe,{
    host,
    events:{
      onReady:()=>{sample();send("ready");pulse=setInterval(sample,200);},
      onStateChange:e=>{sample();send("state",e.data);},
      onError:e=>send("error",e.data),
      onAutoplayBlocked:()=>send("blocked"),
    },
  });
}
window.onYouTubeIframeAPIReady=()=>{iframeApi=true;start();};
window.addEventListener("message",e=>{
  if(e.source!==parent || e.origin!==parentOrigin || e.data?.wtPlayer!==1 || !player) return;
  const {cmd,value}=e.data;
  if(cmd==="play") player.playVideo();
  else if(cmd==="pause") player.pauseVideo();
  else if(cmd==="seek" && Number.isFinite(value) && value>=0 && value<=86400) player.seekTo(value,true);
  else if(cmd==="volume" && Number.isFinite(value) && value>=0 && value<=100) player.setVolume(value);
  else if(cmd==="mute") player.mute();
  else if(cmd==="unmute") player.unMute();
});
window.addEventListener("pagehide",()=>clearInterval(pulse));
// This bridge is also reachable as a standalone page. Never give the
// third-party API access to the GitHub Pages origin or its saved sessions.
if (window.parent!==window && window.origin==="null") {
  const tag=document.createElement("script");
  tag.onerror=()=>send("error",0);
  tag.src="https://www.youtube.com/iframe_api";
  document.head.append(tag);
}
