/** KHQR payload (EMVCo merchant-presented QR with the Bakong account in tag 29). */
const tlv = (tag: string, value: string) => tag + String(value.length).padStart(2, '0') + value;

export function crc16(text: string): string {
  let crc = 0xffff;
  for (const b of Buffer.from(text, 'utf8')) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function khqrPayload(p: {
  accountId: string;
  merchantName: string;
  city: string;
  currency: 'USD' | 'KHR';
  amount: number;
  billNo: string;
  now?: number;
}): string {
  const ascii = (s: string, max: number) => s.replace(/[^\x20-\x7e]/g, '').slice(0, max);
  const now = p.now ?? Date.now();
  const body =
    tlv('00', '01') +
    tlv('01', '12') +
    tlv('29', tlv('00', ascii(p.accountId, 32))) +
    tlv('52', '5812') +
    tlv('53', p.currency === 'USD' ? '840' : '116') +
    tlv('54', p.currency === 'USD' ? p.amount.toFixed(2) : String(Math.round(p.amount))) +
    tlv('58', 'KH') +
    tlv('59', ascii(p.merchantName, 25)) +
    tlv('60', ascii(p.city, 15)) +
    tlv('62', tlv('01', ascii(p.billNo, 25))) +
    tlv('99', tlv('00', String(now)) + tlv('01', String(now + 10 * 60_000))) +
    '6304';
  return body + crc16(body);
}
