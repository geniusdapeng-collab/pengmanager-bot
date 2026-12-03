import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { resolve4 } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { request } from 'node:https';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isMarketEditorialObjective } from '../domain/market-editorial-sources.mjs';
import { hashObject } from '../domain/hash.mjs';
import { DAY, fail } from './core-store.mjs';
import { digest, privateDirectory, putRecord, readRecord } from './files.mjs';
import { isPublicNewsBrief } from './news-brief.mjs';

const HEX = /^[a-f0-9]{64}$/u;
const MANDATE = /^mandate-[a-f0-9]{40,64}$/u;
const OWNER_DIRECT = 'owner_direct';
const RELEASE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/u;
const REVIEW_STAGES = new Set(['source_check', 'reader_quality', 'source_review', 'visual_render',
  'media_review', 'edition_review', 'publication_review', 'public_readback']);
const forbidden = new BlockList();
for (const [network, bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],
  ['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]]) forbidden.addSubnet(network,bits,'ipv4');

function allowedOrigin(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.origin !== raw || url.port || isIP(url.hostname) || !url.hostname.includes('.') ||
      !/^[a-z0-9.-]+$/u.test(url.hostname) || /(?:\.localhost|\.local|\.internal|\.)$/u.test(url.hostname)) {
    throw new Error('Configure an exact public HTTPS editorial origin.');
  }
  return raw;
}

// Pin the resolved public address to this one TLS connection. Redirects are never followed.
// A timeout covers DNS resolution, the TLS handshake and reading the body.
async function exchange(url, body, authorize) {
  const signal = AbortSignal.timeout(12000);
  const records = await Promise.race([resolve4(url.hostname), new Promise((_,reject) =>
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))]);
  if (!records.length || records.some(ip => isIP(ip) !== 4 || forbidden.check(ip,'ipv4'))) {
    fail(422,'NEWS_SITE_ADDRESS_INVALID','站点必须解析到可公开访问的地址。');
  }
  const max = body ? 32768 : 2 * 1024 * 1024;
  if (authorize) await authorize();
  const req = request(url, { agent:false, family:4, signal, method:body ? 'POST':'GET',
    lookup: (host, options, cb) => cb(null, options.all ? [{address:records[0],family:4}] : records[0], 4),
    headers: { Accept:body ? 'application/json':'text/html', ...(body ? {'Content-Type':'application/json'} : {}) } });
  const response = await new Promise((resolve, reject) => { req.once('response', resolve); req.once('error', reject); req.end(body); });
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > max) { response.destroy(); throw new Error('Editorial response exceeds size limit.'); }
    chunks.push(chunk);
  }
  return {status:response.statusCode, type:response.headers['content-type'] ?? '', body:Buffer.concat(chunks).toString('utf8')};
}

function readPublicPage(html, receipt, brief) {
  if (!RELEASE.test(receipt.releaseId) || !HEX.test(receipt.snapshotHash)) return false;
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/giu, '');
  const articles = markup.match(/<article\b[^>]*>/giu) ?? [];
  return articles.some(tag => [
    ['data-public-release', receipt.releaseId],
    ['data-snapshot-hash', receipt.snapshotHash],
    ['data-news-brief-hash', hashObject(brief)],
  ].every(([key,value]) => new RegExp('\\s'+key+'=["\']'+value+'["\']','u').test(tag)));
}

const waiting = code => ({state:'blocked',code});
const retry = code => ({state:'retry',code});

