# QR encoder

Unmodified QRCode vendor sources from the locally installed `qrcode-terminal`
0.12.0 package (https://github.com/gtanner/qrcode-terminal/tree/v0.12.0/vendor/QRCode).
Original encoder: Kazuhiko Arase, copyright 2009, MIT license (see LICENSE).
`package.json` declares CommonJS for compatibility with the surrounding ESM app.

Used only on the server to create payment QR SVGs. No external QR service,
network dependency, or runtime installation is required.
