// Arase's MIT-licensed QR encoder, vendored from qrcode-terminal 0.12.0.
// Payment URIs and addresses contain ASCII only; never send them to a QR service.
import QRCode from './vendor/qrcode/index.js';
import levels from './vendor/qrcode/QRErrorCorrectLevel.js';

export function paymentQrSvg(value) {
  if (typeof value !== 'string' || !/^[\x20-\x7e]{1,1024}$/.test(value)) throw new Error('Invalid QR payment payload');
  const qr = new QRCode(-1, levels.M);
  qr.addData(value);
  qr.make();
  const size = qr.getModuleCount(), quiet = 4, paths = [];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (qr.isDark(y, x)) paths.push(`M${x+quiet} ${y+quiet}h1v1h-1z`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size+quiet*2} ${size+quiet*2}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="white"/><path d="${paths.join('')}" fill="black"/></svg>`;
}