export function createNewsSubmission({ directory, origin: setting, directMandateIds = '', send = exchange, clock = Date.now }) {
  const origin = allowedOrigin(setting);
  const directMandates = new Set(directMandateIds.split(',').map(value => value.trim()).filter(Boolean));
  if ([...directMandates].some(id => !MANDATE.test(id))) throw new TypeError('Invalid BOT direct publication mandate ID.');
  const allowsDirectPublication = id => directMandates.has(id);
  const keys = privateDirectory(join(directory, 'keys'));
  const outbox = privateDirectory(join(directory, 'outbox'));
  const verified = privateDirectory(join(directory, 'verified'));
  const nameOf = (mandateId,taskId) => digest(JSON.stringify([mandateId,taskId]));
  const readVerified = (mandateId,taskId) => readRecord(join(verified,nameOf(mandateId,taskId)+'.json'));
  function material(mandateId, create = false) {
    const key = digest(mandateId);
    const path = join(keys, key + '.json');
    let item = readRecord(path);
    if (!item && create) {
      const pair = generateKeyPairSync('ed25519');
      item = putRecord(keys, key, { privatePem:pair.privateKey.export({type:'pkcs8',format:'pem'}) });
    }
    if (!item) return null;
    if (lstatSync(path).mode & 0o077) throw new Error('Protect the editorial signing key with owner-only permissions.');
    const privateKey = createPrivateKey(item.privatePem), publicKey = createPublicKey(privateKey);
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Invalid editorial signing identity.');
    return {privateKey, publicKey:publicKey.export({type:'spki',format:'pem'}),
      fingerprint:digest(publicKey.export({type:'spki',format:'der'}))};
  }
  function describe(mandateId, create = false) {
    const item = material(mandateId,create);
    return {origin, publicKey:item?.publicKey ?? null, fingerprint:item?.fingerprint ?? null};
  }
  function readOrder(mandateId,taskId) {
    const signed = readRecord(join(outbox,nameOf(mandateId,taskId)+'.json'));
    if (!signed) return null;
    const {signature,...payload} = signed;
    return {hash:hashObject(payload),origin:signed.audience,briefHash:hashObject(signed.brief),
      digest:signed.brief.digest,brief:signed.brief,limitMinor:signed.budget.limitMinor,
      ...(signed.publicationMode && { publicationMode:signed.publicationMode })};
  }
  async function submit({ mandate, task, brief, assertAuthorized, availableMinor, reserve, settle, ownerDirect = false }) {
    const target = mandate.trustScope?.newsSite;
    const key = material(mandate.id);
    if (!target || target.origin !== origin || !key || key.fingerprint !== target.fingerprint) {
      return waiting('NEWS_PUBLICATION_TARGET_REQUIRED');
    }
    const now = clock();
    if (!isPublicNewsBrief(brief) || !task.requiredOutcomes.some(g => g.outcome === 'public' && (!g.channelId || g.channelId === 'official-site')) ||
        mandate.state !== 'active' || task.mandateId !== mandate.id || task.title !== mandate.objective ||
        !(task.triggerKey === 'quick-task:initial' || /^schedule:\d+$/u.test(task.triggerKey))) return waiting('NEWS_SITE_SCOPE_CHANGED');
    const file = nameOf(mandate.id,task.id);
    const settled = readVerified(mandate.id,task.id);
    if (settled?.briefHash === hashObject(brief) && settled.origin === origin && settled.fingerprint === target.fingerprint) return settled;
    const previous = readRecord(join(outbox,file + '.json'));
    const expiresAt = Math.min(mandate.expiresAt ?? Infinity, task.deadlineAt ?? Infinity, previous?.expiresAt ?? now + DAY);
    if (now >= expiresAt) return waiting('NEWS_SITE_GRANT_EXPIRED');
    const publicationMode = previous ? previous.publicationMode : ownerDirect ? OWNER_DIRECT : undefined;
    if (publicationMode === OWNER_DIRECT && (!allowsDirectPublication(mandate.id) ||
        !/^schedule:\d+$/u.test(task.triggerKey) || !isMarketEditorialObjective(mandate.objective))) {
      return waiting('NEWS_DIRECT_AUTHORIZATION_DISABLED');
    }
    const limitMinor = previous?.budget.limitMinor ?? (publicationMode === OWNER_DIRECT ? 0 : Math.min(target.reviewLimitMinor,availableMinor));
    if (!Number.isSafeInteger(limitMinor) || limitMinor < 0 || limitMinor > target.reviewLimitMinor || limitMinor > 2000) {
      return waiting('NEWS_SITE_BUDGET_SCOPE_CHANGED');
    }
    const budget = {currency:'CNY',limitMinor};
    const payload = {schema:'pengmanager.news-submission/v1',audience:origin,mandateId:mandate.id,taskId:task.id,expiresAt,budget,brief,
      ...(publicationMode && { publicationMode })};
    const signed = previous ?? putRecord(outbox,file,{...payload,signature:sign(null,Buffer.from(hashObject(payload)),key.privateKey).toString('base64url')});
    const {signature, ...frozen} = signed;
    if (!signature || hashObject(payload) !== hashObject(frozen)) return waiting('NEWS_SITE_SUBMISSION_CONFLICT');
    await assertAuthorized();
    const orderHash = hashObject(payload);
    const reservation = limitMinor > 0 ? await reserve(orderHash,limitMinor) : null;
    const pendingCostId = reservation?.settled ? null : reservation?.costId;
    const poll = code => ({...retry(code),...(pendingCostId ? {pendingCostId,siteOrderHash:orderHash} : {})});
    let response;
    try { response = await send(new URL('/api/editorial/inbox/briefs',origin),JSON.stringify(signed),assertAuthorized); }
    catch (error) { if (error.status) throw error; return poll('NEWS_SITE_RECEIPT_PENDING'); }
    if (response.status >= 500 || [408,429].includes(response.status)) return poll('NEWS_SITE_RECEIPT_PENDING');
    if (response.status === 401 || response.status === 403) return poll('NEWS_SITE_GRANT_REQUIRED');
    if (!(response.status >= 200 && response.status < 300) || !response.type.startsWith('application/json')) {
      return waiting('NEWS_SITE_SUBMISSION_REJECTED');
    }
    let receipt;
    try { receipt = JSON.parse(response.body); } catch { return poll('NEWS_SITE_RECEIPT_PENDING'); }
    if (receipt?.schema !== 'pengmanager.news-receipt/v1' || receipt.taskId !== task.id ||
        receipt.mandateId !== mandate.id || receipt.briefHash !== hashObject(brief) || receipt.publicationMode !== publicationMode) return waiting('NEWS_SITE_RECEIPT_MISMATCH');
    const cost = receipt.cost;
    if (!cost || cost.currency !== 'CNY' || !['pending','settled','unknown'].includes(cost.state)) {
      return waiting('NEWS_SITE_COST_RECEIPT_REQUIRED');
    }
    if (cost.state === 'unknown') return {state:'needs_reconcile',code:'NEWS_SITE_COST_RECEIPT_REQUIRED'};
    if (cost.state === 'settled') {
      if (!Number.isSafeInteger(cost.actualMinor) || cost.actualMinor < 0 || cost.actualMinor > limitMinor ||
          typeof cost.receiptRef !== 'string' || !cost.receiptRef.trim() || cost.receiptRef.length > 300) return waiting('NEWS_SITE_COST_RECEIPT_REQUIRED');
      if (reservation) await settle(reservation.costId,orderHash,cost);
    }
    if (cost.state === 'pending' || ['accepted','processing'].includes(receipt.state)) return cost.state === 'settled' ? retry('NEWS_SITE_RECEIPT_PENDING') : poll('NEWS_SITE_RECEIPT_PENDING');
    if (receipt.state === 'blocked') return {...waiting(publicationMode === OWNER_DIRECT ? 'NEWS_SITE_PUBLICATION_BLOCKED' : 'NEWS_SITE_REVIEW_BLOCKED'),
      ...(typeof receipt.code === 'string' && /^[A-Z0-9_]{1,80}$/u.test(receipt.code) ? {siteCode:receipt.code} : {}),
      ...(REVIEW_STAGES.has(receipt.siteStage) ? {siteStage:receipt.siteStage} : {})};
    let url;
    try { url = new URL(receipt.url); } catch { return waiting('NEWS_SITE_RECEIPT_MISMATCH'); }
    if (receipt.state !== 'public_verified' || url.origin !== origin || url.username || url.password || url.hash || url.search ||
        !RELEASE.test(receipt.releaseId) || !HEX.test(receipt.snapshotHash)) return waiting('NEWS_SITE_RECEIPT_MISMATCH');
    let page;
    try { page = await send(url); } catch (error) {
      if (error.status) throw error;
      return retry('NEWS_SITE_READBACK_PENDING');
    }
    if (page.status !== 200 || !page.type.startsWith('text/html') || !readPublicPage(page.body,receipt,brief)) {
      return retry('NEWS_SITE_READBACK_PENDING');
    }
    return putRecord(verified,file,{state:'public_verified', origin, url:url.href, releaseId:receipt.releaseId, snapshotHash:receipt.snapshotHash,
      briefHash:receipt.briefHash, digest:brief.digest, ...(publicationMode && { publicationMode }), mandateId:mandate.id, taskId:task.id, verifiedAt:clock(),
      publicPageHash:digest(page.body), cost:{currency:'CNY',actualMinor:cost.actualMinor,receiptRef:cost.receiptRef}, fingerprint:target.fingerprint});
  }
  return { origin, describe, submit, readVerified, readOrder, allowsDirectPublication };
}
