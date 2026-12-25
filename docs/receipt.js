const MAX_FRAGMENT = 2000;
const MAX_INFLATED = 64 * 1024;
const COMPRESSED = 'z.';
const PROOF = /^jobtrack:receipt:v1:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f]{64})$/;
const TEST_PROOF = 'SHADHAB-TEST-RECEIPT-000001-NOT-A-CUSTOMER-ORDER';
const MEASURE = /^([0-9]{1,4})(?:\.([0-9]{1,3}))?$/;
export const TOO_OLD = 'This browser is too old to open this receipt. Ask the shop for a PDF or printed copy.';
function decode64(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid receipt link.');
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}
/** Raw DEFLATE (java Deflater nowrap=true), stopped as soon as it grows past MAX_INFLATED. */
async function inflate(bytes) {
  if (typeof DecompressionStream === 'undefined') throw new Error(TOO_OLD);
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const out = new Uint8Array(MAX_INFLATED);
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) return out.subarray(0, size);
      if (size + value.length > MAX_INFLATED) { reader.cancel().catch(() => {}); throw new Error('This receipt link is too long. Ask the shop for a PDF.'); }
      out.set(value, size); size += value.length;
    }
  } catch (error) {
    throw error.constructor === Error ? error : new Error('This receipt link is damaged.');
  }
}
export function amount(value) {
  if (value === null) return 'Not priced';
  if (!Number.isSafeInteger(value) || value < 0 || value > 999999999) throw new Error('Invalid receipt amounts.');
  return `£${String(Math.floor(value / 100)).replace(/\B(?=(\d{3})+$)/g, ',')}.${String(value % 100).padStart(2, '0')}`;
}
/** 260 of 2599 -> "10%", one decimal place at most, halves up (ReceiptPricing.percentText). */
function percent(part, of) {
  const tenths = Math.floor((part * 2000 + of) / (of * 2));
  return `${Math.floor(tenths / 10)}${tenths % 10 ? `.${tenths % 10}` : ''}%`;
}
function text(value, max) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) throw new Error('Invalid receipt details.');
  return value;
}
const time = value => { if (!Number.isSafeInteger(value)) throw new Error('Invalid receipt date.'); };
/** measure × rate rounded to the nearest penny, halves up — same as ReceiptItem.lineTotal. */
function measuredTotal(item) {
  const m = MEASURE.exec(item.measure);
  if (!m || !/\S/.test(text(item.unit, 20)) || !Number.isSafeInteger(item.rateMinor)) throw new Error('Invalid item measure.');
  amount(item.rateMinor);
  const thousandths = BigInt(m[1]) * 1000n + BigInt((m[2] ?? '').padEnd(3, '0'));
  if (thousandths === 0n) throw new Error('Invalid item measure.');
  return Number((thousandths * BigInt(item.rateMinor) + 500n) / 1000n);
}
export async function decodeReceipt(fragment, cryptoApi = globalThis.crypto) {
  if (!fragment || fragment.length > MAX_FRAGMENT) throw new Error('This receipt link is missing or too long. Ask the shop for a PDF.');
  const bytes = fragment.startsWith(COMPRESSED) ? await inflate(decode64(fragment.slice(COMPRESSED.length))) : decode64(fragment);
  const envelope = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
  if (typeof envelope.data !== 'string' || envelope.data.length > 60000) throw new Error('Invalid receipt details.');
  const receipt = JSON.parse(envelope.data);
  const match = PROOF.exec(envelope.proof);
  const v2 = receipt.version === 2;
  if ((receipt.version !== 1 && !v2) || (receipt.test !== true && receipt.test !== false)) throw new Error('Unsupported receipt.');
  if (receipt.test) {
    if (envelope.proof !== TEST_PROOF) throw new Error('Invalid demo receipt.');
  } else {
    if (!match || match[1] !== receipt.id) throw new Error('Invalid receipt reference.');
    if (v2 && receipt.shortened != null) {
      // A shortened copy names the full receipt's fingerprint; the shop checks the full saved record.
      const s = receipt.shortened;
      for (const key of ['linesShown','linesTotal','itemsShown','itemsTotal']) if (!Number.isSafeInteger(s[key]) || s[key] < 0) throw new Error('Invalid receipt details.');
      if (s.linesShown !== receipt.lines.length || s.itemsShown !== receipt.items.length || s.linesShown > s.linesTotal || s.itemsShown > s.itemsTotal
        || s.linesShown + s.itemsShown === s.linesTotal + s.itemsTotal) throw new Error('Invalid receipt details.');
      if (s.fullDigest !== match[2]) throw new Error('These receipt details have changed. Ask the shop for a new copy.');
    } else {
    const digest = await cryptoApi.subtle.digest('SHA-256', new TextEncoder().encode(envelope.data));
    const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    if (hex !== match[2]) throw new Error('These receipt details have changed. Ask the shop for a new copy.');
    }
  }
  text(receipt.reference,120);text(receipt.id,80);text(receipt.timeZoneId,64);
  new Intl.DateTimeFormat('en-GB',{timeZone:receipt.timeZoneId});
  for (const [key,max] of [['name',120],['address',400],['phone',40],['footer',400]]) text(receipt.business[key],max);
  amount(receipt.totalMinor);amount(receipt.paidMinor);
  if (!Number.isSafeInteger(receipt.paidMinor)) throw new Error('Invalid paid amount.');
  // Version 2 copies may show a payment taken again after a refund: only what the shop kept must fit the price.
  const kept = receipt.paidMinor - (v2 && Number.isSafeInteger(receipt.refundedMinor) ? receipt.refundedMinor : 0);
  if ((receipt.totalMinor === null && receipt.paidMinor !== 0) || (receipt.totalMinor !== null && kept > receipt.totalMinor)) throw new Error('Invalid receipt amounts.');
  time(receipt.issuedAt);time(receipt.dueDate);
  if (v2) {
    amount(receipt.refundedMinor);
    if (!Number.isSafeInteger(receipt.refundedMinor) || receipt.refundedMinor > receipt.paidMinor) throw new Error('Invalid refund amount.');
    if (typeof receipt.updated !== 'boolean') throw new Error('Invalid receipt details.');
    if (receipt.visitType !== null && !/\S/.test(text(receipt.visitType,60))) throw new Error('Invalid receipt details.');
    for (const key of ['completedAt','cancelledAt']) if (receipt[key] !== null) time(receipt[key]);
    // Checkout discount: present only when above 0; the total stays the price before it.
    if (receipt.discountMinor !== undefined && (!Number.isSafeInteger(receipt.discountMinor) || receipt.discountMinor < 1 || receipt.totalMinor === null || receipt.discountMinor > receipt.totalMinor)) throw new Error('Invalid discount.');
  } else if (receipt.revision !== null && (!Number.isSafeInteger(receipt.revision) || receipt.revision < 1)) throw new Error('Invalid receipt revision.');
  if (receipt.paymentMethod !== null) text(receipt.paymentMethod,120);
  if (!Array.isArray(receipt.items) || receipt.items.length > 100 || !Array.isArray(receipt.lines) || receipt.lines.length > 500) throw new Error('Invalid work details.');
  let itemTotal = 0;
  for (const item of receipt.items) {
    text(item.description,300);amount(item.unitPriceMinor);
    if (!Number.isSafeInteger(item.unitPriceMinor)) throw new Error('Invalid item price.');
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 999) throw new Error('Invalid item quantity.');
    if (v2 && (item.measure != null || item.unit != null || item.rateMinor != null)) {
      if (item.quantity !== 1 || measuredTotal(item) !== item.unitPriceMinor) throw new Error('Item amounts do not match the total.');
    }
    amount(item.quantity * item.unitPriceMinor);itemTotal += item.quantity * item.unitPriceMinor;
  }
  const allItems = !(v2 && receipt.shortened != null && receipt.shortened.itemsShown < receipt.shortened.itemsTotal);
  if (allItems && receipt.items.length && itemTotal !== receipt.totalMinor) throw new Error('Item amounts do not match the total.');
  for (const line of receipt.lines) text(line.description,10000);
  if (!Number.isInteger(envelope.qrSize) || envelope.qrSize < 21 || envelope.qrSize > 177) throw new Error('Invalid receipt QR.');
  const bits = decode64(envelope.qrBits);
  if (bits.length !== Math.ceil(envelope.qrSize * envelope.qrSize / 8)) throw new Error('Invalid receipt QR.');
  return {receipt, proof:envelope.proof, qrSize:envelope.qrSize, bits};
}
/** Everything the customer sees, as plain strings, so it can be checked without a DOM. */
export function receiptView(r) {
  const fmt = options => new Intl.DateTimeFormat('en-GB',{timeZone:r.timeZoneId,...options});
  const date = value => fmt({dateStyle:'long'}).format(new Date(value));
  const midnight = value => fmt({hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(value)) === '00:00';
  const dateTime = value => midnight(value) ? date(value) : fmt({dateStyle:'long',timeStyle:'short'}).format(new Date(value));
  const visit = r.version === 2 && r.visitType !== null;
  const cancelled = r.version === 2 && r.cancelledAt !== null;
  const dates = [`Issued ${date(r.issuedAt)}`];
  if (visit) dates.push(`Home visit: ${r.visitType}`);
  if (cancelled) dates.push(`Cancelled ${date(r.cancelledAt)}`);
  else if (visit) dates.push(`Appointment: ${r.dueDate > 0 ? dateTime(r.dueDate) : 'Not set'}`);
  else dates.push(`Collection date: ${r.dueDate > 0 ? date(r.dueDate) : 'Not set'}`);
  if (r.version === 2 && r.completedAt !== null) dates.push(`${visit ? 'Work completed' : 'Collected'} ${date(r.completedAt)}`);
  const items = r.items.map(item => [
    item.measure != null ? `${item.description} — ${item.measure} ${item.unit} × ${amount(item.rateMinor)}`
      : item.quantity === 1 ? item.description : `${item.description} × ${item.quantity}`,
    amount(item.quantity * item.unitPriceMinor)]);
  const descriptions = new Set(r.items.map(i => i.description.trim()));
  const refunded = r.version === 2 ? r.refundedMinor : 0;
  const discount = r.version === 2 ? r.discountMinor ?? 0 : 0;
  const due = r.totalMinor === null ? null : r.totalMinor - discount;
  const amounts = discount > 0 ? [['Subtotal', amount(r.totalMinor)], [`Discount (${percent(discount, r.totalMinor)} off)`, `-${amount(discount)}`]] : [];
  amounts.push(['Total', amount(due)], ['Paid when issued', amount(r.paidMinor)]);
  if (refunded > 0) amounts.push(['Refunded', amount(refunded)], ['Paid after refunds', amount(r.paidMinor - refunded)]);
  // A refund on a collected job is money given back, not a new debt (ReceiptPricing.owedMinor).
  const owed = due === null ? null : r.version === 2 && r.completedAt !== null ? Math.min(due - (r.paidMinor - refunded), Math.max(0, due - r.paidMinor)) : due - (r.paidMinor - refunded);
  amounts.push(['Balance when issued', cancelled ? 'Nothing (cancelled)' : amount(owed)]);
  return {
    business: r.business.name,
    contact: [r.business.address, r.business.phone].filter(Boolean).join('\n'),
    reference: `Receipt ${r.reference}`,
    // v1 copies only carry an edit counter, not whether an earlier receipt was given out, so they make no claim.
    updated: r.version === 2 && r.updated ? 'Updated receipt. It replaces any earlier copy.' : '',
    dates: dates.join('\n'),
    items,
    notes: r.lines.map(l => l.description).filter(d => !descriptions.has(d.trim())),
    amounts,
    method: r.paymentMethod ? `Recorded payment method: ${r.paymentMethod}` : '',
    footer: r.business.footer,
    shortened: r.version === 2 && r.shortened != null ? shortenedNotice(r.shortened) : '',
    receiptId: `Receipt ID: ${r.id}`,
    message: r.test ? 'DEMO RECEIPT — not proof of payment.'
      : `This is your receipt as it was issued on ${date(r.issuedAt)}. The shop's own records show the latest status; they will check them when you collect. This page is only a copy and is not proof of payment.`,
  };
}
function shortenedNotice(s) {
  const left = [];
  if (s.linesTotal > s.linesShown) left.push(`${s.linesTotal - s.linesShown} of ${s.linesTotal} lines of work detail`);
  if (s.itemsTotal > s.itemsShown) left.push(`${s.itemsTotal - s.itemsShown} of ${s.itemsTotal} priced items`);
  return `SHORTENED COPY. This receipt was too long for one QR code, so ${left.join(' and ')} are not shown here. ` +
    'The total, amount paid and balance below are for the whole receipt. Your full receipt is the paper or PDF copy from the shop, and the shop keeps the full record.';
}
function render({receipt,qrSize,bits}) {
  const v = receiptView(receipt);
  const set = (id,value) => { document.getElementById(id).textContent = value; };
  const row = (parent, values, span) => {
    const tr = document.createElement('tr');
    for (const value of values) { const td = document.createElement('td'); td.textContent = value; if (span) td.colSpan = span; tr.append(td); }
    parent.append(tr);
  };
  for (const id of ['business','contact','reference','updated','dates','method','footer','message','shortened']) set(id, v[id]);
  document.getElementById('shortened').hidden = !v.shortened;
  set('receipt-id', v.receiptId);
  const rows = document.getElementById('items');
  for (const item of v.items) row(rows, item);
  for (const note of v.notes) row(rows, [note], 2);
  for (const [label, value] of v.amounts) {
    const p = document.createElement('p'), strong = document.createElement('strong');
    strong.textContent = value; p.append(label, ' ', strong); document.getElementById('amounts').append(p);
  }
  const canvas=document.getElementById('verification-qr'),scale=6,quiet=4;
  canvas.width=canvas.height=(qrSize+quiet*2)*scale;
  const ctx=canvas.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.fillStyle='black';
  for(let y=0;y<qrSize;y++)for(let x=0;x<qrSize;x++) {
    const i=y*qrSize+x;if(bits[Math.floor(i/8)] & (1<<(7-i%8)))ctx.fillRect((x+quiet)*scale,(y+quiet)*scale,scale,scale);
  }
  document.getElementById('receipt').hidden=false;
  document.getElementById('save').addEventListener('click',()=>window.print());
}
if (typeof document !== 'undefined') {
  decodeReceipt(location.hash.slice(1)).then(render).catch(error => {
    // Only our own messages are plain English; parser/decoder errors become a generic one.
    const message = error?.constructor === Error ? error.message : 'This receipt link is damaged.';
    document.getElementById('message').textContent = /shop/.test(message) ? message : `${message} Contact the shop for another copy.`;
  });
}
