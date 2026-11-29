// These are the task states that still have work to run or resolve.
const inProgress = new Set(["queued", "running", "waiting_input", "needs_reconcile"]);

export function isTaskInProgress(task) {
  return inProgress.has(task.state ?? task.status);
}

export function notificationTitle(notification) {
  const title = typeof notification.title === "string" ? notification.title.trim() : "";
  if (title && title !== "weekly_report") return title;
  return title === "weekly_report" || notification.kind === "weekly_report" ? "经营周报" : "经营提醒";
}

// Keep an uncertain submission bound to the goal the owner actually sent.
export function sameQuickTaskGoal(draft, pending) {
  const normalize = value => value.trim().replace(/\s+/gu, " ");
  return typeof pending?.objective === "string" && typeof pending.requestId === "string" && Boolean(pending.requestId) &&
    normalize(pending.objective) === normalize(draft);
}

export function readableNewsBrief(brief) {
  const hasText = value => typeof value === "string" && Boolean(value.trim());
  const populated = rows => Array.isArray(rows) && rows.length > 0;
  const privateEdition = brief?.schema === "pengmanager.private-news-brief/v1";
  if (privateEdition && (!hasText(brief.privateSourceScope?.taskId) || !hasText(brief.privateSourceScope?.mandateId))) return false;
  if ((!privateEdition && brief?.schema !== "pengmanager.news-brief/v1") || !hasText(brief.title) || !hasText(brief.intro) ||
      !hasText(brief.issuedAt) || !Number.isFinite(Date.parse(brief.issuedAt)) ||
      !populated(brief.sources) || !populated(brief.sections) || !populated(brief.figure?.entries) ||
      !hasText(brief.figure.caption) || !hasText(brief.figure.alt)) return false;
  const sourceUrls = new Set();
  for (const source of brief.sources) {
    if (!hasText(source?.label) || !hasText(source.url)) return false;
    const url = URL.parse(source.url);
    if (url?.protocol !== "https:" || url.username || url.password) return false;
    sourceUrls.add(source.url);
  }
  return brief.sections.every(section => hasText(section?.heading) && hasText(section.body) && sourceUrls.has(section.sourceUrl)) &&
    brief.figure.entries.every(entry => hasText(entry?.label) && Number.isSafeInteger(entry.value) && entry.value >= 0);
}
