const MAX_FRAGMENT = 2000;
const PROOF = /^jobtrack:receipt:v1:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f]{64})$/;
const TEST_PROOF = 'SHADHAB-TEST-RECEIPT-000001-NOT-A-CUSTOMER-ORDER';
function decode64(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid receipt link.');
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}
function amount(value) {
  if (value === null) return 'Not priced';
  if (!Number.isSafeInteger(value) || value < 0 || value > 999999999) throw new Error('Invalid receipt amounts.');
  return `£${Math.floor(value / 100)}.${String(value % 100).padStart(2, '0')}`;
}
function text(value, max) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) throw new Error('Invalid receipt details.');
  return value;
}
export async function decodeReceipt(fragment, cryptoApi = globalThis.crypto) {
  if (!fragment || fragment.length > MAX_FRAGMENT) throw new Error('This receipt link is missing or too long. Ask the shop for a PDF.');
  const envelope = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(decode64(fragment)));
  if (typeof envelope.data !== 'string' || envelope.data.length > 2000) throw new Error('Invalid receipt details.');
  const receipt = JSON.parse(envelope.data);
  const match = PROOF.exec(envelope.proof);
  if (receipt.version !== 1 || (receipt.test !== true && receipt.test !== false)) throw new Error('Unsupported receipt.');
  if (receipt.test) {
    if (envelope.proof !== TEST_PROOF) throw new Error('Invalid demo receipt.');
  } else {
    if (!match || match[1] !== receipt.id) throw new Error('Invalid receipt reference.');
    const digest = await cryptoApi.subtle.digest('SHA-256', new TextEncoder().encode(envelope.data));
    const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    if (hex !== match[2]) throw new Error('These receipt details have changed. Ask the shop for a new copy.');
  }
  text(receipt.reference,120);text(receipt.id,80);
  for (const [key,max] of [['name',120],['address',400],['phone',40],['footer',400]]) text(receipt.business[key],max);
  amount(receipt.totalMinor);amount(receipt.paidMinor);
  if (!Number.isSafeInteger(receipt.paidMinor)) throw new Error('Invalid paid amount.');
  if ((receipt.totalMinor === null && receipt.paidMinor !== 0) || (receipt.totalMinor !== null && receipt.paidMinor > receipt.totalMinor)) throw new Error('Invalid receipt amounts.');
  if (!Number.isSafeInteger(receipt.issuedAt) || !Number.isSafeInteger(receipt.dueDate)) throw new Error('Invalid receipt date.');
  if (receipt.revision !== null && (!Number.isSafeInteger(receipt.revision) || receipt.revision < 1)) throw new Error('Invalid receipt revision.');
  if (receipt.paymentMethod !== null) text(receipt.paymentMethod,120);
  if (!Array.isArray(receipt.items) || receipt.items.length > 100 || !Array.isArray(receipt.lines) || receipt.lines.length > 500) throw new Error('Invalid work details.');
  let itemTotal = 0;
  for (const item of receipt.items) {
    text(item.description,300);amount(item.unitPriceMinor);
    if (!Number.isSafeInteger(item.unitPriceMinor)) throw new Error('Invalid item price.');
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 999) throw new Error('Invalid item quantity.');
    amount(item.quantity * item.unitPriceMinor);itemTotal += item.quantity * item.unitPriceMinor;
  }
  if (receipt.items.length && itemTotal !== receipt.totalMinor) throw new Error('Item amounts do not match the total.');
  for (const line of receipt.lines) text(line.description,10000);
  if (!Number.isInteger(envelope.qrSize) || envelope.qrSize < 21 || envelope.qrSize > 177) throw new Error('Invalid receipt QR.');
  const bits = decode64(envelope.qrBits);
  if (bits.length !== Math.ceil(envelope.qrSize * envelope.qrSize / 8)) throw new Error('Invalid receipt QR.');
  return {receipt, proof:envelope.proof, qrSize:envelope.qrSize, bits};
}
function render({receipt:r,qrSize,bits}) {
  const set = (id,value) => { document.getElementById(id).textContent = value; };
  const date = value => new Intl.DateTimeFormat('en-GB',{timeZone:r.timeZoneId}).format(new Date(value));
  set('business',r.business.name);set('contact',[r.business.address,r.business.phone].filter(Boolean).join('\n'));
  set('reference',`Receipt ${r.reference}${r.revision ? ` · revision ${r.revision}` : ''}`);
  set('dates',`Issued ${date(r.issuedAt)}\nCollection date: ${r.dueDate > 0 ? date(r.dueDate) : 'Not set'}`);
  const rows = document.getElementById('items');
  for (const item of r.items) {
    const row = document.createElement('tr');
    for (const value of [`${item.description} × ${item.quantity}`,amount(item.quantity * item.unitPriceMinor)]) {
      const cell = document.createElement('td');cell.textContent=value;row.append(cell);
    }
    rows.append(row);
  }
  const descriptions = new Set(r.items.map(i => i.description.trim()));
  for (const line of r.lines.filter(i => !descriptions.has(i.description.trim()))) {
    const row=document.createElement('tr'),cell=document.createElement('td');cell.colSpan=2;cell.textContent=line.description;row.append(cell);rows.append(row);
  }
  set('total',amount(r.totalMinor));set('paid',amount(r.paidMinor));set('balance',amount(r.totalMinor === null ? null : r.totalMinor-r.paidMinor));
  set('method',r.paymentMethod ? `Recorded payment method: ${r.paymentMethod}` : '');set('footer',r.business.footer);
  set('receipt-id',`Receipt ID: ${r.id}`);
  const canvas=document.getElementById('verification-qr'),scale=6,quiet=4;
  canvas.width=canvas.height=(qrSize+quiet*2)*scale;
  const ctx=canvas.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.fillStyle='black';
  for(let y=0;y<qrSize;y++)for(let x=0;x<qrSize;x++) {
    const i=y*qrSize+x;if(bits[Math.floor(i/8)] & (1<<(7-i%8)))ctx.fillRect((x+quiet)*scale,(y+quiet)*scale,scale,scale);
  }
  set('message',r.test ? 'DEMO RECEIPT — not proof of payment.' : 'Receipt copy — the shop must check its saved record before collection.');
  document.getElementById('receipt').hidden=false;
  document.getElementById('save').addEventListener('click',()=>window.print());
}
if (typeof document !== 'undefined') {
  decodeReceipt(location.hash.slice(1)).then(render).catch(error => {
    document.getElementById('message').textContent = `${error instanceof Error ? error.message : 'Cannot open receipt.'} Contact the shop for another copy.`;
  });
}
