"use strict";

const $ = (id) => document.getElementById(id);
const paths = {
  reset: "M3 10a9 9 0 1 1 2 8M3 4v6h6", branch: "M6 6v12m1-5c8 0 11-2 11-7M6 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4m12-1a2 2 0 1 0 0 4 2 2 0 0 0 0-4M6 18a2 2 0 1 0 0 4 2 2 0 0 0 0-4",
  layers: "m3 8 9-5 9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5", spark: "m12 3 2.3 6.7L21 12l-6.7 2.3L12 21l-2.3-6.7L3 12l6.7-2.3z",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0m-9-5v5l3 2", check: "m5 12 4 4L19 6",
  box: "m3 7 9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5m-9 5v10", flag: "M5 21V4m0 1c5-5 9 5 15 0v10c-6 5-10-5-15 0", arrow: "M4 12h15m-6-6 6 6-6 6",
};
function icon(name) {
  return '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="' + paths[name] + '"/></svg>';
}
document.querySelectorAll("[data-icon]").forEach(el => el.innerHTML = icon(el.dataset.icon));

const steps = [
  {name:"릴리스 준비", branch:"develop", pr:911, icon:"box", checks:["버전 형식 · 중복 태그","백엔드 버전 의도 집계","프론트엔드 빌드"]},
  {name:"메인 승격", branch:"main", pr:912, icon:"branch", checks:["릴리스 버전 검사","백엔드 테스트","HEIC 업로드 검증"]},
  {name:"배포 PR", branch:"deploy", pr:913, icon:"flag", checks:["배포 PR 검증","운영 헬스체크","릴리스 태그 발행"]},
];
const phases = [
  {step:0, state:"시작 전", title:"준비 PR 검증", copy:"시작하면 준비 PR의 버전과 빌드를 검사합니다.", cta:"릴리스 시연 시작", event:"릴리스 후보 v1.18.0을 불러왔습니다."},
  {step:0, state:"검증 중", title:"준비 PR 검증 중", copy:"버전 의도와 태그를 확인하고 프론트엔드를 빌드합니다.", wait:6600,event:"릴리스 준비 PR 생성 · 버전 검사를 시작했습니다."},
  {step:0, state:"머지 대기", title:"준비 PR 병합 대기",copy:"준비 PR을 develop에 머지하면 메인 승격 PR이 열립니다.",cta:"준비 PR 머지 시연",event:"준비 PR 검증 완료 · 담당자 머지를 기다립니다."},
  {step:1, state:"검증 중",title:"승격 후보 검증 중",copy:"버전과 백엔드 테스트에 이어 HEIC 파일 업로드를 검사합니다.",wait:6600,event:"준비 PR 머지 · 메인 승격 PR 생성 · CI 시작"},
  {step:1, state:"확인 필요",title:"HEIC 업로드 실패",copy:"시연 요청에 서버가 HTTP 415를 반환했습니다. 허용 형식을 확인한 뒤 재검증하세요.",cta:"수정 반영 후 재검증 시연",event:"승격 CI 실패 · HEIC 업로드 요청에 HTTP 415 반환"},
  {step:1, state:"재검증 중",title:"수정 후보 재검증 중",copy:"수정된 예시 후보를 대상으로 같은 테스트를 실행합니다.",wait:6600,event:"수정된 예시 커밋으로 승격 검증을 다시 시작했습니다."},
  {step:1, state:"머지 대기",title:"승격 PR 병합 대기",copy:"수정된 후보의 검사가 모두 통과했습니다. 승격 PR을 머지하면 운영 배포 PR이 열립니다.",cta:"승격 PR 머지 시연",event:"승격 재검증 통과 · 담당자 머지를 기다립니다."},
  {step:2, state:"머지 대기",title:"배포 PR 병합 대기",copy:"승격한 버전을 운영에 반영하는 단계입니다. 머지를 시연하면 배포와 헬스체크가 이어집니다.",cta:"배포 PR 머지 시연",event:"메인 승격 완료 · 운영 배포 PR 생성 및 예시 PR 검증 통과"},
  {step:2, state:"배포 중",title:"운영 배포 진행 중",copy:"배포한 버전에서 헬스체크가 통과하면 릴리스 태그를 발행합니다.",wait:6600,event:"배포 PR 머지 · 블루-그린 배포 및 헬스체크 시작"},
  {step:2, state:"배포 완료",title:"v1.18.0 배포 완료",copy:"예시 운영 헬스체크가 통과했고 release-v1.18.0 태그가 발행됐습니다.",event:"운영 헬스체크 통과 · release-v1.18.0 태그 발행"},
];
const log = "시연 로그 · HEIC 업로드\n파일: sample.heic (image/heic)\n예상: 업로드 성공 (2xx)\n실제: HTTP 415 Unsupported Media Type";
const briefing = "v1.18.0 주요 변경: WebP·HEIC·HEIF 업로드 지원 (#894, #883). 시연 검증: sample.heic 업로드에 2xx 응답이 오는지 확인.";

