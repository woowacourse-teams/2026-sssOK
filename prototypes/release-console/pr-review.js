"use strict";
const stageKeys = ["prepare","promote","deploy"];
const skillNames = ["prepare-release","promote-to-main","deploy-to-production"];
const titles = ["준비 PR","승격 PR","배포 PR"];
let references, reviewed = -1, draftView = false, drafting = false;
const drafts = new Map();

function markdownDocument(title, body, branch) {
  const article = element("article",undefined,"pr-body");
  const base = "https://github.com/woowacourse-teams/2026-sssOK/blob/"+branch.split("/").map(encodeURIComponent).join("/")+"/";
  article.append(element("h3",title),renderMarkdown(body,base));
  return article;
}
function showReview() {
  const stage = stageKeys[selected], ref = references?.[stage];
  $("original-link").href = "https://github.com/woowacourse-teams/2026-sssOK/pull/"+steps[selected].pr;
  $("original-link").textContent = "기존 PR #"+steps[selected].pr+" ↗";
  $("skill-label").textContent = skillNames[selected];
  $("review-label").textContent = titles[selected]+" 본문";
  $("show-original").setAttribute("aria-pressed",String(!draftView));
  $("show-draft").setAttribute("aria-pressed",String(draftView));
  $("draft-controls").hidden = !draftView;
  $("generate-draft").disabled = drafting;
  $("generate-draft").textContent = drafting ? "초안 생성 중…" : provider ? names[provider]+"로 초안 생성" : "사용할 AI 선택";
  const view = $("pr-document");
  if (!draftView) {
    if (ref) view.replaceChildren(markdownDocument(ref.title,ref.body,ref.headRefName));
    else view.textContent = "이전 본문은 GitHub 원문에서 확인할 수 있습니다.";
    return;
  }
  const result = drafts.get(provider+"/"+stage);
  if (!result) view.textContent = "1.18.0 기준 검토용 초안입니다. GitHub 게시 전 단계입니다.";
  else if (result.error) view.textContent = result.error;
  else {
    const [title,...body] = result.answer.split("\n");
    view.replaceChildren(markdownDocument(title,body.join("\n"),ref?.headRefName || "develop"));
  }
}
$("generate-draft").onclick = async ()=>{
  if (!provider) { openSettings(); return; }
  const stage = stageKeys[selected], used = provider, key = used+"/"+stage;
  drafting = true; showReview();
  try {
    const res = await fetch("/api/pr-draft",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({provider:used, stage})});
    const data = await res.json();
    if (!res.ok) throw Error(data.error || "초안을 생성할 수 없습니다.");
    drafts.set(key,{answer:data.answer});
  } catch(error) { drafts.set(key,{error:error.message}); }
  finally { drafting = false; showReview(); }
};
$("show-original").onclick = ()=>{draftView=false;showReview()};
$("show-draft").onclick = ()=>{draftView=true;showReview()};
document.addEventListener("release-stage",()=>{
  if (reviewed!==selected) {reviewed=selected;draftView=false;showReview()}
});
document.addEventListener("release-provider",()=>{if($("pr-review").open)showReview()});
$("pr-review").addEventListener("toggle",()=>{if($("pr-review").open)showReview()});
showReview();
fetch("/api/release-reference").then(response=>response.json()).then(data=>{references=data;showReview()}).catch(()=>showReview());
