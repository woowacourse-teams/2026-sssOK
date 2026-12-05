"use strict";

const statuses = {
  queued:["queued","대기"], requested:["queued","실행 요청"], pending:["queued","대기"],
  waiting:["waiting","승인 대기"], in_progress:["running","진행 중"], success:["success","통과"],
  failure:["failure","실패"], timed_out:["failure","시간 초과"], startup_failure:["failure","시작 실패"],
  cancelled:["cancelled","취소"], skipped:["skipped","건너뜀"], neutral:["skipped","중립"],
  action_required:["waiting","확인 필요"], stale:["cancelled","만료"], completed:["skipped","종료"]
};
const demoStates = {
  "검증 중":"in_progress","재검증 중":"in_progress","배포 중":"in_progress","진행 중":"in_progress",
  "배포 완료":"success","완료":"success","통과":"success","확인 필요":"failure","실패":"failure","머지 대기":"waiting"
};
function statusMark(status) {
  const kind = (statuses[status] || statuses.queued)[0];
  const glyph = {success:"✓",failure:"×",waiting:"Ⅱ",cancelled:"−",skipped:"╱"}[kind] || "";
  return '<span class="status-icon '+kind+'" aria-hidden="true">'+glyph+'</span>';
}
function demoMark(label) {
  return statusMark(demoStates[label] || "queued");
}
function statusText(status) {
  return (statuses[status] || ["","워크플로 이벤트 대기"])[1];
}
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function liveStatus(status) {
  const badge = element("span", undefined, "ci-badge");
  badge.innerHTML = statusMark(status);
  badge.append(statusText(status));
  return badge;
}

let activityTimer, generation = 0, lastSnapshot = "", runSelection = "";
const livePanel = document.getElementById("live-panel");
const liveRuns = document.getElementById("live-runs");
function renderRun(run, historyOpen) {
  const details = element("div",undefined,"run-detail");
  const meta = element("div",undefined,"run-meta");
  const link = element("a","GitHub에서 보기 ↗");
  link.href = "https://github.com/woowacourse-teams/2026-sssOK/actions/runs/"+run.id+"/attempts/"+run.attempt;
  link.target = "_blank"; link.rel = "noopener";
  const routes = {"메인 승격":"develop → main", "운영 배포 PR":"main → deploy", "운영 배포":"deploy → 운영 서버"};
  const route = routes[run.stage] || (run.stage === "릴리스 준비" ? run.branch+" → develop" : run.branch);
  meta.append(liveStatus(run.status),element("span",[route,run.sha].filter(Boolean).join(" · "),"run-ref"));
  for (const number of run.prs || []) {
    const pr = element("a","PR #"+number);
    pr.href = "https://github.com/woowacourse-teams/2026-sssOK/pull/"+number;
    pr.target = "_blank"; pr.rel = "noopener"; meta.append(pr);
  }
  meta.append(link); details.append(meta);
  const list = element("ul",undefined,"checklist");
  const priority = (job) => ({failure:0,running:1,waiting:2,queued:3}[statuses[job.status]?.[0]] ?? 4);
  for (const job of [...run.jobs].sort((a,b)=>priority(a)-priority(b))) {
    const row = element("li",undefined,"item");
    const jobLink = element("a",job.name);
    jobLink.href = "https://github.com/woowacourse-teams/2026-sssOK/actions/runs/"+run.id+"/job/"+job.id;
    jobLink.target = "_blank"; jobLink.rel = "noopener";
    row.append(jobLink,liveStatus(job.status));
    list.append(row);
  }
  if (run.jobs.length) details.append(list);
  else details.append(element("p","아직 수신한 작업 이벤트가 없습니다.","run-empty"));
  const history = element("details",undefined,"run-history");
  history.open = historyOpen;
  history.append(element("summary","상태 변경 기록 ("+run.changes.length+")"));
  const changes = element("ol",undefined,"changes");
  for (const change of run.changes) {
    const row = element("li");
    row.append(element("time",new Date(change.time).toLocaleTimeString("ko-KR",{hour12:false})),
      element("strong",change.name),element("span",change.from ? statusText(change.from)+" → " : "첫 수신 · "),liveStatus(change.to));
    changes.append(row);
  }
  history.append(changes); details.append(history);
  return details;
}
function renderFeed(data) {
  const badge = document.getElementById("delivery-state");
  const note = document.getElementById("delivery-note");
  badge.textContent = !data.enabled ? "연결 설정 필요" : data.lastReceived ? "웹훅 수신됨" : "첫 수신 대기";
  note.textContent = data.lastReceived ? "마지막 수신 "+new Date(data.lastReceived).toLocaleTimeString("ko-KR")+" · "+data.repository :
    data.enabled ? "첫 워크플로 또는 작업 이벤트를 기다립니다." : "실행 목록을 보려면 이 저장소의 웹훅을 연결하세요.";
  const signature = JSON.stringify([data.revision,data.lastReceived,data.runs.length]);
  if (signature === lastSnapshot) return;
  lastSnapshot = signature;
  if (!data.runs.length) { liveRuns.replaceChildren(); return; }
  const focusPicker = document.activeElement?.id === "run-picker";
  const select = element("select");
  select.id = "run-picker"; select.setAttribute("aria-label","워크플로 실행 선택");
  for (const run of data.runs) {
    const key = run.id+"/"+run.attempt;
    select.append(new Option(run.name+" #"+run.id+" · "+run.attempt+"차",key));
  }
  if (Array.from(select.options).some(o=>o.value===runSelection)) select.value = runSelection;
  const display = element("div");
  function showRun() {
    const keepOpen = select.value === runSelection && Boolean(liveRuns.querySelector(".run-history")?.open);
    runSelection = select.value;
    const run = data.runs.find(row=>row.id+"/"+row.attempt===runSelection);
    display.replaceChildren(renderRun(run,keepOpen));
  }
  select.onchange = showRun;
  showRun(); liveRuns.replaceChildren(select,display);
  if (focusPicker) select.focus();
}
async function pollFeed(version) {
  try {
    const response = await fetch("/api/activity",{cache:"no-store",signal:AbortSignal.timeout(6000)});
    if (!response.ok) throw Error();
    const data = await response.json();
    if (version === generation) renderFeed(data);
  } catch {
    if (version === generation) document.getElementById("delivery-state").textContent = "연결 끊김 · 재연결 중";
  } finally {
    if (version === generation) activityTimer = setTimeout(()=>pollFeed(version),1500);
  }
}
function changeView(view) {
  const live = view === "live", verify = view === "verify";
  document.getElementById("verify-panel").hidden = !verify;
  document.getElementById("verify-view").setAttribute("aria-pressed",String(verify));
  clearTimeout(activityTimer); generation++;
  livePanel.hidden = !live;
  document.getElementById("demo-panel").hidden = live || verify;
  document.getElementById("restart").hidden = live || verify;
  document.getElementById("live-view").setAttribute("aria-pressed",String(live));
  document.getElementById("demo-view").setAttribute("aria-pressed",String(view === "demo"));
  if (live) pollFeed(generation);
  document.dispatchEvent(new Event("release-view"));
}
document.getElementById("live-view").onclick = ()=>changeView("live");
document.getElementById("demo-view").onclick = ()=>changeView("demo");