let phase = 0, selected = 0, timer;
let timestamps = [Date.now()];
const key = "sssok-release-preview-heic-v1";
try {
  const saved = JSON.parse(localStorage.getItem(key));
  if (saved && Number.isInteger(saved.phase) && phases[saved.phase] && Array.isArray(saved.times) && saved.times.length === saved.phase + 1 && saved.times.every(t => Number.isFinite(t) && Math.abs(t) < 8e15)) {
    phase = saved.phase; timestamps = saved.times; selected = phases[phase].step;
  }
} catch {}
function persist(){
  try { localStorage.setItem(key, JSON.stringify({phase,times:timestamps})); } catch {}
}
function advance(){
  if (phase === phases.length-1) return;
  phase++; timestamps.push(Date.now()); selected=phases[phase].step; persist(); render();
}
function stateFor(index){
  if (index < phases[phase].step || phase === 9) return "완료";
  if (index > phases[phase].step) return "대기";
  return phases[phase].state;
}
function checksFor(index){
  const state = stateFor(index);
  if (state === "완료" || (state === "머지 대기" && index !== 2)) return ["통과","통과","통과"];
  if (state === "확인 필요") return ["통과","통과","실패"];
  if (phases[phase].wait && index === phases[phase].step) {
    const first = index === 2 ? 1 : 0;
    const interval = phases[phase].wait / (3-first);
    const elapsed = Math.max(0, Date.now()-timestamps[phase]);
    const running = Math.min(2, first + Math.floor(elapsed / interval));
    return steps[index].checks.map((_,i)=>i<running ? "통과" : i===running ? "진행 중" : "대기");
  }
  if (index === 2 && phase === 7) return ["통과","대기","대기"];
  return ["대기","대기","대기"];
}
function render(){
  clearTimeout(timer);
  const current=phases[phase], step=steps[selected], active=selected===current.step;
  $("detail-title").textContent = step.name;
  const firstReached = [phase >= 3, phase >= 7, phase >= 8];
  const branchFocus = document.activeElement?.dataset.step;
  $("stations").innerHTML=steps.map((s,i)=>{
    const reached = firstReached[i];
    const status = reached ? "병합 완료" : stateFor(i);
    const cls = reached ? "reached" : i===current.step ? "active" : "";
    return '<button class="branch-stop '+cls+'" aria-pressed="'+(selected===i)+'" data-step="'+i+'"><span class="rail-dot">'+demoMark(reached ? "완료" : status)+'</span><strong>'+s.branch+'</strong><small>'+s.name+' · '+status+'</small></button>';
  }).join("");
  if (branchFocus !== undefined) $("stations").querySelector('[data-step="'+branchFocus+'"]')?.focus({preventScroll:true});
  const productionStatus = phase===9 ? "배포 완료" : phase===8 ? "배포 중" : "배포 대기";
  $("production").classList.toggle("reached",phase===9);
  $("production").querySelector(".rail-dot").innerHTML=demoMark(productionStatus);
  $("prod-state").textContent=productionStatus;
  $("route-description").textContent=phase<3 ? "준비 브랜치의 버전 변경을 develop에 병합합니다." :
    phase<7 ? "develop의 변경을 main에 승격합니다." :
    phase===7 ? "main을 deploy에 병합하면 운영 배포가 시작됩니다." :
    phase===8 ? "deploy 병합 완료 · 운영 헬스체크와 태그 발행을 기다립니다." :
    "운영 배포 완료 · release-v1.18.0";
  document.dispatchEvent(new Event("release-stage"));
  const statuses=checksFor(selected);
  $("detail").innerHTML='<h3>'+(active?current.title:step.name+(selected<current.step?" 완료":" 대기"))+'</h3><p>'+(active?current.copy:selected<current.step?"완료된 단계의 예시 검증 결과입니다.":"앞 단계가 끝나면 이 단계가 열립니다.")+'</p><ul class="checklist">'+step.checks.map((s,i)=>'<li class="item"><span>'+s+'</span><small class="'+(statuses[i]==="통과"?"ok":statuses[i]==="실패"?"bad":"")+'">'+demoMark(statuses[i])+statuses[i]+'</small></li>').join("")+'</ul>'+
    (selected===1 && phase>4?'<details><summary>이전 시도 · 실패 로그</summary><pre>'+log+'</pre></details>':'')+
    (active && current.cta?'<div class="action"><button class="primary" id="next">'+current.cta+icon("arrow")+'</button></div>':!active?'<div class="action"><button class="secondary" id="back">현재 단계로 돌아가기</button></div>':'');
  if ($("next")) $("next").onclick=advance;
  if ($("back")) $("back").onclick=()=>{selected=current.step;render()};
  const failure=selected===1 && phase===4;

  $("analysis-title").textContent=failure?"AI 실패 분석":"AI 브리핑";
  $("analysis-copy").textContent=failure?"실패 로그에서 확인된 사실과 가능한 원인을 정리합니다.":"릴리스 변경과 현재 HEIC 검증 결과를 요약합니다.";
  $("source").textContent=failure?"분석할 실패 로그":"분석할 변경·검증 자료";
  renderAssistant();
  const history = [];
  timestamps.forEach((time, i) => {
    const phaseInfo = phases[i];
    history.push({time, label:phaseInfo.event, state:phaseInfo.state});
    if (!phaseInfo.wait) return;
    const first = phaseInfo.step === 2 ? 1 : 0;
    const interval = phaseInfo.wait/(3-first);
    const until = timestamps[i+1] || Date.now();
    steps[phaseInfo.step].checks.slice(first).forEach((name,index) => {
      const started = time+index*interval, ended = started+interval;
      if (started<=until) history.push({time:started,label:name+" · 대기 → 진행 중",state:"진행 중"});
      if (ended<=until) {
        const result = i===3 && index===2 ? "실패" : "통과";
        history.push({time:ended,label:name+" · 진행 중 → "+result,state:result});
      }
    });
  });
  $("event-count").textContent=history.length+"건";
  $("events").innerHTML=history.reverse().map(event=>'<li><time>'+new Date(event.time).toLocaleTimeString("ko-KR",{hour12:false})+'</time>'+demoMark(event.state)+'<span>'+event.label+'</span></li>').join("");
  if (current.wait) {
    const interval = current.wait / (current.step === 2 ? 2 : 3);
    const elapsed = Math.max(0,Date.now()-timestamps[phase]);
    const nextTick = Math.min(current.wait,(Math.floor(elapsed/interval)+1)*interval);
    timer = setTimeout(()=> Date.now()-timestamps[phase]>=current.wait ? advance() : render(),Math.max(0,nextTick-elapsed));
  }
}
$("stations").onclick=e=>{const node=e.target.closest("[data-step]");if(node){selected=Number(node.dataset.step);render()}};
$("restart").onclick=()=>{responses.clear();phase=0;selected=0;timestamps=[Date.now()];persist();render()};
const names = {codex:"Codex", claude:"Claude Code"};
const labels = {ready:"로그인됨", login:"로그인 필요", missing:"CLI 설치 필요", unknown:"상태 확인 필요"};
const providerKey = "sssok-release-ai";
const responses = new Map();
let provider = "", busy = false;
try { provider = localStorage.getItem(providerKey) || ""; } catch {}
if (!Object.hasOwn(names,provider)) provider = "";
function evidenceForView() {
  const failure = selected === 1 && phase === 4;
  const status = checksFor(1)[2];
  return {
    type: failure ? "failure" : "briefing", status,
    text: failure ? log : briefing+" 현재 시연 상태: "+status
  };
}
function resultKey(evidence) {
  return [provider, evidence.type, evidence.type === "failure" ? "첫 실행" : evidence.status].join("/");
}
function renderAssistant() {
  const evidence = evidenceForView();
  $("evidence").textContent = evidence.text;
  $("provider-nav").textContent = names[provider] || "내 AI 설정";
  document.dispatchEvent(new Event("release-provider"));

  const action = evidence.type === "failure" ? "로그 분석" : "브리핑 생성";
  $("analyze").textContent = busy ? "AI 응답을 기다리는 중…" : provider ? names[provider]+"로 "+action : "사용할 AI 선택";
  $("analyze").disabled = busy;
  $("send-hint").textContent = provider ? "실행 시 위 자료를 "+names[provider]+"에 보냅니다." : "Codex 또는 Claude Code를 사용할 수 있습니다.";
  const answer = responses.get(resultKey(evidence));
  $("analysis-copy").hidden = Boolean(answer);
  $("result").hidden = !answer;
  const result = $("result");
  result.replaceChildren();
  if (answer?.error) result.textContent = answer.error;
  else if (answer) result.append(element("p",names[provider]+" 응답","answer-byline"),renderMarkdown(answer.body));
}
function choose(id) {
  provider = id;
  try { localStorage.setItem(providerKey,id); } catch {}
  $("settings").close();
  renderAssistant();
}
async function findProviders() {
  const box = $("providers"), status = $("connection");
  box.replaceChildren();
  $("refresh").disabled = true;
  status.textContent = "CLI 설치와 로그인 상태를 확인하고 있어요.";
  try {
    if (location.protocol === "file:") throw Error("연결하려면 로컬 콘솔 서버에서 열어주세요.");
    const res = await fetch("/api/providers");
    if (!res.ok) throw Error("로컬 콘솔에 연결할 수 없습니다.");
    const available = (await res.json()).providers;
    const setup = [];
    for (const entry of available) {
      const option = document.createElement("button"), name = document.createElement("strong"), state = document.createElement("small");
      option.type = "button"; option.className = "option";
      option.setAttribute("aria-pressed",String(provider === entry.id));
      option.disabled = entry.status === "missing" || entry.status === "login";
      name.textContent = names[entry.id]; state.textContent = labels[entry.status];
      option.append(name,state); option.onclick = () => choose(entry.id); box.append(option);
      if (entry.status === "login") setup.push(names[entry.id]+" 로그인 · "+(entry.id === "claude" ? "claude auth login" : "codex login"));
      if (entry.status === "missing") setup.push(names[entry.id]+"의 CLI를 설치하고 터미널에서 로그인하세요.");
    }
    status.textContent = setup.join("\n") || "사용할 도구를 선택하면 이 브라우저에 기억합니다.";
  } catch (error) { status.textContent = error.message; }
  finally { $("refresh").disabled = false; }
}
function openSettings() { $("settings").showModal(); findProviders(); }
$("connect").onclick = openSettings;

$("refresh").onclick = findProviders;
$("analyze").onclick = async () => {
  if (!provider) { openSettings(); return; }
  const evidence = evidenceForView(), savedKey = resultKey(evidence), used = provider;
  busy = true; renderAssistant();
  try {
    const res = await fetch("/api/analyze", {
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({provider:used,type:evidence.type,status:evidence.status})
    });
    const data = await res.json();
    if (!res.ok) throw Error(data.error || "분석을 완료하지 못했습니다.");
    responses.set(savedKey,{body:data.answer});
  } catch(error) { responses.set(savedKey,{error:"분석 실패 · "+error.message}); }
  finally { busy = false; renderAssistant(); }
};
render();
