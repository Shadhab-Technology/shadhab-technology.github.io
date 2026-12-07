// Run: node site/receipt.test.mjs   (Node 18+; no dependencies)
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';
import {decodeReceipt, receiptView, TOO_OLD} from './receipt.js';

const b64 = buf => Buffer.from(buf).toString('base64url');
const sha = s => createHash('sha256').update(s, 'utf8').digest('hex');
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const business = {name: 'Shadhab Repairs', address: '1 High St', phone: '0161 000 0000', footer: 'Thanks'};
const qrSize = 21, qrBits = b64(new Uint8Array(Math.ceil(21 * 21 / 8)).fill(0xa5));
// Same key order as the Kotlin data classes (encodeDefaults = true), so the hashes match the app's.
const v1 = (extra = {}) => ({version: 1, id: ID, reference: 'JT-1042', issuedAt: Date.UTC(2026, 11, 1, 10), business,
  dueDate: Date.UTC(2026, 11, 8), timeZoneId: 'Europe/London',
  items: [{description: 'Screen', quantity: 2, unitPriceMinor: 90000}], lines: [{description: 'Screen'}, {description: 'Cracked corner'}],
  totalMinor: 180000, paidMinor: 50000, paymentMethod: 'Card', revision: 2, test: false, ...extra});
const item = (description, quantity, unitPriceMinor, measure = null, unit = null, rateMinor = null) =>
  ({description, quantity, unitPriceMinor, measure, unit, rateMinor});
const v2 = (extra = {}) => ({version: 2, id: ID, reference: 'JT-2001', issuedAt: Date.UTC(2026, 11, 1, 10), business,
  dueDate: Date.UTC(2026, 11, 9, 14, 30), timeZoneId: 'Europe/London',
  items: [item('Labour', 1, 4498, '2.25', 'hours', 1999), item('Cable', 3, 500)], lines: [],
  totalMinor: 5998, paidMinor: 5998, refundedMinor: 1000, paymentMethod: 'Cash', updated: true, test: false,
  visitType: null, completedAt: null, cancelledAt: null, ...extra});
