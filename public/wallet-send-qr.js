(() => {
    const dialog = $('#withdraw-modal'), panel = $('#withdrawal-scanner');
    const toggle = $('#withdrawal-scan'), video = $('#withdrawal-camera');
    const status = $('#withdrawal-scan-status'), file = $('#withdrawal-qr-file');
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    let decoder, stream, timer, session = 0;

    function loadDecoder() {
        return decoder ||= new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = '/vendor/jsqr-1.4.0.js';
            script.onload = () => resolve(window.jsQR);
            script.onerror = () => {
                decoder = undefined;
                script.remove();
                reject(Error('The QR scanner could not load. Try again.'));
            };
            document.head.append(script);
        });
    }

    function stopCamera() {
        clearTimeout(timer);
        stream?.getTracks().forEach(track => track.stop());
        stream = undefined;
        video.srcObject = null;
        video.hidden = true;
    }

    function closeScanner(restoreFocus = false) {
        session++;
        stopCamera();
        if (panel.open) panel.close();
        toggle.setAttribute('aria-expanded', 'false');
        if (restoreFocus && dialog.open) toggle.focus();
    }

    function addressFromQr(raw, asset) {
        const value = raw.trim();
        const scheme = /^([a-z][a-z\d+.-]*):/i.exec(value)?.[1].toLowerCase();
        if (!scheme) return /^[a-z\d]{14,200}$/i.test(value) ? value : null;

        const network = asset?.network;
        const payload = value.slice(scheme.length + 1);
        const [target, query = ''] = payload.split('?');
        const params = new URLSearchParams(query);
        if (scheme === 'ethereum') {
            const match = /^(?:pay-)?(0x[a-f\d]{40})(?:@(\d+))?(\/transfer)?$/i.exec(target);
            if (!match || asset?.chain_id == null || (match[2] && Number(match[2]) !== asset.chain_id)) return null;
            if (!match[3]) return match[1];
            const recipient = params.get('address');
            return asset.contract?.toLowerCase() === match[1].toLowerCase() && /^0x[a-f\d]{40}$/i.test(recipient) ? recipient : null;
        }

        if (!/^[a-z\d]{14,120}$/i.test(target)) return null;
        if ((scheme === 'bitcoin' && network === 'bitcoin') ||
            (scheme === 'tron' && network === 'tron')) return target;
        if (scheme === 'bitcoincash' && network === 'bitcoincash') return scheme + ':' + target;
        if (scheme === 'solana' && network === 'solana' &&
            (!params.has('spl-token') || params.get('spl-token') === asset.contract)) return target;
        return null;
    }

    async function decode(image, width, height) {
        const read = await loadDecoder();
        const scale = Math.min(1, 960 / Math.max(width, height));
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        return read(data, canvas.width, canvas.height)?.data;
    }

    function fillRecipient(raw) {
        if (!raw) return false;
        const selected = $('#withdrawal-asset').value;
        const asset = lastWallet?.assets.find(candidate => candidate.id === selected);
        const address = addressFromQr(raw, asset);
        if (!address) {
            status.textContent = 'Use a wallet QR code for the selected asset and network.';
            return false;
        }
        const recipient = $('#withdrawal-destination');
        recipient.value = address;
        recipient.dispatchEvent(new Event('input'));
        withdrawalMessage('');
        closeScanner();
        recipient.focus();
        return true;
    }

    async function scanFrame(active) {
        if (active !== session || !stream) return;
        try {
            if (video.videoWidth) {
                const raw = await decode(video, video.videoWidth, video.videoHeight);
                if (active !== session || fillRecipient(raw)) return;
            }
        } catch {
            stopCamera();
            status.textContent = 'Camera scanning failed. Choose a QR image instead.';
            return;
        }
        timer = setTimeout(() => scanFrame(active), 250);
    }

    toggle.onclick = async () => {
        if (panel.open || !dialog.open) return;
        const active = ++session;
        panel.showModal();
        toggle.setAttribute('aria-expanded', 'true');
        status.textContent = 'Opening camera…';
        try {
            const camera = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } });
            if (active !== session) {
                camera.getTracks().forEach(track => track.stop());
                return;
            }
            stream = camera;
            video.srcObject = stream;
            video.hidden = false;
            status.textContent = 'Point the camera at a wallet QR code.';
            void scanFrame(active);
        } catch {
            if (active === session) status.textContent = 'Camera unavailable. Choose a QR image instead.';
        }
    };

    $('#withdrawal-upload').onclick = () => file.click();
    file.onchange = async () => {
        const image = file.files[0];
        file.value = '';
        if (!image || !panel.open) return;
        const active = ++session;
        stopCamera();
        status.textContent = 'Reading QR image…';
        try {
            const bitmap = await createImageBitmap(image);
            try {
                const raw = await decode(bitmap, bitmap.width, bitmap.height);
                if (active !== session) return;
                if (raw) fillRecipient(raw);
                else status.textContent = 'No QR code found. Choose a clearer image.';
            } finally {
                bitmap.close();
            }
        } catch {
            if (active === session) status.textContent = 'Could not read this image. Try a PNG or JPEG.';
        }
    };
    $('#withdrawal-stop-scan').onclick = () => closeScanner(true);
    panel.addEventListener('close', () => { if (!panel.open) closeScanner(); });
    dialog.addEventListener('close', () => { if (!dialog.open) closeScanner(); });
    $('#withdrawal-form').addEventListener('submit', () => closeScanner());
    $('#withdrawal-send-all').addEventListener('click', () => closeScanner());
    window.addEventListener('pagehide', () => closeScanner());
})();
