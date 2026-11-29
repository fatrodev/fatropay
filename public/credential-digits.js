function pinDigits(form, method = 'pin') {
  const digits = form.querySelector('.pin-digits');
  const fields = Array.from({length:6}, (_, index) => {
    const input = document.createElement('input');
    input.type = method === 'totp' ? 'text' : 'password';
    input.inputMode = 'numeric';
    input.autocomplete = method === 'totp' && index === 0 ? 'one-time-code' : 'off';
    input.setAttribute('aria-label', 'Digit ' + (index + 1) + ' of 6');
    const fill = text => {
      const numbers = text.replace(/[^0-9]/g, '');
      const start = numbers.length >= 6 ? 0 : index;
      if (!numbers.length) { input.value = ''; return; }
      for (let offset = 0; offset < numbers.length && start + offset < 6; offset++)
        fields[start + offset].value = numbers[offset];
      fields[Math.min(start + numbers.length, 5)].focus();
    };
    input.addEventListener('input', () => fill(input.value));
    input.addEventListener('paste', event => {
      event.preventDefault();
      fill(event.clipboardData.getData('text'));
    });
    input.addEventListener('focus', () => input.select());
    input.addEventListener('keydown', event => {
      if (event.key === 'Backspace' && !input.value && index > 0) {
        event.preventDefault();
        fields[index - 1].value = '';
        fields[index - 1].focus();
      }
    });
    return input;
  });
  digits.append(...fields);
  return {
    method(type) {
      fields.forEach((input,index) => {
        input.type = type === 'totp' ? 'text' : 'password';
        input.autocomplete = type === 'totp' && index === 0 ? 'one-time-code' : 'off';
      });
    },
    value:() => fields.map(input => input.value).join(''),
    clear:() => { for (const input of fields) input.value = ''; },
    focus:() => fields[0].focus()
  };
}

if (globalThis.visualViewport && document.documentElement) {
  const viewport = globalThis.visualViewport;
  const positionCredentials = () => {
    document.documentElement.style.setProperty('--credential-viewport-top', viewport.offsetTop + 'px');
    document.documentElement.style.setProperty('--credential-viewport-height', viewport.height + 'px');
  };
  viewport.addEventListener('resize', positionCredentials);
  viewport.addEventListener('scroll', positionCredentials);
  positionCredentials();
}