function link(copy, {compress = false, proof} = {}) {
  const data = JSON.stringify(copy);
  const env = Buffer.from(JSON.stringify({data, proof: proof ?? `jobtrack:receipt:v1:${copy.id}:${sha(data)}`, qrSize, qrBits}));
  return compress ? 'z.' + b64(deflateRawSync(env, {level: 9})) : b64(env);
}
const rejects = (fragment, re) => assert.rejects(decodeReceipt(fragment), re);
const tests = {
  async 'old v1 uncompressed link'() {
    const v = receiptView((await decodeReceipt(link(v1()))).receipt);
    assert.equal(v.reference, 'Receipt JT-1042');
    assert.equal(v.updated, '', 'a v1 edit counter is not evidence an earlier receipt was given out');
    assert.deepEqual(v.items, [['Screen × 2', '£1,800.00']]);
    assert.deepEqual(v.notes, ['Cracked corner']);
    assert.deepEqual(v.amounts, [['Total', '£1,800.00'], ['Paid when issued', '£500.00'], ['Balance when issued', '£1,300.00']]);
    assert.equal(v.dates, 'Issued 1 December 2026\nCollection date: 8 December 2026');
    assert.match(v.message, /as it was issued on 1 December 2026\. The shop's own records show the latest status/);
    assert.doesNotMatch(JSON.stringify(v), /revision|version/i);
  },
  async 'v1 compressed link, revision 1 is not "updated"'() {
    const v = receiptView((await decodeReceipt(link(v1({revision: 1}), {compress: true}))).receipt);
    assert.equal(v.updated, '');
    assert.equal(v.amounts[0][1], '£1,800.00');
  },
  async 'v2 measured + refund + cancelled (counter job)'() {
    const v = receiptView((await decodeReceipt(link(v2({cancelledAt: Date.UTC(2026, 11, 3, 9)}), {compress: true}))).receipt);
    assert.deepEqual(v.items, [['Labour — 2.25 hours × £19.99', '£44.98'], ['Cable × 3', '£15.00']]);
    assert.deepEqual(v.amounts, [['Total', '£59.98'], ['Paid when issued', '£59.98'], ['Refunded', '£10.00'],
      ['Paid after refunds', '£49.98'], ['Balance when issued', 'Nothing (cancelled)']]);
    assert.equal(v.dates, 'Issued 1 December 2026\nCancelled 3 December 2026');
    assert.equal(v.updated, 'Updated receipt. It replaces any earlier copy.');
  },
  async 'v2 home visit with appointment time, completed'() {
    const v = receiptView((await decodeReceipt(link(v2({visitType: 'Boiler service', refundedMinor: 0, updated: false,
      completedAt: Date.UTC(2026, 11, 9, 16)}), {compress: true}))).receipt);
    assert.equal(v.dates, 'Issued 1 December 2026\nHome visit: Boiler service\nAppointment: 9 December 2026 at 14:30\nWork completed 9 December 2026');
    assert.equal(v.amounts.length, 3);
    assert.equal(v.updated, '');
  },
  async 'v2 counter job completed → "Collected"'() {
    const v = receiptView((await decodeReceipt(link(v2({completedAt: Date.UTC(2026, 11, 10, 12)})))).receipt);
    assert.match(v.dates, /Collection date: 9 December 2026\nCollected 10 December 2026$/);
  },
  async 'demo receipt keeps DEMO wording'() {
    const v = receiptView((await decodeReceipt(link(v2({test: true}), {compress: true, proof: 'SHADHAB-TEST-RECEIPT-000001-NOT-A-CUSTOMER-ORDER'}))).receipt);
    assert.equal(v.message, 'DEMO RECEIPT — not proof of payment.');
  },
  async 'tampered data is rejected'() {
    const good = link(v2());
    const env = JSON.parse(Buffer.from(good, 'base64url'));
    env.data = env.data.replace('"paidMinor":5998', '"paidMinor":5999');
    await rejects(b64(Buffer.from(JSON.stringify(env))), /details have changed/);
  },
  async 'measured total that does not match measure × rate is rejected'() {
    await rejects(link(v2({items: [item('Labour', 1, 4497, '2.25', 'hours', 1999), item('Cable', 3, 500)], totalMinor: 5997, paidMinor: 5997})), /do not match/);
  },
  async 'v2 open job refunded then paid again shows the balance after refunds'() {
    const owed = receiptView((await decodeReceipt(link(v2({paidMinor: 5998, refundedMinor: 1500, updated: false})))).receipt);
    assert.deepEqual(owed.amounts.at(-1), ['Balance when issued', '£15.00']);
    const repaid = receiptView((await decodeReceipt(link(v2({paidMinor: 7498, refundedMinor: 1500, updated: false})))).receipt);
    assert.deepEqual(repaid.amounts.at(-1), ['Balance when issued', '£0.00']);
    await rejects(link(v2({paidMinor: 7499, refundedMinor: 1500})), /amounts/);
    await rejects(link(v1({paidMinor: 180001})), /amounts/);
  },
  async 'refund above paid is rejected'() { await rejects(link(v2({refundedMinor: 6000})), /refund/); },
  async 'oversize inflation is rejected'() {
    const bomb = 'z.' + b64(deflateRawSync(Buffer.alloc(200000, 32), {level: 9}));
    assert.ok(bomb.length < 2000);
    await rejects(bomb, /too long/);
  },
  async 'corrupt compressed data is rejected plainly'() { await rejects('z.AAAA', /damaged/); },
  async 'unknown version is rejected'() { await rejects(link(v2({version: 3})), /Unsupported receipt/); },
  async 'fragment of 2000 chars is checked, 2001 refused'() { await rejects('A'.repeat(2001), /too long/); },
  async 'no DecompressionStream → plain message'() {
    const saved = globalThis.DecompressionStream; delete globalThis.DecompressionStream;
    try { await rejects(link(v2(), {compress: true}), new RegExp(TOO_OLD.replace('.', '\\.'))); }
    finally { globalThis.DecompressionStream = saved; }
  },
  async 'shortened copy says so plainly, keeps the full amounts and the full receipt fingerprint'() {
    const full = v2({lines: Array.from({length: 120}, (_, i) => ({description: `Napkin ${i + 1}`}))});
    const fullData = JSON.stringify(full);
    const cut = {...full, lines: full.lines.slice(0, 50), shortened: {linesShown: 50, linesTotal: 120, itemsShown: 2, itemsTotal: 2, fullDigest: sha(fullData)}};
    const proof = `jobtrack:receipt:v1:${ID}:${sha(fullData)}`;
    const {receipt} = await decodeReceipt(link(cut, {compress: true, proof}));
    const v = receiptView(receipt);
    assert.match(v.shortened, /^SHORTENED COPY\. .*70 of 120 lines of work detail are not shown here\./);
    assert.match(v.shortened, /full receipt is the paper or PDF copy/);
    assert.equal(v.notes.length, 50);
    assert.deepEqual(v.amounts[0], ['Total', '£59.98']);
    assert.equal(receiptView((await decodeReceipt(link(v2()))).receipt).shortened, '', 'a whole copy has no notice');
    await rejects(link({...cut, shortened: {...cut.shortened, fullDigest: sha('other')}}, {compress: true, proof}), /changed/);
    await rejects(link({...cut, shortened: {...cut.shortened, linesShown: 49}}, {compress: true, proof}), /Invalid receipt details/);
    await rejects(link({...cut, shortened: {...cut.shortened, linesShown: 120, linesTotal: 120}, lines: full.lines}, {compress: true, proof}), /Invalid receipt details/);
  },

};
let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
console.log(`\n${Object.keys(tests).length - failed}/${Object.keys(tests).length} passed`);
if (process.argv[2] === '--print-link') console.log(link(v2({visitType: 'Boiler service', completedAt: Date.UTC(2026, 11, 9, 16)}), {compress: true}));
process.exit(failed ? 1 : 0);
