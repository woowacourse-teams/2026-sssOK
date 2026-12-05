"use strict";
(() => {
  let current, poll, generation = 0, briefing = false;
  const answer = $("check-answer");
  const answers = new Map();
  const key = () => current?.id + "/" + provider;
  function renderBriefing() {
    const ready = current?.id && !current.running && current.checks.length > 0;
    $("brief-checks").hidden = !ready;
    $("brief-note").hidden = !ready;
    $("brief-checks").disabled = briefing;
    $("brief-checks").textContent = briefing ? "브리핑 생성 중…" : provider ? names[provider]+"로 결과 브리핑" : "결과 브리핑 · AI 선택";
    const response = answers.get(key());
    answer.hidden = !response;
    if (response?.error) answer.textContent = response.error;
    else if (response) answer.replaceChildren(renderMarkdown(response.body));
    else answer.replaceChildren();
  }
  async function request(path, data) {
    const response = await fetch("/api/"+path, data === undefined ? {cache:"no-store"} : {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(data)
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error || "로컬 서버 연결을 확인하세요.");
    return result;
  }
  function showChecks(result) {
    const previous = new Set(Array.from($("real-checks").querySelectorAll("details[open]"), item=>item.dataset.name));
    current = result;
    const complete = result.checks.filter(row=>row.seconds !== undefined).length;
    $("check-scope").textContent = result.branch+" @ "+result.head+" · 기준 "+result.base+" · 변경 "+result.files+"개 · 테스트 미연결 "+result.unmapped+"개"+
      (result.id ? " · "+new Date(result.started*1000).toLocaleTimeString("ko-KR")+" 실행 · "+complete+"/"+result.checks.length+" 완료" : "");
    $("uncovered-detail").hidden = !result.unmapped;
    $("uncovered-paths").textContent = Object.entries(result.uncovered || {}).map(([dir,count])=>dir+" ("+count+")").join(" · ");
    $("real-checks").replaceChildren(...result.checks.map(row=>{
      const li = element("li",undefined,"check-entry"), details = element("details");
      details.dataset.name = row.name;
      details.open = previous.has(row.name);
      const elapsed = row.seconds === undefined ? "" : " · "+row.seconds+"초";
      const summary = element("summary",row.name+" · "+row.state+elapsed);
      summary.dataset.state = row.state;
      details.append(summary,element("small",row.folder+" / "+row.command));
      if (row.reason) details.append(element("p",row.reason));
      if (row.log) details.append(element("pre",row.log));
      li.append(details);
      return li;
    }));
    $("run-checks").disabled = Boolean(result.running);
    $("run-checks").textContent = result.running ? "테스트 실행 중…" : result.id ? "변경 다시 확인하고 실행" : "변경 테스트 실행";
    renderBriefing();
  }
  async function load(start=false) {
    clearTimeout(poll);
    const revision = ++generation;
    $("run-checks").disabled = true;
    try {
      const result = await request("checks",start ? {} : undefined);
      if (revision !== generation) return;
      showChecks(result);
      if (result.running && !$("verify-panel").hidden) poll = setTimeout(()=>load(),1500);
    } catch (error) {
      if (revision !== generation) return;
      current = undefined;
      renderBriefing();
      $("check-scope").textContent = error.message;
      $("uncovered-detail").hidden = true;
      $("real-checks").replaceChildren();
      $("run-checks").disabled = false;
    }
  }
  if (location.hash === "#verify") queueMicrotask(()=>changeView("verify"));
  $("verify-view").onclick = $("open-verify").onclick = ()=>changeView("verify");
  document.addEventListener("release-view",()=>{
    clearTimeout(poll);
    if (!$("verify-panel").hidden) load();
  });
  document.addEventListener("release-provider",renderBriefing);
  $("run-checks").onclick = ()=>load(true);
  $("brief-checks").onclick = async ()=>{
    if (!provider) return openSettings();
    const saved = key();
    briefing = true;
    renderBriefing();
    try {
      const data = await request("analyze",{type:"checks",provider,id:current.id});
      answers.set(saved,{body:data.answer});
    } catch (error) { answers.set(saved,{error:error.message}); }
    finally { briefing=false; renderBriefing(); }
  };
  const date = $("deployed-at"), message = $("observation-state"), results = $("observation-rows");
  date.oninput = ()=>{ results.replaceChildren(); message.textContent="조회 대기"; };
  $("observe").onclick = async ()=>{
    results.replaceChildren();
    const at = Math.floor(new Date(date.value).getTime()/1000);
    if (!Number.isFinite(at) || at > Date.now()/1000-300) {
      message.textContent = "배포 후 5분이 지난 전환 시각을 입력하세요.";
      return;
    }
    date.disabled = $("observe").disabled = true;
    message.textContent = "운영 Prometheus 조회 중…";
    try {
      const data = await request("observation",{at});
      message.textContent = data.verdict;
      const table = element("table"), head = element("tr");
      for (const name of ["운영 API","구간","요청(추정)","5xx","4xx"]) head.append(element("th",name));
      table.append(head);
      for (let i=0;i<data.after.routes.length;i++) {
        for (const [label, period] of [["배포 전",data.before],["배포 후",data.after]]) {
          const src = period.routes[i], line = element("tr");
          for (const value of [src.name,label,src.requests?.toFixed(0) ?? "미수집",src.rate==null?"—":src.rate.toFixed(2)+"%",src.clientRate==null?"—":src.clientRate.toFixed(2)+"%"]) line.append(element("td",value));
          table.append(line);
        }
      }
      results.append(table);
      if (!data.before.collected || !data.after.collected) results.append(element("p","수집 공백이 있는 구간의 오류율은 미확인입니다.","hint"));
    } catch (error) { message.textContent=error.message; }
    finally { date.disabled = $("observe").disabled = false; }
  };
})();
